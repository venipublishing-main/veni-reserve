-- Website forward candidate after v59. Empty policy = no installation.
-- PostgREST keeps one transaction per call. No session state crosses the pool.
begin;
create role reserve_dispatcher nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
grant reserve_dispatcher to postgres;
grant usage,create on schema reserve_internal,public to reserve_dispatcher;

create table reserve_internal.desk_installations (
  tenant uuid primary key references reserve_internal.named_desk_envelopes(tenant_id),
  verifier bytea not null check(octet_length(verifier)=32),
  accepting boolean not null default false
);
create table reserve_internal.desk_permits (
  tenant uuid primary key references reserve_internal.desk_installations(tenant),
  actor uuid not null, session_id text not null, intent uuid not null, command text not null,
  proof uuid not null, expires_at timestamptz not null
);
alter table reserve_internal.desk_installations enable row level security;
alter table reserve_internal.desk_permits enable row level security;
revoke all on reserve_internal.desk_installations,reserve_internal.desk_permits
  from public,anon,authenticated,service_role,reserve_dispatcher;
grant select on reserve_internal.desk_installations to reserve_dispatcher;
grant select,insert,delete on reserve_internal.desk_permits to reserve_dispatcher;
create policy dispatch_policy on reserve_internal.desk_installations for select to reserve_dispatcher using(true);
create policy dispatch_ticket on reserve_internal.desk_permits to reserve_dispatcher using(true) with check(true);

-- The coordinator sees a live admitted subject or NULL, never business records.
create function reserve_internal.desk_subject(t uuid,cmd text,recovery boolean) returns uuid
language sql stable security definer set search_path='' as $$
  select reserve_internal.schedule_actor()
  from reserve_internal.named_desk_envelopes e
  where e.tenant_id=t and reserve_internal.schedule_actor() is not null
    and reserve_internal.has_capability(t,'tenant.read')
    and (recovery or reserve_internal.permitted_named_desk(t,e.location_id,'NAMED'))
    and case when cmd in ('commit_creation','commit_assisted_creation')
      then reserve_internal.operator_can_book(t)
      else reserve_internal.appointment_authority(t,'appointments.read_all')
        and reserve_internal.appointment_authority(t,case when cmd='cancel_scheduled_appointment'
          then 'appointments.cancel_all' else 'appointments.update_all' end) end
$$;
revoke all on function reserve_internal.desk_subject(uuid,text,boolean) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.desk_subject(uuid,text,boolean) to reserve_dispatcher;

create function public.reserve_desk_dispatch(target uuid,command_name text,operation_key uuid,
  deadline_ms bigint,recovery boolean) returns jsonb
language plpgsql volatile security definer set search_path='' set default_transaction_isolation='read committed' as $$
declare
  subject uuid; prior reserve_internal.desk_permits;
  secret text:=current_setting('request.headers',true)::jsonb->>'x-reserve-installation';
  sid text:=current_setting('request.jwt.claims',true)::jsonb->>'session_id';
  until_time timestamptz; token uuid;
begin
  if secret is null or sid is null or operation_key is null or recovery is null or command_name is null
    or command_name not in ('commit_creation','commit_assisted_creation','confirm_pending_appointment',
      'check_in_appointment','start_service_appointment','complete_service_appointment',
      'move_scheduled_appointment','mark_no_show','cancel_scheduled_appointment')
    or not exists(select from reserve_internal.desk_installations i where i.tenant=target
      and (recovery or i.accepting) and i.verifier=sha256(convert_to(secret,'UTF8')))
    then raise exception using errcode='PT403',message='access_denied'; end if;
  subject:=reserve_internal.desk_subject(target,command_name,recovery);
  if subject is null then raise exception using errcode='PT403',message='access_denied'; end if;
  if current_setting('transaction_isolation')<>'read committed' or deadline_ms is null
    or deadline_ms not between 1 and 253402127999999 then
    raise exception using errcode='PT503',message='dispatch_unavailable'; end if;
  until_time:=least(to_timestamp(deadline_ms/1000.0),clock_timestamp()+interval '5 seconds');
  if until_time<=clock_timestamp() then raise exception using errcode='PT503',message='dispatch_expired'; end if;

  -- At most one waiting call per verified operator across all Worker instances.
  if not pg_try_advisory_xact_lock(hashtextextended('reserve:seat:'||target::text||':'||subject::text,0)) then
    raise exception using errcode='PT503',message='seat_busy'; end if;
  perform set_config('lock_timeout','100ms',true);
  if recovery then
    -- Retire an unconsumed permit before a NEW snapshot probes a receipt. If the
    -- writer has consumed it but is still in flight, DELETE waits or fails closed.
    delete from reserve_internal.desk_permits p where p.tenant=target and p.actor=subject
      and p.intent=operation_key and p.command=command_name;
    return jsonb_build_object('settled',true);
  end if;
  if exists(select from reserve_internal.desk_permits p where p.tenant=target
      and p.actor=subject and p.expires_at>clock_timestamp()) then
    raise exception using errcode='PT503',message='seat_busy'; end if;
  perform set_config('lock_timeout',greatest(1,floor(extract(epoch from until_time-clock_timestamp())*1000))::text||'ms',true);
  perform pg_advisory_xact_lock(hashtextextended('reserve:dispatch:'||target::text,0));
  loop
    if clock_timestamp()>=until_time then raise exception using errcode='PT503',message='dispatch_expired'; end if;
    select * into prior from reserve_internal.desk_permits p where p.tenant=target;
    exit when not found;
    if prior.expires_at<=clock_timestamp() then
      delete from reserve_internal.desk_permits p where p.tenant=target and p.proof=prior.proof;
    else
      perform pg_sleep(0.02);
    end if;
  end loop;
  if clock_timestamp()>=until_time or reserve_internal.desk_subject(target,command_name,false) is distinct from subject
    then raise exception using errcode='PT503',message='dispatch_expired'; end if;
  token:=gen_random_uuid();
  insert into reserve_internal.desk_permits values(target,subject,sid,operation_key,command_name,token,until_time);
  return jsonb_build_object('permit',token);
end
$$;
alter function public.reserve_desk_dispatch(uuid,text,uuid,bigint,boolean) owner to reserve_dispatcher;
revoke all on function public.reserve_desk_dispatch(uuid,text,uuid,bigint,boolean) from public,anon,authenticated,service_role;
grant execute on function public.reserve_desk_dispatch(uuid,text,uuid,bigint,boolean) to authenticated;

-- The lifecycle receipt path validates the existing immutable fingerprint and
-- returns before this check. Only a miss can reach allocation or mutation.
-- Permit consumption commits or rolls back with the original writer. An earlier
-- snapshot cannot use a permit invalidated by a concurrent recovery transaction.
create function reserve_internal.consume_desk_permit(t uuid,k uuid,cmd text) returns void
language plpgsql volatile security definer set search_path='' as $$
declare subject uuid;
begin
  if not exists(select from reserve_internal.desk_installations i where i.tenant=t) then return; end if;
  subject:=reserve_internal.desk_subject(t,cmd,false);
  delete from reserve_internal.desk_permits p where p.tenant=t and p.intent=k and p.command=cmd
    and p.actor=subject and p.expires_at>clock_timestamp()
    and p.session_id=current_setting('request.jwt.claims',true)::jsonb->>'session_id'
    and p.proof::text=current_setting('request.headers',true)::jsonb->>'x-reserve-permit'
    and exists(select from reserve_internal.desk_installations i where i.tenant=t and i.accepting);
  if not found then raise exception using errcode='PT403',message='dispatch_required'; end if;
end
$$;
alter function reserve_internal.consume_desk_permit(uuid,uuid,text) owner to reserve_dispatcher;
revoke all on function reserve_internal.consume_desk_permit(uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.consume_desk_permit(uuid,uuid,text) to reserve_booking_executor,reserve_lifecycle_executor;
revoke create on schema reserve_internal,public from reserve_dispatcher;

-- Preserve installed owners, ACLs, signatures and all v59 checks. Refuse an
-- unexpected baseline rather than silently installing an incomplete fence.
do $install$
declare writer regprocedure; source text; marker text; injection text;
begin
  for writer,marker,injection in values
   ('reserve_internal.write_reviewed_booking(uuid,uuid,uuid,bigint,text,uuid,uuid,uuid,text,boolean,jsonb)'::regprocedure,
    'select * into prior from reserve_internal.operator_booking_requests r',
    $code$if receipt_only is false then
      perform reserve_internal.consume_desk_permit(target,request_key,case when assisted then 'commit_assisted_creation' else 'commit_creation' end);
    end if;$code$),
   ('reserve_internal.change_appointment(uuid,uuid,integer,uuid,text,uuid,uuid,bigint,text,uuid,text)'::regprocedure,
    'if reserve_internal.permitted_named_desk(target,null,null) is null then',
    $code$perform reserve_internal.consume_desk_permit(target,request_key,case operation
      when 'cancelled' then 'cancel_scheduled_appointment' when 'rescheduled' then 'move_scheduled_appointment'
      when 'confirmation_changed' then 'confirm_pending_appointment'
      when 'status_changed' then case value when 'CHECKED_IN' then 'check_in_appointment'
        when 'IN_PROGRESS' then 'start_service_appointment' when 'COMPLETED' then 'complete_service_appointment'
        when 'NO_SHOW' then 'mark_no_show' end end);$code$)
  loop
    source:=pg_get_functiondef(writer);
    if array_length(string_to_array(source,marker),1)<>2 or position('consume_desk_permit' in source)>0
      or position('permitted_named_desk' in source)=0 then raise exception 'unreviewed writer %',writer; end if;
    execute replace(source,marker,injection||chr(10)||'  '||marker);
  end loop;
end
$install$;
revoke reserve_dispatcher from postgres;
notify pgrst,'reload schema';
commit;
