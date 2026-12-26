-- Forward candidate 73. Website owns adoption and forward repair.
-- Keep both public signatures and their operational_workspace gates unchanged.
begin;

-- Invoker-only implementation for the two existing authorised readers. No client
-- may supply the scope/capability arguments to this helper.
create function reserve_internal.ordered_agenda(
  target uuid, lo bigint, hi bigint, everyone boolean, own_staff uuid,
  customer_all boolean, customer_own boolean, site uuid, practitioner uuid,
  section text, now_ms bigint, grace integer, after_start bigint, after_id uuid,
  context jsonb, headers jsonb)
returns jsonb language plpgsql stable security invoker
set search_path='' set plan_cache_mode=force_custom_plan as $$
declare
  ordering text:=headers->>'x-reserve-order';
  field text:=split_part(ordering,'.',1);
  descending_order boolean:=split_part(ordering,'.',2)='desc';
  boundary text:=headers->>'x-reserve-boundary';
  scope jsonb;
  result jsonb;
begin
  if ordering is null or ordering !~ '^(time|service|practitioner|status|customer)[.](asc|desc)$'
     or (after_id is null)<>(boundary is null) or after_start not between -999999999999999 and 999999999999999
     or (boundary is not null and boundary !~ '^[0-9a-f]{64}$') then
    return '{"error":"invalid_query"}';
  end if;
  scope:=jsonb_build_array(context, target, lo, hi, site, practitioner, section, ordering,
    everyone, own_staff, customer_all, customer_own,
    nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'session_id');

  -- The identity and the ordering key are reconstructed in one statement snapshot.
  -- Withheld customers have no join match and therefore no secondary name key.
  with visible as not materialized (
    select a.id,a.revision,a.start_ms,a.service_end_ms,a.location_id,a.location_name,
      a.staff_id,a.staff_name,a.service_name,a.status,a.confirmation,
      case field when 'customer' then nullif(c.given_name,'')
        when 'service' then a.service_name when 'practitioner' then a.staff_name
        when 'status' then case a.status
          when 'SCHEDULED' then 'Scheduled' when 'CHECKED_IN' then 'Checked in'
          when 'IN_PROGRESS' then 'In progress' when 'COMPLETED' then 'Completed'
          when 'CANCELLED' then 'Cancelled' when 'NO_SHOW' then 'No-show' end
      end as label
    from reserve_internal.appointments a
    left join reserve_internal.booking_participants b on field='customer'
      and b.tenant_id=target and b.appointment_id=a.id
      and (customer_all or (customer_own and a.staff_id=own_staff))
    left join reserve_internal.customer_profiles c on c.tenant_id=b.tenant_id and c.customer_id=b.customer_id
    where a.tenant_id=target and (everyone or a.staff_id=own_staff)
      and (practitioner is null or a.staff_id=practitioner) and (site is null or a.location_id=site)
      and lo<hi and a.start_ms>lo-604800000 and a.start_ms<hi and a.service_end_ms>lo
      and (section in ('calendar','agenda') or
        (section='upcoming' and a.start_ms>=now_ms and a.status='SCHEDULED') or
        (section='attention' and a.status in ('SCHEDULED','CHECKED_IN') and
          (a.confirmation='DECLINED' or (a.start_ms<=now_ms and a.status='SCHEDULED'))))
  ), keyed as not materialized (
    select v.*,
      lower(normalize(label) collate "C") as sort_key,
      case when ordering='time.desc' then -start_ms else start_ms end as time_key,
      encode(sha256(convert_to(jsonb_build_array(scope,id,revision,staff_id,location_id,start_ms,label)::text,'UTF8')),'hex') as stamp
    from visible v
  ), anchor as materialized (
    select k.sort_key,k.time_key,k.id from keyed k
    where after_id is not null and k.id=after_id and k.start_ms=after_start and k.stamp=boundary
  ), candidates as materialized (
    select k.*,
      case when not descending_order then k.sort_key end as up_key,
      case when descending_order then k.sort_key end as down_key
    from keyed k
    where after_id is null or
      (field='time' and (k.time_key,k.id)>(case when descending_order then -after_start else after_start end,after_id))
      or (field<>'time' and exists(select from anchor r where
        (k.sort_key is null and r.sort_key is not null)
        or (not descending_order and k.sort_key>r.sort_key)
        or (descending_order and k.sort_key<r.sort_key)
        or (k.sort_key is not distinct from r.sort_key and (k.time_key,k.id)>(r.time_key,r.id))))
    order by up_key nulls last,down_key desc nulls last,k.time_key,k.id limit 26
  ), page as (
    select * from candidates order by up_key nulls last,down_key desc nulls last,time_key,id limit 25
  ), rendered as (
    select p.up_key,p.down_key,p.time_key,p.id,p.stamp,
      jsonb_strip_nulls(jsonb_build_object(
        'id',p.id,'revision',p.revision,'start',p.start_ms,'end',p.service_end_ms,
        'service',p.service_name,'location',p.location_name,'locationId',p.location_id,
        'staff',p.staff_name,'staffId',case when section='calendar' then p.staff_id end,
        'staffColour',coalesce(s.practitioner_colour,
          (array['#0F766E','#1D4ED8','#BE123C','#7E22CE','#B45309','#0369A1'])
            [1+coalesce(get_byte(uuid_send(p.staff_id),15),0)%6]),
        'status',p.status,'confirmation',p.confirmation,
        'customer',case when field='customer' then p.label else c.given_name end,
        'potentialNoShow',case when section<>'calendar' and p.status='SCHEDULED'
          and reserve_internal.no_show_due(p.start_ms,grace) then true end)) as item
    from page p
    left join reserve_internal.staff_members s on s.tenant_id=target and s.id=p.staff_id
    left join reserve_internal.booking_participants b on field<>'customer'
      and b.tenant_id=target and b.appointment_id=p.id
      and (customer_all or (customer_own and p.staff_id=own_staff))
    left join reserve_internal.customer_profiles c on c.tenant_id=b.tenant_id and c.customer_id=b.customer_id
  )
  select case when after_id is not null and not exists(select from anchor) then '{"error":"cursor_expired"}'::jsonb
    else jsonb_build_object('order',ordering,
      'items',coalesce(jsonb_agg(item order by up_key nulls last,down_key desc nulls last,time_key,id),'[]'),
      'more',(select count(*)>25 from candidates),
      'boundary',(array_agg(stamp order by up_key nulls last,down_key desc nulls last,time_key,id))[25]) end
    into result from rendered;
  return result;
end $$;
revoke all on function reserve_internal.ordered_agenda from public,anon,authenticated,service_role;
grant execute on function reserve_internal.ordered_agenda to reserve_agenda_reader;

-- Negotiate ordering only on request. Earlier clients retain their exact
-- response, indexed chronological scan and continuation format.
do $migration$
declare
  routine regprocedure;
  def text;
  marker constant text:='  with candidates as materialized (';
  needs_reader boolean:=not pg_has_role('reserve_agenda_reader','USAGE');
  today constant regprocedure:='reserve_internal.today_agenda(uuid,date,uuid,text,bigint,uuid)';
  calendar constant regprocedure:='reserve_internal.calendar_page(uuid,date,integer,uuid,uuid,bigint,uuid,text)';
  code text;
begin
  if needs_reader then grant reserve_agenda_reader to postgres; end if;
  foreach routine in array array[today,calendar] loop
    def:=pg_get_functiondef(routine);
    if array_length(string_to_array(def,marker),1) is distinct from 2 or
       position('member_colour.practitioner_colour' in def)=0 then
      raise exception 'Expected v72 page definition for %',routine;
    end if;
    if routine=today then
      if array_length(string_to_array(def,'select l.staff_id into own_staff'),1) is distinct from 2 then
        raise exception 'Unexpected Today assignment';
      end if;
      def:=replace(def,'select l.staff_id into own_staff','select l.staff_id,l.id into own_staff,assignment');
      code:=$read$
    if after_id is not null and local_day is null then return '{"error":"invalid_query"}'; end if;
    items:=reserve_internal.ordered_agenda(target,first_ms,last_ms,read_all,own_staff,
      customer_all,customer_assigned,location,null,section,now_ms,grace,after_start,after_id,
      jsonb_build_array(actor,assignment,zone,day),options);
    if items ? 'error' then return items; end if;
    return jsonb_build_object('day',day,'timezone',zone,'first',first_ms,'until',last_ms)||items;
$read$;
      def:=replace(def,'own_staff uuid;', 'own_staff uuid; assignment uuid;');
    else
      code:=$read$
    if span<>7 then return '{"error":"invalid_query"}'; end if;
    items:=reserve_internal.ordered_agenda(target,first_ms,until_ms,all_staff,own_staff,
      customer_all,customer_own,location,practitioner,'calendar',null,null,after_start,after_id,
      jsonb_build_array(actor,assignment,zone,day,span,calendar_all,appointment_all),options);
    if items ? 'error' then return items; end if;
    return jsonb_build_object('day',day,'timezone',zone,'first',first_ms,'until',until_ms,
      'boundaries',boundaries,'scope',fingerprint)||items;
$read$;
    end if;
    execute replace(def,marker,$prefix$
  declare options jsonb:=nullif(current_setting('request.headers',true),'')::jsonb;
  begin
  if options ?| array['x-reserve-order','x-reserve-boundary'] then
$prefix$||code||E'  end if;\n  end;\n'||marker);
  end loop;
  if needs_reader then revoke reserve_agenda_reader from postgres; end if;
end $migration$;
commit;
