-- Installed only by the guarded local commitment fixture.
create function reserve_sample.require_booking(ok boolean, reason text) returns void
language plpgsql immutable security invoker set search_path='' as $$begin
  if ok is distinct from true then raise exception using errcode='P5400',message=reason; end if;
end$$;
create function reserve_sample.validate_submission(p jsonb, form jsonb) returns void
language plpgsql immutable security invoker set search_path='' as $$
declare person jsonb:=p->'people'; a jsonb:=p->'answers'; item jsonb; val jsonb; rules jsonb; kind text;
  k text; value text; choices jsonb; allowed text[]:='{}'; options text[]; choice text; contact text:=form->>'contact';
begin
  perform reserve_sample.require_booking(jsonb_typeof(p)='object' and octet_length(p::text)<=24576 and
    p ?& array['version','service','location','staff','date','start','people','answers','requirements','terms']
    and (p-array['version','service','location','staff','date','start','people','answers','requirements','terms'])='{}','invalid_input');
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
    perform reserve_sample.require_booking(jsonb_typeof(person->k)='string' and value=btrim(value) and value !~ '^[[:space:]]|[[:space:]] '[[:cntrl:]]','invalid_input');
    if k<>contact then perform reserve_sample.require_booking(length(value) between 1 and 80 and value=normalize(value),'invalid_input');end if;
  end loop;
  value:=person->>contact;
  perform reserve_sample.require_booking(case contact when 'email' then value=lower(value) and length(value)<=254 and value ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
    else value ~ '^[+][1-9][0-9]{6,14}$' end,'invalid_input');
  perform reserve_sample.require_booking(jsonb_typeof(a)='object','invalid_input');
  for item in select * from jsonb_array_elements(form->'items') loop
    kind:=item->>'kind';rules:=item->'rules';k:='item_'||(item->>'id')||'_'||(item->>'revision');allowed:=array_append(allowed,k);
    -- Check the published schema before considering an optional omission.
    if kind in ('single_choice','multiple_choice') then
      perform reserve_sample.require_booking(jsonb_typeof(rules->'options')='array' and jsonb_array_length(rules->'options') between 1 and 12
        and (rules-case when kind='single_choice' then array['options'] else array['options','maxSelections'] end)='{}'
        and (select count(*)=count(distinct o->>'id') and bool_and(coalesce(jsonb_typeof(o)='object' and o-array['id','label']='{}' and
          jsonb_typeof(o->'id')='string' and o->>'id' ~ '^[a-z][a-z0-9_-]{0,31}
    if val is null then perform reserve_sample.require_booking(not (item->>'required')::boolean,'invalid_input');continue;end if;
    if item->>'family'='policy' or kind in ('yes_no','acknowledgement') then
      perform reserve_sample.require_booking(jsonb_typeof(val)='boolean' and
        (kind='yes_no' or not (item->>'required')::boolean or val='true'),'invalid_input');
    elsif kind in ('short_text','long_text') then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value=btrim(value) and length(value) between 1 and
        least(coalesce((rules->>'maxLength')::int,1200),case kind when 'short_text' then 160 else 1200 end)
        and translate(value,chr(9)||chr(10)||chr(13),'') !~ '[[:cntrl:]]' and rules-'maxLength'='{}','invalid_input');
    elsif kind in ('single_choice','multiple_choice') then
      choices:=case when kind='single_choice' then jsonb_build_array(val) else val end;
      select array_agg(o->>'id' order by n) into options from jsonb_array_elements(rules->'options') with ordinality v(o,n);
      perform reserve_sample.require_booking(jsonb_typeof(choices)='array' and cardinality(options) between 1 and 12
        and jsonb_array_length(choices) between 1 and least(12,coalesce((rules->>'maxSelections')::int,12))
        and rules-array['options','maxSelections']='{}','invalid_input');
      for choice in select jsonb_array_elements_text(choices) loop
        perform reserve_sample.require_booking(choice=any(options),'invalid_input');
      end loop;
      perform reserve_sample.require_booking((select count(distinct v)=count(*) and bool_and(jsonb_typeof(v)='string') from jsonb_array_elements(choices) v),'invalid_input');
    elsif kind='number' then
      perform reserve_sample.require_booking(jsonb_typeof(val)='number' and (val::text) ~ '^-?[0-9]{1,15}([.][0-9]{1,8})?$'
        and (not rules?'min' or val::numeric >= (rules->>'min')::numeric) and (not rules?'max' or val::numeric <= (rules->>'max')::numeric)
        and rules-array['min','max']='{}','invalid_input');
    elsif kind='date' then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value ~ '^(20[0-9]{2}|2100)-[0-9]{2}-[0-9]{2}$'
        and value::date::text=value and (not rules?'min' or value>=(rules->>'min')) and (not rules?'max' or value<=(rules->>'max'))
        and rules-array['min','max']='{}','invalid_input');
    else perform reserve_sample.require_booking(false,'requirements_changed');end if;
  end loop;
  perform reserve_sample.require_booking(a-allowed='{}','invalid_input');
end$$; and jsonb_typeof(o->'label')='string'
          and length(btrim(o->>'label')) between 1 and 100,false)) from jsonb_array_elements(rules->'options') o)
        and (not rules?'maxSelections' or (jsonb_typeof(rules->'maxSelections')='number' and rules->>'maxSelections' ~ '^[0-9]+
    if val is null then perform reserve_sample.require_booking(not (item->>'required')::boolean,'invalid_input');continue;end if;
    if item->>'family'='policy' or kind in ('yes_no','acknowledgement') then
      perform reserve_sample.require_booking(jsonb_typeof(val)='boolean' and
        (kind='yes_no' or not (item->>'required')::boolean or val='true'),'invalid_input');
    elsif kind in ('short_text','long_text') then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value=btrim(value) and length(value) between 1 and
        least(coalesce((rules->>'maxLength')::int,1200),case kind when 'short_text' then 160 else 1200 end)
        and translate(value,chr(9)||chr(10)||chr(13),'') !~ '[[:cntrl:]]' and rules-'maxLength'='{}','invalid_input');
    elsif kind in ('single_choice','multiple_choice') then
      choices:=case when kind='single_choice' then jsonb_build_array(val) else val end;
      select array_agg(o->>'id' order by n) into options from jsonb_array_elements(rules->'options') with ordinality v(o,n);
      perform reserve_sample.require_booking(jsonb_typeof(choices)='array' and cardinality(options) between 1 and 12
        and jsonb_array_length(choices) between 1 and least(12,coalesce((rules->>'maxSelections')::int,12))
        and rules-array['options','maxSelections']='{}','invalid_input');
      for choice in select jsonb_array_elements_text(choices) loop
        perform reserve_sample.require_booking(choice=any(options),'invalid_input');
      end loop;
      perform reserve_sample.require_booking((select count(distinct v)=count(*) and bool_and(jsonb_typeof(v)='string') from jsonb_array_elements(choices) v),'invalid_input');
    elsif kind='number' then
      perform reserve_sample.require_booking(jsonb_typeof(val)='number' and (val::text) ~ '^-?[0-9]{1,15}([.][0-9]{1,8})?$'
        and (not rules?'min' or val::numeric >= (rules->>'min')::numeric) and (not rules?'max' or val::numeric <= (rules->>'max')::numeric)
        and rules-array['min','max']='{}','invalid_input');
    elsif kind='date' then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value ~ '^(20[0-9]{2}|2100)-[0-9]{2}-[0-9]{2}$'
        and value::date::text=value and (not rules?'min' or value>=(rules->>'min')) and (not rules?'max' or value<=(rules->>'max'))
        and rules-array['min','max']='{}','invalid_input');
    else perform reserve_sample.require_booking(false,'requirements_changed');end if;
  end loop;
  perform reserve_sample.require_booking(a-allowed='{}','invalid_input');
end$$;
          and (rules->>'maxSelections')::integer between 1 and jsonb_array_length(rules->'options'))),'requirements_changed');
    elsif kind in ('short_text','long_text') then
      perform reserve_sample.require_booking(rules-'maxLength'='{}' and (not rules?'maxLength' or (jsonb_typeof(rules->'maxLength')='number'
        and rules->>'maxLength' ~ '^[0-9]+
    if val is null then perform reserve_sample.require_booking(not (item->>'required')::boolean,'invalid_input');continue;end if;
    if item->>'family'='policy' or kind in ('yes_no','acknowledgement') then
      perform reserve_sample.require_booking(jsonb_typeof(val)='boolean' and
        (kind='yes_no' or not (item->>'required')::boolean or val='true'),'invalid_input');
    elsif kind in ('short_text','long_text') then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value=btrim(value) and length(value) between 1 and
        least(coalesce((rules->>'maxLength')::int,1200),case kind when 'short_text' then 160 else 1200 end)
        and translate(value,chr(9)||chr(10)||chr(13),'') !~ '[[:cntrl:]]' and rules-'maxLength'='{}','invalid_input');
    elsif kind in ('single_choice','multiple_choice') then
      choices:=case when kind='single_choice' then jsonb_build_array(val) else val end;
      select array_agg(o->>'id' order by n) into options from jsonb_array_elements(rules->'options') with ordinality v(o,n);
      perform reserve_sample.require_booking(jsonb_typeof(choices)='array' and cardinality(options) between 1 and 12
        and jsonb_array_length(choices) between 1 and least(12,coalesce((rules->>'maxSelections')::int,12))
        and rules-array['options','maxSelections']='{}','invalid_input');
      for choice in select jsonb_array_elements_text(choices) loop
        perform reserve_sample.require_booking(choice=any(options),'invalid_input');
      end loop;
      perform reserve_sample.require_booking((select count(distinct v)=count(*) and bool_and(jsonb_typeof(v)='string') from jsonb_array_elements(choices) v),'invalid_input');
    elsif kind='number' then
      perform reserve_sample.require_booking(jsonb_typeof(val)='number' and (val::text) ~ '^-?[0-9]{1,15}([.][0-9]{1,8})?$'
        and (not rules?'min' or val::numeric >= (rules->>'min')::numeric) and (not rules?'max' or val::numeric <= (rules->>'max')::numeric)
        and rules-array['min','max']='{}','invalid_input');
    elsif kind='date' then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value ~ '^(20[0-9]{2}|2100)-[0-9]{2}-[0-9]{2}$'
        and value::date::text=value and (not rules?'min' or value>=(rules->>'min')) and (not rules?'max' or value<=(rules->>'max'))
        and rules-array['min','max']='{}','invalid_input');
    else perform reserve_sample.require_booking(false,'requirements_changed');end if;
  end loop;
  perform reserve_sample.require_booking(a-allowed='{}','invalid_input');
end$$; and (rules->>'maxLength')::int between 1 and case when kind='short_text' then 160 else 1200 end)),'requirements_changed');
    elsif kind in ('number','date') then
      perform reserve_sample.require_booking(rules-array['min','max']='{}' and (not (rules ?& array['min','max']) or rules->'min'<=rules->'max'),'requirements_changed');
      for choice in select jsonb_object_keys(rules) loop
        perform reserve_sample.require_booking(case kind when 'number' then jsonb_typeof(rules->choice)='number' else
          jsonb_typeof(rules->choice)='string' and rules->>choice ~ '^(20[0-9]{2}|2100)-[0-9]{2}-[0-9]{2}
    if val is null then perform reserve_sample.require_booking(not (item->>'required')::boolean,'invalid_input');continue;end if;
    if item->>'family'='policy' or kind in ('yes_no','acknowledgement') then
      perform reserve_sample.require_booking(jsonb_typeof(val)='boolean' and
        (kind='yes_no' or not (item->>'required')::boolean or val='true'),'invalid_input');
    elsif kind in ('short_text','long_text') then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value=btrim(value) and length(value) between 1 and
        least(coalesce((rules->>'maxLength')::int,1200),case kind when 'short_text' then 160 else 1200 end)
        and translate(value,chr(9)||chr(10)||chr(13),'') !~ '[[:cntrl:]]' and rules-'maxLength'='{}','invalid_input');
    elsif kind in ('single_choice','multiple_choice') then
      choices:=case when kind='single_choice' then jsonb_build_array(val) else val end;
      select array_agg(o->>'id' order by n) into options from jsonb_array_elements(rules->'options') with ordinality v(o,n);
      perform reserve_sample.require_booking(jsonb_typeof(choices)='array' and cardinality(options) between 1 and 12
        and jsonb_array_length(choices) between 1 and least(12,coalesce((rules->>'maxSelections')::int,12))
        and rules-array['options','maxSelections']='{}','invalid_input');
      for choice in select jsonb_array_elements_text(choices) loop
        perform reserve_sample.require_booking(choice=any(options),'invalid_input');
      end loop;
      perform reserve_sample.require_booking((select count(distinct v)=count(*) and bool_and(jsonb_typeof(v)='string') from jsonb_array_elements(choices) v),'invalid_input');
    elsif kind='number' then
      perform reserve_sample.require_booking(jsonb_typeof(val)='number' and (val::text) ~ '^-?[0-9]{1,15}([.][0-9]{1,8})?$'
        and (not rules?'min' or val::numeric >= (rules->>'min')::numeric) and (not rules?'max' or val::numeric <= (rules->>'max')::numeric)
        and rules-array['min','max']='{}','invalid_input');
    elsif kind='date' then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value ~ '^(20[0-9]{2}|2100)-[0-9]{2}-[0-9]{2}$'
        and value::date::text=value and (not rules?'min' or value>=(rules->>'min')) and (not rules?'max' or value<=(rules->>'max'))
        and rules-array['min','max']='{}','invalid_input');
    else perform reserve_sample.require_booking(false,'requirements_changed');end if;
  end loop;
  perform reserve_sample.require_booking(a-allowed='{}','invalid_input');
end$$; and (rules->>choice)::date::text=rules->>choice end,'requirements_changed');
      end loop;
    else perform reserve_sample.require_booking(rules='{}' and (item->>'family'='policy' or kind in ('acknowledgement','yes_no')),'requirements_changed');
    end if;
    val:=a->k;
    if val is null then perform reserve_sample.require_booking(not (item->>'required')::boolean,'invalid_input');continue;end if;
    if item->>'family'='policy' or kind in ('yes_no','acknowledgement') then
      perform reserve_sample.require_booking(jsonb_typeof(val)='boolean' and
        (kind='yes_no' or not (item->>'required')::boolean or val='true'),'invalid_input');
    elsif kind in ('short_text','long_text') then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value=btrim(value) and length(value) between 1 and
        least(coalesce((rules->>'maxLength')::int,1200),case kind when 'short_text' then 160 else 1200 end)
        and translate(value,chr(9)||chr(10)||chr(13),'') !~ '[[:cntrl:]]' and rules-'maxLength'='{}','invalid_input');
    elsif kind in ('single_choice','multiple_choice') then
      choices:=case when kind='single_choice' then jsonb_build_array(val) else val end;
      select array_agg(o->>'id' order by n) into options from jsonb_array_elements(rules->'options') with ordinality v(o,n);
      perform reserve_sample.require_booking(jsonb_typeof(choices)='array' and cardinality(options) between 1 and 12
        and jsonb_array_length(choices) between 1 and least(12,coalesce((rules->>'maxSelections')::int,12))
        and rules-array['options','maxSelections']='{}','invalid_input');
      for choice in select jsonb_array_elements_text(choices) loop
        perform reserve_sample.require_booking(choice=any(options),'invalid_input');
      end loop;
      perform reserve_sample.require_booking((select count(distinct v)=count(*) and bool_and(jsonb_typeof(v)='string') from jsonb_array_elements(choices) v),'invalid_input');
    elsif kind='number' then
      perform reserve_sample.require_booking(jsonb_typeof(val)='number' and (val::text) ~ '^-?[0-9]{1,15}([.][0-9]{1,8})?$'
        and (not rules?'min' or val::numeric >= (rules->>'min')::numeric) and (not rules?'max' or val::numeric <= (rules->>'max')::numeric)
        and rules-array['min','max']='{}','invalid_input');
    elsif kind='date' then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value ~ '^(20[0-9]{2}|2100)-[0-9]{2}-[0-9]{2}$'
        and value::date::text=value and (not rules?'min' or value>=(rules->>'min')) and (not rules?'max' or value<=(rules->>'max'))
        and rules-array['min','max']='{}','invalid_input');
    else perform reserve_sample.require_booking(false,'requirements_changed');end if;
  end loop;
  perform reserve_sample.require_booking(a-allowed='{}','invalid_input');
end$$; and value !~ '[[:cntrl:]]','invalid_input');
    if k<>contact then perform reserve_sample.require_booking(length(value) between 1 and 80 and value=normalize(value),'invalid_input');end if;
  end loop;
  value:=person->>contact;
  perform reserve_sample.require_booking(case contact when 'email' then value=lower(value) and length(value)<=254 and value ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
    else value ~ '^[+][1-9][0-9]{6,14}$' end,'invalid_input');
  perform reserve_sample.require_booking(jsonb_typeof(a)='object','invalid_input');
  for item in select * from jsonb_array_elements(form->'items') loop
    kind:=item->>'kind';rules:=item->'rules';k:='item_'||(item->>'id')||'_'||(item->>'revision');allowed:=array_append(allowed,k);
    -- Check the published schema before considering an optional omission.
    if kind in ('single_choice','multiple_choice') then
      perform reserve_sample.require_booking(jsonb_typeof(rules->'options')='array' and jsonb_array_length(rules->'options') between 1 and 12
        and (rules-case when kind='single_choice' then array['options'] else array['options','maxSelections'] end)='{}'
        and (select count(*)=count(distinct o->>'id') and bool_and(jsonb_typeof(o)='object' and o-array['id','label']='{}' and
          jsonb_typeof(o->'id')='string' and o->>'id' ~ '^[a-z][a-z0-9_-]{0,31}
    if val is null then perform reserve_sample.require_booking(not (item->>'required')::boolean,'invalid_input');continue;end if;
    if item->>'family'='policy' or kind in ('yes_no','acknowledgement') then
      perform reserve_sample.require_booking(jsonb_typeof(val)='boolean' and
        (kind='yes_no' or not (item->>'required')::boolean or val='true'),'invalid_input');
    elsif kind in ('short_text','long_text') then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value=btrim(value) and length(value) between 1 and
        least(coalesce((rules->>'maxLength')::int,1200),case kind when 'short_text' then 160 else 1200 end)
        and translate(value,chr(9)||chr(10)||chr(13),'') !~ '[[:cntrl:]]' and rules-'maxLength'='{}','invalid_input');
    elsif kind in ('single_choice','multiple_choice') then
      choices:=case when kind='single_choice' then jsonb_build_array(val) else val end;
      select array_agg(o->>'id' order by n) into options from jsonb_array_elements(rules->'options') with ordinality v(o,n);
      perform reserve_sample.require_booking(jsonb_typeof(choices)='array' and cardinality(options) between 1 and 12
        and jsonb_array_length(choices) between 1 and least(12,coalesce((rules->>'maxSelections')::int,12))
        and rules-array['options','maxSelections']='{}','invalid_input');
      for choice in select jsonb_array_elements_text(choices) loop
        perform reserve_sample.require_booking(choice=any(options),'invalid_input');
      end loop;
      perform reserve_sample.require_booking((select count(distinct v)=count(*) and bool_and(jsonb_typeof(v)='string') from jsonb_array_elements(choices) v),'invalid_input');
    elsif kind='number' then
      perform reserve_sample.require_booking(jsonb_typeof(val)='number' and (val::text) ~ '^-?[0-9]{1,15}([.][0-9]{1,8})?$'
        and (not rules?'min' or val::numeric >= (rules->>'min')::numeric) and (not rules?'max' or val::numeric <= (rules->>'max')::numeric)
        and rules-array['min','max']='{}','invalid_input');
    elsif kind='date' then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value ~ '^(20[0-9]{2}|2100)-[0-9]{2}-[0-9]{2}$'
        and value::date::text=value and (not rules?'min' or value>=(rules->>'min')) and (not rules?'max' or value<=(rules->>'max'))
        and rules-array['min','max']='{}','invalid_input');
    else perform reserve_sample.require_booking(false,'requirements_changed');end if;
  end loop;
  perform reserve_sample.require_booking(a-allowed='{}','invalid_input');
end$$; and jsonb_typeof(o->'label')='string'
          and length(btrim(o->>'label')) between 1 and 100) from jsonb_array_elements(rules->'options') o)
        and (not rules?'maxSelections' or (jsonb_typeof(rules->'maxSelections')='number' and rules->>'maxSelections' ~ '^[0-9]+
    if val is null then perform reserve_sample.require_booking(not (item->>'required')::boolean,'invalid_input');continue;end if;
    if item->>'family'='policy' or kind in ('yes_no','acknowledgement') then
      perform reserve_sample.require_booking(jsonb_typeof(val)='boolean' and
        (kind='yes_no' or not (item->>'required')::boolean or val='true'),'invalid_input');
    elsif kind in ('short_text','long_text') then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value=btrim(value) and length(value) between 1 and
        least(coalesce((rules->>'maxLength')::int,1200),case kind when 'short_text' then 160 else 1200 end)
        and translate(value,chr(9)||chr(10)||chr(13),'') !~ '[[:cntrl:]]' and rules-'maxLength'='{}','invalid_input');
    elsif kind in ('single_choice','multiple_choice') then
      choices:=case when kind='single_choice' then jsonb_build_array(val) else val end;
      select array_agg(o->>'id' order by n) into options from jsonb_array_elements(rules->'options') with ordinality v(o,n);
      perform reserve_sample.require_booking(jsonb_typeof(choices)='array' and cardinality(options) between 1 and 12
        and jsonb_array_length(choices) between 1 and least(12,coalesce((rules->>'maxSelections')::int,12))
        and rules-array['options','maxSelections']='{}','invalid_input');
      for choice in select jsonb_array_elements_text(choices) loop
        perform reserve_sample.require_booking(choice=any(options),'invalid_input');
      end loop;
      perform reserve_sample.require_booking((select count(distinct v)=count(*) and bool_and(jsonb_typeof(v)='string') from jsonb_array_elements(choices) v),'invalid_input');
    elsif kind='number' then
      perform reserve_sample.require_booking(jsonb_typeof(val)='number' and (val::text) ~ '^-?[0-9]{1,15}([.][0-9]{1,8})?$'
        and (not rules?'min' or val::numeric >= (rules->>'min')::numeric) and (not rules?'max' or val::numeric <= (rules->>'max')::numeric)
        and rules-array['min','max']='{}','invalid_input');
    elsif kind='date' then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value ~ '^(20[0-9]{2}|2100)-[0-9]{2}-[0-9]{2}$'
        and value::date::text=value and (not rules?'min' or value>=(rules->>'min')) and (not rules?'max' or value<=(rules->>'max'))
        and rules-array['min','max']='{}','invalid_input');
    else perform reserve_sample.require_booking(false,'requirements_changed');end if;
  end loop;
  perform reserve_sample.require_booking(a-allowed='{}','invalid_input');
end$$;
          and (rules->>'maxSelections')::integer between 1 and jsonb_array_length(rules->'options'))),'requirements_changed');
    elsif kind in ('short_text','long_text') then
      perform reserve_sample.require_booking(rules-'maxLength'='{}' and (not rules?'maxLength' or (jsonb_typeof(rules->'maxLength')='number'
        and rules->>'maxLength' ~ '^[0-9]+
    if val is null then perform reserve_sample.require_booking(not (item->>'required')::boolean,'invalid_input');continue;end if;
    if item->>'family'='policy' or kind in ('yes_no','acknowledgement') then
      perform reserve_sample.require_booking(jsonb_typeof(val)='boolean' and
        (kind='yes_no' or not (item->>'required')::boolean or val='true'),'invalid_input');
    elsif kind in ('short_text','long_text') then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value=btrim(value) and length(value) between 1 and
        least(coalesce((rules->>'maxLength')::int,1200),case kind when 'short_text' then 160 else 1200 end)
        and translate(value,chr(9)||chr(10)||chr(13),'') !~ '[[:cntrl:]]' and rules-'maxLength'='{}','invalid_input');
    elsif kind in ('single_choice','multiple_choice') then
      choices:=case when kind='single_choice' then jsonb_build_array(val) else val end;
      select array_agg(o->>'id' order by n) into options from jsonb_array_elements(rules->'options') with ordinality v(o,n);
      perform reserve_sample.require_booking(jsonb_typeof(choices)='array' and cardinality(options) between 1 and 12
        and jsonb_array_length(choices) between 1 and least(12,coalesce((rules->>'maxSelections')::int,12))
        and rules-array['options','maxSelections']='{}','invalid_input');
      for choice in select jsonb_array_elements_text(choices) loop
        perform reserve_sample.require_booking(choice=any(options),'invalid_input');
      end loop;
      perform reserve_sample.require_booking((select count(distinct v)=count(*) and bool_and(jsonb_typeof(v)='string') from jsonb_array_elements(choices) v),'invalid_input');
    elsif kind='number' then
      perform reserve_sample.require_booking(jsonb_typeof(val)='number' and (val::text) ~ '^-?[0-9]{1,15}([.][0-9]{1,8})?$'
        and (not rules?'min' or val::numeric >= (rules->>'min')::numeric) and (not rules?'max' or val::numeric <= (rules->>'max')::numeric)
        and rules-array['min','max']='{}','invalid_input');
    elsif kind='date' then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value ~ '^(20[0-9]{2}|2100)-[0-9]{2}-[0-9]{2}$'
        and value::date::text=value and (not rules?'min' or value>=(rules->>'min')) and (not rules?'max' or value<=(rules->>'max'))
        and rules-array['min','max']='{}','invalid_input');
    else perform reserve_sample.require_booking(false,'requirements_changed');end if;
  end loop;
  perform reserve_sample.require_booking(a-allowed='{}','invalid_input');
end$$; and (rules->>'maxLength')::int between 1 and case when kind='short_text' then 160 else 1200 end)),'requirements_changed');
    elsif kind in ('number','date') then
      perform reserve_sample.require_booking(rules-array['min','max']='{}' and (not (rules ?& array['min','max']) or rules->'min'<=rules->'max'),'requirements_changed');
      for choice in select jsonb_object_keys(rules) loop
        perform reserve_sample.require_booking(case kind when 'number' then jsonb_typeof(rules->choice)='number' else
          jsonb_typeof(rules->choice)='string' and rules->>choice ~ '^(20[0-9]{2}|2100)-[0-9]{2}-[0-9]{2}
    if val is null then perform reserve_sample.require_booking(not (item->>'required')::boolean,'invalid_input');continue;end if;
    if item->>'family'='policy' or kind in ('yes_no','acknowledgement') then
      perform reserve_sample.require_booking(jsonb_typeof(val)='boolean' and
        (kind='yes_no' or not (item->>'required')::boolean or val='true'),'invalid_input');
    elsif kind in ('short_text','long_text') then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value=btrim(value) and length(value) between 1 and
        least(coalesce((rules->>'maxLength')::int,1200),case kind when 'short_text' then 160 else 1200 end)
        and translate(value,chr(9)||chr(10)||chr(13),'') !~ '[[:cntrl:]]' and rules-'maxLength'='{}','invalid_input');
    elsif kind in ('single_choice','multiple_choice') then
      choices:=case when kind='single_choice' then jsonb_build_array(val) else val end;
      select array_agg(o->>'id' order by n) into options from jsonb_array_elements(rules->'options') with ordinality v(o,n);
      perform reserve_sample.require_booking(jsonb_typeof(choices)='array' and cardinality(options) between 1 and 12
        and jsonb_array_length(choices) between 1 and least(12,coalesce((rules->>'maxSelections')::int,12))
        and rules-array['options','maxSelections']='{}','invalid_input');
      for choice in select jsonb_array_elements_text(choices) loop
        perform reserve_sample.require_booking(choice=any(options),'invalid_input');
      end loop;
      perform reserve_sample.require_booking((select count(distinct v)=count(*) and bool_and(jsonb_typeof(v)='string') from jsonb_array_elements(choices) v),'invalid_input');
    elsif kind='number' then
      perform reserve_sample.require_booking(jsonb_typeof(val)='number' and (val::text) ~ '^-?[0-9]{1,15}([.][0-9]{1,8})?$'
        and (not rules?'min' or val::numeric >= (rules->>'min')::numeric) and (not rules?'max' or val::numeric <= (rules->>'max')::numeric)
        and rules-array['min','max']='{}','invalid_input');
    elsif kind='date' then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value ~ '^(20[0-9]{2}|2100)-[0-9]{2}-[0-9]{2}$'
        and value::date::text=value and (not rules?'min' or value>=(rules->>'min')) and (not rules?'max' or value<=(rules->>'max'))
        and rules-array['min','max']='{}','invalid_input');
    else perform reserve_sample.require_booking(false,'requirements_changed');end if;
  end loop;
  perform reserve_sample.require_booking(a-allowed='{}','invalid_input');
end$$; and (rules->>choice)::date::text=rules->>choice end,'requirements_changed');
      end loop;
    else perform reserve_sample.require_booking(rules='{}' and (item->>'family'='policy' or kind in ('acknowledgement','yes_no')),'requirements_changed');
    end if;
    val:=a->k;
    if val is null then perform reserve_sample.require_booking(not (item->>'required')::boolean,'invalid_input');continue;end if;
    if item->>'family'='policy' or kind in ('yes_no','acknowledgement') then
      perform reserve_sample.require_booking(jsonb_typeof(val)='boolean' and
        (kind='yes_no' or not (item->>'required')::boolean or val='true'),'invalid_input');
    elsif kind in ('short_text','long_text') then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value=btrim(value) and length(value) between 1 and
        least(coalesce((rules->>'maxLength')::int,1200),case kind when 'short_text' then 160 else 1200 end)
        and translate(value,chr(9)||chr(10)||chr(13),'') !~ '[[:cntrl:]]' and rules-'maxLength'='{}','invalid_input');
    elsif kind in ('single_choice','multiple_choice') then
      choices:=case when kind='single_choice' then jsonb_build_array(val) else val end;
      select array_agg(o->>'id' order by n) into options from jsonb_array_elements(rules->'options') with ordinality v(o,n);
      perform reserve_sample.require_booking(jsonb_typeof(choices)='array' and cardinality(options) between 1 and 12
        and jsonb_array_length(choices) between 1 and least(12,coalesce((rules->>'maxSelections')::int,12))
        and rules-array['options','maxSelections']='{}','invalid_input');
      for choice in select jsonb_array_elements_text(choices) loop
        perform reserve_sample.require_booking(choice=any(options),'invalid_input');
      end loop;
      perform reserve_sample.require_booking((select count(distinct v)=count(*) and bool_and(jsonb_typeof(v)='string') from jsonb_array_elements(choices) v),'invalid_input');
    elsif kind='number' then
      perform reserve_sample.require_booking(jsonb_typeof(val)='number' and (val::text) ~ '^-?[0-9]{1,15}([.][0-9]{1,8})?$'
        and (not rules?'min' or val::numeric >= (rules->>'min')::numeric) and (not rules?'max' or val::numeric <= (rules->>'max')::numeric)
        and rules-array['min','max']='{}','invalid_input');
    elsif kind='date' then
      value:=val#>>'{}';
      perform reserve_sample.require_booking(jsonb_typeof(val)='string' and value ~ '^(20[0-9]{2}|2100)-[0-9]{2}-[0-9]{2}$'
        and value::date::text=value and (not rules?'min' or value>=(rules->>'min')) and (not rules?'max' or value<=(rules->>'max'))
        and rules-array['min','max']='{}','invalid_input');
    else perform reserve_sample.require_booking(false,'requirements_changed');end if;
  end loop;
  perform reserve_sample.require_booking(a-allowed='{}','invalid_input');
end$$;
