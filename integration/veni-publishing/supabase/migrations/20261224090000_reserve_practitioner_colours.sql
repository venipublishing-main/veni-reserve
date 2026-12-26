-- Forward candidate after recurring appointments. Website owns adoption and repair.
begin;
alter table reserve_internal.staff_members add column practitioner_colour text
  check (practitioner_colour collate "C" ~ '^#[0-9A-F]{6}$');
grant update(practitioner_colour) on reserve_internal.staff_members to reserve_staff_executor;
grant select(practitioner_colour) on reserve_internal.staff_members to reserve_agenda_reader;

-- Preserve the installed authority checks, ownership, signatures and grants. Abort on drift.
-- The projection header only negotiates the Staff response shape with newer Workers.
do $migration$
declare
  patch record;
  needs_staff boolean := not pg_catalog.pg_has_role('reserve_staff_executor','USAGE');
  needs_agenda boolean := not pg_catalog.pg_has_role('reserve_agenda_reader','USAGE');
  definition text;
  listing constant regprocedure := 'reserve_internal.list_tenant_staff(uuid)';
  saving constant regprocedure := 'reserve_internal.save_tenant_staff(uuid,uuid,integer,jsonb)';
  agenda constant regprocedure := 'reserve_internal.today_agenda(uuid,date,uuid,text,bigint,uuid)';
  calendar constant regprocedure := 'reserve_internal.calendar_page(uuid,date,integer,uuid,uuid,bigint,uuid,text)';
begin
  if needs_staff then grant reserve_staff_executor to postgres; end if;
  if needs_agenda then grant reserve_agenda_reader to postgres; end if;
  for patch in
    select * from (values
      (listing, $old$'revision',s.revision)$old$,
        $new$'revision',s.revision) ||
       case when nullif(pg_catalog.current_setting('request.headers',true),'')::jsonb->>'x-reserve-staff-colour'='1'
         and (select reserve_internal.has_capability(target,'staff.manage'))
         then pg_catalog.jsonb_build_object('practitioner_colour',s.practitioner_colour)
         else '{}'::jsonb end$new$),
      (saving, $old$jsonb_object_keys(attributes))<>8$old$,
        $new$jsonb_object_keys(attributes - 'practitioner_colour'))<>8 or
   (attributes ? 'practitioner_colour' and attributes->'practitioner_colour' <> 'null'::jsonb and
     (pg_catalog.jsonb_typeof(attributes->'practitioner_colour') <> 'string' or
      (attributes->>'practitioner_colour') collate "C" !~ '^#[0-9A-Fa-f]{6}$'))$new$),
      (saving, 'sort_order,revision,created_at,updated_at)', 'sort_order,revision,created_at,updated_at,practitioner_colour)'),
      (saving, 'order_value,1,stamp,stamp)', $new$order_value,1,stamp,stamp,pg_catalog.upper(attributes->>'practitioner_colour'))$new$),
      (saving, 'revision=s.revision+1,updated_at=stamp',
        $new$practitioner_colour=case when attributes ? 'practitioner_colour'
       then pg_catalog.upper(attributes->>'practitioner_colour') else s.practitioner_colour end,
     revision=s.revision+1,updated_at=stamp$new$)
    ) as edits(routine,needle,replacement)
    union all
    -- Join only the bounded, authorised page. ACTIVE-only Staff RLS stays in force.
    -- Missing/inactive Staff retain the snapshot label and the stable automatic colour.
    select routine,needle,replacement from (values (agenda),(calendar)) as reads(routine)
    cross join (values
      ('from page p left join reserve_internal.booking_participants',
        $new$from page p
    left join reserve_internal.staff_members member_colour on member_colour.tenant_id=target and member_colour.id=p.staff_id
    left join reserve_internal.booking_participants$new$),
      ($old$'staff',p.staff_name,$old$,
        $new$'staff',p.staff_name,'staffColour',coalesce(member_colour.practitioner_colour,
      (array['#0F766E','#1D4ED8','#BE123C','#7E22CE','#B45309','#0369A1'])
        [1+coalesce(get_byte(uuid_send(p.staff_id),15),0)%6]),$new$)
    ) as fields(needle,replacement)
  loop
    definition := pg_catalog.pg_get_functiondef(patch.routine);
    if pg_catalog.array_length(pg_catalog.string_to_array(definition,patch.needle),1) is distinct from 2 then
      raise exception 'Unexpected practitioner colour dependency %',patch.routine;
    end if;
    execute pg_catalog.replace(definition,patch.needle,patch.replacement);
  end loop;
  if needs_agenda then revoke reserve_agenda_reader from postgres; end if;
  if needs_staff then revoke reserve_staff_executor from postgres; end if;
end $migration$;
commit;
