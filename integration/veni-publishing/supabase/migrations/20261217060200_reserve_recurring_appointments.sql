-- Website adoption candidate after the commercial release boundary.
begin;

-- Lifecycle management is independent of application and capacity queues.
create function reserve_internal.workspace_management_queue()
returns table(application uuid, organisation text, grant_id uuid, revision integer, state text)
language plpgsql security definer set search_path='' as $$
declare officer reserve_internal.workspace_reviewers;
begin
 officer:=reserve_internal.current_officer();
 if officer.duty<>'review' or not exists (
   select from reserve_internal.workspace_release r join veni_entitlement.policy p on p.id=r.policy
   join veni_entitlement.authority a on a.book=p.book and a.principal=session_user and a.duty='manage')
 then raise insufficient_privilege; end if;
 return query
 select w.tenant_id,w.organisation_name,g.id,coalesce(l.revision,0)::integer,
   case when l.action='suspend' then 'suspended' else 'active' end
 from reserve_internal.workspace_applications w
 join lateral (select result from reserve_internal.workspace_events e where e.tenant_id=w.tenant_id
    and e.action='consume' order by sequence desc limit 1) consumed on true
 join veni_entitlement.entitlement_grant g on g.id=consumed.result and (g.scope).reserve_business=w.tenant_id
 join reserve_internal.workspace_release r on g.policy=r.policy
 left join lateral (select h.revision,h.action from veni_entitlement.lifecycle h where h.grant_id=g.id
   order by h.revision desc limit 1) l on true
 where w.requested_by<>officer.person and l.action is distinct from 'revoke'
 and not exists(select from reserve.memberships m join reserve.membership_roles mr on mr.membership_id=m.id
  join reserve.roles role on role.id=mr.role_id where m.tenant_id=w.tenant_id and m.user_id=officer.person and role.code='owner')
 order by w.requested_at,w.tenant_id;
end $$;
-- Retain the reviewed implementation privately. Keep existing caller ACLs
-- on workspace_review. Its lifecycle path may only retrieve prior receipts.
do $bind$
declare original text; marker text:='FUNCTION reserve_internal.workspace_review(';
begin
 original:=pg_get_functiondef('reserve_internal.workspace_review(uuid,text,uuid,text)'::regprocedure);
 if position(marker in original)=0 then raise exception 'Unexpected officer implementation'; end if;
 execute replace(original,marker,'FUNCTION reserve_internal.apply_workspace_decision(');
end $bind$;
revoke all on function reserve_internal.apply_workspace_decision(uuid,text,uuid,text)
 from public,anon,authenticated,service_role,veni_mandate_verifier,veni_entitlement_reviewer,veni_entitlement_consumer;

create or replace function reserve_internal.workspace_review(target uuid, step text, reference uuid, digest text)
returns uuid language plpgsql security definer set search_path='' as $$
declare officer reserve_internal.workspace_reviewers;
begin
 if step is null then raise invalid_parameter_value; end if;
 if step in ('suspend','resume','revoke') then
   perform reserve_internal.lock_workspace_book();
   perform 1 from reserve_internal.workspace_management_queue() limit 1;
   officer:=reserve_internal.current_officer();
   if not exists(select from reserve_internal.workspace_events e where e.tenant_id=target
      and e.evidence=reference and e.actor=session_user and e.action=step and e.proof=digest
      and (e.officer_person is null or e.officer_person=officer.person) and e.result is not null)
   then raise exception using errcode='PT409',message='fresh_grant_selection_required'; end if;
 end if;
 return reserve_internal.apply_workspace_decision(target,step,reference,digest);
end $$;

create function reserve_internal.manage_workspace(target uuid, grant_key uuid, expected integer, step text, reference uuid, digest text)
returns uuid language plpgsql security definer set search_path='' as $$
declare prior reserve_internal.workspace_events;
begin
 if step is null or step not in ('suspend','resume','revoke') or grant_key is null or expected is null then raise invalid_parameter_value; end if;
 -- Run the live management-duty check on replays too, including terminal decisions.
 perform 1 from reserve_internal.workspace_management_queue() limit 1;
 perform reserve_internal.lock_workspace_book();
 perform 1 from reserve_internal.workspace_applications where tenant_id=target for update;
 select * into prior from reserve_internal.workspace_events where tenant_id=target and evidence=reference;
 if found then
   if prior.result is distinct from grant_key then raise exception 'Management conflict'; end if;
   return reserve_internal.workspace_review(target,step,reference,digest);
 elsif not exists(select from reserve_internal.workspace_management_queue() q
   where q.application=target and q.grant_id=grant_key and q.revision=expected) then
   raise exception using errcode='PT409',message='grant_changed';
 end if;
 return reserve_internal.apply_workspace_decision(target,step,reference,digest);
end $$;
revoke all on function reserve_internal.workspace_management_queue(),reserve_internal.manage_workspace(uuid,uuid,integer,text,uuid,text)
 from public,anon,authenticated,service_role;

-- Plans contain only the reviewed decisions. The canonical receipts are the
-- single source of committed membership and progress, even after a lost reply.
create table reserve_internal.series_plans(
 tenant uuid not null references reserve.tenants, actor uuid not null, operation_id uuid not null,
 series_id uuid not null, proposal jsonb not null, zone text not null,
 created_at timestamptz not null default clock_timestamp(),
 primary key(tenant,actor,operation_id), foreign key(tenant,actor) references reserve.memberships(tenant_id,user_id)
);
create table reserve_internal.series_steps(
 tenant uuid not null, actor uuid not null, operation_id uuid not null, position_no integer not null check(position_no between 1 and 8),
 visit_no integer not null, original_ms bigint, proposed_ms bigint, booking_id uuid,
 local_day date not null, command text not null check(command in ('create','cancel','move')),
 child_key uuid not null default gen_random_uuid(), payload jsonb, conflict text,
 primary key(tenant,actor,operation_id,position_no), unique(tenant,actor,child_key),
 foreign key(tenant,actor,operation_id) references reserve_internal.series_plans,
 check((conflict is null)<>(payload is null))
);
create table reserve_internal.series_acceptance(
 tenant uuid not null, actor uuid not null, operation_id uuid not null, partial_accepted boolean not null,
 accepted_at timestamptz not null default clock_timestamp(),
 primary key(tenant,actor,operation_id),
 foreign key(tenant,actor,operation_id) references reserve_internal.series_plans
);
-- A single unique slot arbitrates late canonical inserts versus explicit stop.
-- Neither transaction can commit from an old snapshot after losing the slot.
create table reserve_internal.series_results(
 tenant uuid not null, actor uuid not null, child_key uuid not null,
 outcome text not null check (outcome in ('saved','stopped')),
 decided_at timestamptz not null default clock_timestamp(),
 primary key(tenant,actor,child_key),
 foreign key(tenant,actor,child_key) references reserve_internal.series_steps(tenant,actor,child_key)
);
do $$ declare rel text;
begin
 foreach rel in array array['series_plans','series_steps','series_acceptance','series_results'] loop
   execute format('alter table reserve_internal.%I enable row level security',rel);
   execute format('revoke all on reserve_internal.%I from public,anon,authenticated,service_role',rel);
   execute format('create trigger immutable_series before update or delete or truncate on reserve_internal.%I for each statement execute function veni_billing.immutable_history()',rel);
 end loop;
end $$;
create index series_group on reserve_internal.series_plans(tenant,series_id);

create view reserve_internal.series_members with (security_invoker=true) as
 select s.tenant,p.series_id,s.position_no,s.local_day,r.appointment_id,s.payload
 from reserve_internal.series_steps s join reserve_internal.series_plans p using(tenant,actor,operation_id)
 join reserve_internal.operator_booking_requests r on (r.tenant_id,r.actor_user_id,r.request_key)=(s.tenant,s.actor,s.child_key)
 where s.command='create';
revoke all on reserve_internal.series_members from public,anon,authenticated,service_role;

-- Bind each child key to the exact actor, selection, proof and revision.
-- Failure here rolls back the entire canonical occurrence transaction.
create function reserve_internal.series_guard() returns trigger language plpgsql security definer set search_path='' as $$
declare s reserve_internal.series_steps; b jsonb; wanted jsonb;
begin
 select * into s from reserve_internal.series_steps where tenant=new.tenant_id and actor=new.actor_user_id and child_key=new.request_key;
 if not found then return new; end if;
 if s.conflict is not null or not exists(select from reserve_internal.series_acceptance x
   join reserve_internal.series_plans p using(tenant,actor,operation_id)
   join reserve_internal.tenant_business_settings z on z.tenant_id=p.tenant and z.timezone=p.zone
   where (x.tenant,x.actor,x.operation_id)=(s.tenant,s.actor,s.operation_id)) then raise insufficient_privilege; end if;
 b:=s.payload;
 if tg_table_name='operator_booking_requests' then
   if s.command<>'create' then raise insufficient_privilege; end if;
   wanted:=jsonb_build_array(2,b->'service',b->'location',b->'start_ms','NAMED',b->'practitioner',b->'customer',b->'review');
 else
   if s.command='cancel' and new.operation='cancelled' then
     wanted:=jsonb_build_array(1,b->'booking',b->'expected',null,null,null,null,null,b->'reason');
   elsif s.command='move' and new.operation='rescheduled' then
     wanted:=jsonb_build_array(1,b->'booking',b->'expected',b->'service',b->'location',b->'start_ms','NAMED',b->'practitioner',b->'review');
   else raise insufficient_privilege; end if;
   if (b->>'original_ms')::bigint <= extract(epoch from clock_timestamp())*1000 then raise insufficient_privilege; end if;
 end if;
 if new.fingerprint is distinct from wanted then raise exception using errcode='PT409',message='series_conflict'; end if;
 insert into reserve_internal.series_results(tenant,actor,child_key,outcome) values(s.tenant,s.actor,s.child_key,'saved')
   on conflict do nothing;
 if not found then raise exception using errcode='PT409',message='series_settled'; end if;
 return new;
end $$;
revoke all on function reserve_internal.series_guard() from public,anon,authenticated,service_role;
create trigger series_creation after insert on reserve_internal.operator_booking_requests
 for each row execute function reserve_internal.series_guard();
create trigger series_change after insert on reserve_internal.appointment_mutation_receipts
 for each row execute function reserve_internal.series_guard();

-- Reject nonexistent and repeated wall minutes. Offsets are sampled on both
-- sides of the transition, including non-hour transitions.
create function reserve_internal.series_instant(wall timestamp, zone text) returns bigint
language sql stable strict set search_path='' as $$
 with anchor as (select wall at time zone zone as t),
 candidates as (
  select distinct (wall - ((x at time zone zone)-(x at time zone 'UTC'))) at time zone 'UTC' as instant
  from anchor cross join lateral unnest(array[t-interval '24 hours',t,t+interval '24 hours']) x)
 select case when count(*)=1 then (extract(epoch from min(instant))*1000)::bigint end
 from candidates where instant at time zone zone=wall
$$;
revoke all on function reserve_internal.series_instant(timestamp,text) from public,anon,authenticated,service_role;

create function reserve_internal.series_plan(target uuid, operation_key uuid, action text, input jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 subject uuid:=reserve_internal.schedule_actor(); plan reserve_internal.series_plans;
 kind text; zone_name text; first_day date; last_day date; every_n int; days int[]; wall_time time;
 series uuid; idx integer:=0; local_date date; instant bigint; details jsonb; payload jsonb;
 problem text; source record; anchor_no integer; scope_name text; accepted boolean; result jsonb;
 occupied_until bigint; destinations jsonb:='[]'; span int8range; metadata jsonb; new_start bigint; new_end bigint; partial_ok boolean;
begin
 if subject is null or not reserve_internal.has_capability(target,'tenant.read') or
   reserve_internal.current_membership_id(target) is null or not reserve_internal.operational_workspace(target)
 then raise insufficient_privilege; end if;
 if action='tags' then
   if jsonb_typeof(input)<>'array' or jsonb_array_length(input)>100 then raise invalid_parameter_value; end if;
   select coalesce(jsonb_object_agg(a.id,jsonb_build_object('position',m.position_no,
     'exception',a.status='CANCELLED' or a.start_ms<>(m.payload->>'start_ms')::bigint or a.staff_id<>(m.payload->>'practitioner')::uuid)), '{}')
   into result from reserve_internal.series_members m join reserve_internal.appointments a
    on a.tenant_id=m.tenant and a.id=m.appointment_id
   where m.tenant=target and input ? a.id::text and
    (reserve_internal.has_capability(target,'appointments.read_all') or
     (reserve_internal.has_capability(target,'appointments.read_own') and exists(
       select from reserve_internal.staff_user_links l join reserve_internal.staff_members st on st.tenant_id=l.tenant_id and st.id=l.staff_id
        where l.tenant_id=target and l.user_id=subject and l.revoked_at is null and st.status='ACTIVE' and l.staff_id=a.staff_id)));
   return result;
 end if;
 if operation_key is null or action is null or action not in ('preview','accept','recover','stop') or
    input is null or jsonb_typeof(input)<>'object' or octet_length(input::text)>2048 then raise invalid_parameter_value; end if;
 perform pg_advisory_xact_lock(hashtextextended(target::text||subject::text||operation_key::text,631));
 select * into plan from reserve_internal.series_plans p
   where (p.tenant,p.actor,p.operation_id)=(target,subject,operation_key);
 if plan.tenant is null and action<>'preview' then raise insufficient_privilege; end if;
 if action='preview' and plan.tenant is not null and plan.proposal<>input then raise exception using errcode='PT409',message='idempotency_conflict'; end if;
 kind:=coalesce(plan.proposal,input)->>'kind';
 if kind is null or kind not in ('create','move','cancel') then raise invalid_parameter_value; end if;
 if kind='create' then
   perform reserve_internal.require_creation_selection(target);
 elsif not reserve_internal.has_capability(target,'appointments.read_all') or
   not reserve_internal.has_capability(target,case when kind='cancel' then 'appointments.cancel_all' else 'appointments.update_all' end)
 then raise insufficient_privilege; end if;
 if plan.tenant is null then
   select timezone into strict zone_name from reserve_internal.tenant_business_settings where tenant_id=target;
   if input - (case kind
     when 'create' then array['kind','timezone','first','last','time','weeks','weekdays','service','location','practitioner','customer']
     when 'move' then array['kind','timezone','booking','shift','time','scope']
     else array['kind','timezone','booking','scope'] end) <> '{}'::jsonb then raise invalid_parameter_value; end if;
   if input->>'timezone' is distinct from zone_name then raise exception using errcode='PT409',message='timezone_changed'; end if;
   if kind<>'cancel' then
     if coalesce(input->>'time','') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then raise invalid_parameter_value; end if;
     wall_time:=(input->>'time')::time;
   end if;
   if kind='create' then
     if coalesce(input->>'first','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' or
        coalesce(input->>'last','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' or
        num_nonnulls(input->>'service',input->>'customer',input->>'practitioner',input->>'location')<>4
     then raise invalid_parameter_value; end if;
     first_day:=(input->>'first')::date; last_day:=(input->>'last')::date; every_n:=(input->>'weeks')::int;
     select array_agg(distinct d::int) into days from jsonb_array_elements_text(input->'weekdays') d;
     if num_nonnulls(first_day,last_day,every_n,days)<>4 or first_day not between date '1900-01-01' and date '2100-12-31'
      or last_day not between first_day and least(first_day+365,date '2100-12-31') or every_n not between 1 and 12
      or not (days <@ array[1,2,3,4,5,6,7]) or array_position(days,null) is not null then raise invalid_parameter_value; end if;
     series:=gen_random_uuid();
   else
     scope_name:=input->>'scope';
     if scope_name is null or scope_name not in ('future','remaining') or (kind='move' and scope_name<>'future') then raise invalid_parameter_value; end if;
     select m.series_id,m.position_no into strict series,anchor_no from reserve_internal.series_members m
      where m.tenant=target and m.appointment_id=(input->>'booking')::uuid;
     if exists(select from reserve_internal.series_plans p join reserve_internal.series_steps x using(tenant,actor,operation_id)
       where p.tenant=target and p.series_id=series and x.command='create' and x.conflict is null
       and not exists(select from reserve_internal.series_results z where (z.tenant,z.actor,z.child_key)=(x.tenant,x.actor,x.child_key)))
     then raise exception using errcode='PT409',message='unfinished_creation'; end if;
   end if;
   insert into reserve_internal.series_plans(tenant,actor,operation_id,series_id,proposal,zone)
    values(target,subject,operation_key,series,input,zone_name) returning * into plan;
   for source in
    select first_day+n as day, null::reserve_internal.appointments as visit,0 as visit_no from generate_series(0,last_day-first_day) n
      where extract(isodow from first_day+n)::int=any(days)
      and ((n+extract(isodow from first_day)::int-1)/7)%every_n=0
    union all
    select (to_timestamp(a.start_ms/1000.0) at time zone zone_name)::date,a,m.position_no
      from reserve_internal.series_members m join reserve_internal.appointments a on a.tenant_id=m.tenant and a.id=m.appointment_id
      where kind<>'create' and m.tenant=target and m.series_id=series and (scope_name='remaining' or m.position_no>=anchor_no)
      order by 1,3
   loop
    idx:=idx+1;
    if idx>8 then raise exception using errcode='PT409',message='series_limit'; end if;
    problem:=null; payload:=null; instant:=null; local_date:=source.day;
    begin
     if kind<>'create' and ((source.visit).status<>'SCHEDULED' or (source.visit).start_ms<=extract(epoch from clock_timestamp())*1000)
       then raise exception using errcode='PT409',message='preserved'; end if;
     if kind='move' then
       if coalesce(input->>'shift','') !~ '^-?[0-6]$' then raise invalid_parameter_value; end if;
       local_date:=local_date+(input->>'shift')::int;
     end if;
     if kind<>'cancel' then
       instant:=reserve_internal.series_instant(local_date+wall_time,zone_name);
       if instant is null then raise exception using errcode='PT409',message='invalid_local_time'; end if;
     end if;
     if kind='create' then
       details:=public.reserve_creation_review(target,(input->>'customer')::uuid,(input->>'service')::uuid,
         (input->>'location')::uuid,(input->>'practitioner')::uuid,instant);
       if details->>'review' is null then raise insufficient_privilege; end if;
       new_start:=instant-(details->>'buffer_before_minutes')::bigint*60000;
       new_end:=instant+((details->>'duration_minutes')::bigint+(details->>'buffer_after_minutes')::bigint)*60000;
       if new_start<occupied_until then raise exception using errcode='PT409',message='series_overlap'; end if;
       occupied_until:=new_end;
       payload:=jsonb_build_object('customer',input->'customer','service',input->'service','location',input->'location',
          'practitioner',input->'practitioner','start_ms',instant,'review',details->'review','minutes',details->'duration_minutes');
     else
       payload:=jsonb_build_object('booking',(source.visit).id,'expected',(source.visit).revision,
         'original_ms',(source.visit).start_ms,'minutes',(source.visit).duration_minutes);
       if kind='cancel' then payload:=payload||jsonb_build_object('reason','BUSINESS_REQUEST');
       else
         details:=public.reserve_named_move_day(target,(source.visit).id,(source.visit).revision,
          (to_timestamp(instant/1000.0) at time zone (source.visit).practitioner_timezone)::date,(source.visit).staff_id);
         if not coalesce((details->'starts') @> jsonb_build_array(instant),false) then
           raise exception using errcode='PT409',message='unavailable_start'; end if;
         span:=int8range(instant-(source.visit).buffer_before_minutes::bigint*60000,
           instant+((source.visit).duration_minutes::bigint+(source.visit).buffer_after_minutes::bigint)*60000,'[)');
         if exists(select from jsonb_array_elements(destinations) x
            where x->>'staff'=(source.visit).staff_id::text and (x->>'span')::int8range && span)
         then raise exception using errcode='PT409',message='series_overlap'; end if;
         destinations:=destinations||jsonb_build_object('staff',(source.visit).staff_id,'span',span::text);
         payload:=payload||jsonb_build_object('service',(source.visit).service_id,'location',(source.visit).location_id,
           'practitioner',(source.visit).staff_id,'start_ms',instant,'review',details->'review');
       end if;
     end if;
    exception when sqlstate 'PT409' then
      problem:=sqlerrm; payload:=null;
    end;
    insert into reserve_internal.series_steps(tenant,actor,operation_id,position_no,local_day,command,payload,conflict,visit_no,original_ms,proposed_ms,booking_id)
      values(target,subject,operation_key,idx,local_date,kind,payload,problem,coalesce(nullif(source.visit_no,0),idx),
        (source.visit).start_ms,instant,(source.visit).id);
   end loop;
   if idx=0 then raise exception using errcode='PT409',message='empty_series'; end if;
 end if;
 if action='accept' then
   if exists(select from reserve_internal.series_steps x join reserve_internal.series_results z using(tenant,actor,child_key)
     where (x.tenant,x.actor,x.operation_id)=(target,subject,operation_key) and z.outcome='stopped')
   then raise exception using errcode='PT409',message='series_settled'; end if;
   partial_ok:=input->'acknowledge'='true'::jsonb;
   if partial_ok is not true then raise exception using errcode='PT409',message='acknowledgement_required'; end if;
   if not exists(select from reserve_internal.series_steps s where (s.tenant,s.actor,s.operation_id)=(target,subject,operation_key) and s.conflict is null)
    then raise exception using errcode='PT409',message='no_eligible_occurrences'; end if;
   insert into reserve_internal.series_acceptance values(target,subject,operation_key,true,clock_timestamp()) on conflict do nothing;
 end if;
 select exists(select from reserve_internal.series_acceptance x where (x.tenant,x.actor,x.operation_id)=(target,subject,operation_key)) into accepted;
 if action='stop' then
   if not accepted or input is distinct from '{"confirm":true}'::jsonb then raise invalid_parameter_value; end if;
   -- A concurrent winner forces a fresh receipt snapshot. A committed
   -- occurrence is never replaced or cancelled by stopping an operation.
   insert into reserve_internal.series_results(tenant,actor,child_key,outcome)
   select x.tenant,x.actor,x.child_key,'stopped' from reserve_internal.series_steps x
    where (x.tenant,x.actor,x.operation_id)=(target,subject,operation_key) and x.conflict is null
      and not exists(select from reserve_internal.series_results z where (z.tenant,z.actor,z.child_key)=(x.tenant,x.actor,x.child_key))
    order by x.position_no;
 end if;
 select jsonb_agg(jsonb_build_object('position',s.visit_no,'original',s.original_ms,'proposed',s.proposed_ms,
    'stopped',coalesce(z.outcome='stopped',false),
    'customer',case when reserve_internal.has_capability(target,'customers.read_all') then
       case when s.command='create' then cp.given_name||' '||cp.surname else cp.given_name end end,
    'service',sv.name,'location',loc.name,'practitioner',coalesce(st.public_display_name,st.name),
    'day',s.local_day,'conflict',s.conflict,'decision',s.payload,
    'key',case when accepted then s.child_key end,'appointment',coalesce(r.appointment_id,h.appointment_id)) order by s.position_no)
 into result from reserve_internal.series_steps s
 left join reserve_internal.series_results z using(tenant,actor,child_key)
 left join reserve_internal.appointments a on a.tenant_id=s.tenant and a.id=s.booking_id
 left join reserve_internal.booking_people_context people on people.tenant_id=s.tenant and people.appointment_id=a.id
 left join reserve_internal.customer_profiles cp on cp.tenant_id=s.tenant and cp.customer_id=coalesce(people.primary_customer_id,(plan.proposal->>'customer')::uuid)
 left join reserve_internal.services sv on sv.tenant_id=s.tenant and sv.id=coalesce(a.service_id,(plan.proposal->>'service')::uuid)
 left join reserve_internal.locations loc on loc.tenant_id=s.tenant and loc.id=coalesce(a.location_id,(plan.proposal->>'location')::uuid)
 left join reserve_internal.staff_members st on st.tenant_id=s.tenant and st.id=coalesce(a.staff_id,(plan.proposal->>'practitioner')::uuid)
 left join reserve_internal.operator_booking_requests r on (r.tenant_id,r.actor_user_id,r.request_key)=(s.tenant,s.actor,s.child_key) and s.command='create'
 left join reserve_internal.appointment_mutation_receipts h on (h.tenant_id,h.actor_user_id,h.request_key)=(s.tenant,s.actor,s.child_key)
     and h.operation=case s.command when 'move' then 'rescheduled' when 'cancel' then 'cancelled' end
 where (s.tenant,s.actor,s.operation_id)=(target,subject,operation_key);
 return jsonb_build_object('key',operation_key,'series',plan.series_id,'kind',kind,'timezone',plan.zone,'accepted',accepted,'items',result);
end $$;
revoke all on function reserve_internal.series_plan(uuid,uuid,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.series_plan(uuid,uuid,text,jsonb) to authenticated;
create function public.reserve_series_plan(target uuid,operation_key uuid,action text,input jsonb)
returns jsonb language sql volatile security invoker set search_path='' as $$
 select reserve_internal.series_plan($1,$2,$3,$4) where reserve_internal.operational_workspace($1)
$$;
revoke all on function public.reserve_series_plan(uuid,uuid,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.reserve_series_plan(uuid,uuid,text,jsonb) to authenticated;
notify pgrst,'reload schema';
commit;
