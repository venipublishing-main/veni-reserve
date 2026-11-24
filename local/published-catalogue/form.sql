-- Disposable transport installation only. Catalogue performs the live Account decision.
begin;
do $$declare rel text;
begin
  if current_setting('reserve.local_catalogue_fixture',true) is distinct from 'reserve_m32_local' then raise exception 'Local fixture required'; end if;
  foreach rel in array array['booking_form_settings','booking_form_items','booking_form_revisions'] loop
    execute format('grant select on reserve_internal.%I to reserve_sample_catalogue_reader',rel);
    execute format('create policy sample_form_read on reserve_internal.%I for select to reserve_sample_catalogue_reader using
      (exists(select from reserve_sample.publication p where p.tenant_id=%I.tenant_id))',rel,rel);
  end loop;
end$$;
create function reserve_sample.form_context(slug text,version uuid,service uuid,location uuid,staff uuid,automatic boolean)
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('onBehalf',s.allow_on_behalf,'contact',s.destination_kind,'items',
    coalesce((select jsonb_agg(to_jsonb(fields) order by fields.family desc, fields.id) from (
      select i.id,r.revision,r.family,r.kind,r.wording,r.required,r.rules
      from reserve_internal.booking_form_items i join reserve_internal.booking_form_revisions r
        on (r.tenant_id,r.item_id,r.family,r.revision)=(i.tenant_id,i.id,i.family,i.published_revision)
      where i.tenant_id=p.tenant_id and i.customer_visible and not i.archived
        and (r.service_id is null or r.service_id=service) and (r.location_id is null or r.location_id=location)
      order by i.id limit 25
    ) fields),'[]'::jsonb))
  from reserve_sample.publication p join reserve_internal.booking_form_settings s using(tenant_id)
  where p.slug=$1 and p.version=$2 and service is not null and location is not null and (staff is not null or automatic)
    and reserve_sample.catalogue($1,$2,$3,$4,$5,$6) is not null
$$;
grant reserve_sample_catalogue_reader to postgres;
grant create on schema reserve_sample to reserve_sample_catalogue_reader;
alter function reserve_sample.form_context(text,uuid,uuid,uuid,uuid,boolean) owner to reserve_sample_catalogue_reader;
revoke create on schema reserve_sample from reserve_sample_catalogue_reader;
revoke all on function reserve_sample.form_context(text,uuid,uuid,uuid,uuid,boolean) from public,anon,authenticated,service_role;
grant execute on function reserve_sample.form_context(text,uuid,uuid,uuid,uuid,boolean) to reserve_sample_day_transport;
revoke reserve_sample_catalogue_reader from postgres;
commit;
