-- Installed exclusively into the disposable integrated ledger.
begin;
grant reserve_sample_commit_executor to postgres;
grant create on schema reserve_sample to reserve_sample_commit_executor;
create or replace function reserve_sample.request_context(t uuid,site text,version uuid,service uuid,location uuid,staff uuid)
returns jsonb language sql stable security definer set search_path='' as $$
 with authorized as (
 select reserve_sample.catalogue(site,version,service,location,staff,false) dto
 from reserve_sample.publication p where p.tenant_id=t and p.slug=site and p.version=request_context.version)
 select jsonb_build_object('form',reserve_sample.form_context(site,version,service,location,staff,false),
 'terms',jsonb_build_object('minutes',s->'minutes','price',s->'price','zone',l->'timezone'))
 from authorized cross join lateral jsonb_array_elements(dto->'services') s cross join lateral jsonb_array_elements(dto->'locations') l
 where s->>'id'=service::text and l->>'id'=location::text
$$;
alter function reserve_sample.request_context(uuid,text,uuid,uuid,uuid,uuid) owner to reserve_sample_commit_executor;
revoke all on function reserve_sample.request_context(uuid,text,uuid,uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant usage on schema reserve_sample to reserve_request_executor;
grant execute on function reserve_sample.request_context(uuid,text,uuid,uuid,uuid,uuid) to reserve_request_executor;
create or replace function reserve_internal.request_public_context(t uuid,site text,version uuid,service uuid,location uuid,staff uuid)
returns jsonb language sql stable security invoker set search_path='' as $$
 select reserve_sample.request_context(t,site,version,service,location,staff)
$$;
revoke create on schema reserve_sample from reserve_sample_commit_executor;
revoke reserve_sample_commit_executor from postgres;
commit;
