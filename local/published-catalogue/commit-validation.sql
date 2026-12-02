create function reserve_sample.validate_submission(p jsonb, form jsonb) returns void
language plpgsql immutable security invoker set search_path='' as $$
declare person jsonb:=p->'people';
  k text; value text;  contact text:=form->>'contact';
begin
  perform reserve_sample.require_booking(jsonb_typeof(p)='object' and octet_length(p::text)<=24576 and
    p ?& array['version','service','location','staff','date','start','people','answers','requirements','terms']
    and (p-array['version','service','location','staff','date','start','people','answers','requirements','terms'])='{}','invalid_input');
  foreach k in array array['version','service','location','staff'] loop
    if k='staff' and p->k='null'::jsonb then continue;end if;
    perform reserve_sample.require_booking(jsonb_typeof(p->k)='string' and p->>k=(p->>k)::uuid::text,'invalid_input');
  end loop;
  perform reserve_sample.require_booking(jsonb_typeof(p->'date')='string','invalid_input');
  perform reserve_sample.require_booking(jsonb_typeof(p->'start')='number' and (p->>'start') ~ '^[0-9]{12,13}$'
    and (p->>'start')::bigint%60000=0 and p->>'date' ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$|^2100-[0-9]{2}-[0-9]{2}$','invalid_input');
  perform reserve_sample.require_booking(form is not null and jsonb_array_length(form->'items')<=24,'requirements_changed');
  perform reserve_sample.require_booking(p->'requirements'=jsonb_build_object('contact',contact,'onBehalf',form->'onBehalf','items',
    coalesce((select jsonb_agg(jsonb_build_array(i->'id',i->'revision') order by n) from jsonb_array_elements(form->'items') with ordinality v(i,n)),'[]'::jsonb)),'requirements_changed');
  perform reserve_sample.require_booking(person->>'mode'='self','self_only');
  perform reserve_sample.require_booking(jsonb_typeof(person)='object' and contact in ('email','telephone') and
    person ?& array['first','last','mode',contact] and (person-array['first','last','mode',contact])='{}','invalid_input');
  foreach k in array array['first','last',contact] loop
    value:=person->>k;
    perform reserve_sample.require_booking(jsonb_typeof(person->k)='string' and value=btrim(value) and value !~ '^[[:space:]]|[[:space:]]$' and value !~ '[[:cntrl:]]','invalid_input');
    if k<>contact then perform reserve_sample.require_booking(length(value) between 1 and 80 and value=normalize(value),'invalid_input');end if;
  end loop;
  value:=person->>contact;
  perform reserve_sample.require_booking(case contact when 'email' then value=lower(value) and length(value)<=254 and value ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
    else value ~ '^[+][1-9][0-9]{6,14}$' end,'invalid_input');
  perform reserve_sample.validate_booking_answers(p->'answers',form->'items');
end$$;
