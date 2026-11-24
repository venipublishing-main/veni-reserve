import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { sql, uuid } from "../practitioner-schedules/fixture.mjs";

export function installFormReader() {
  sql(
    "set reserve.local_catalogue_fixture='reserve_m32_local';\n" +
      readFileSync(new URL("./form.sql", import.meta.url), "utf8"),
  );
}
export function seedForm(f) {
  const target = uuid(f.target);
  const definitions = [
    [
      "material",
      "question",
      "single_choice",
      "Which practice material would you like?",
      true,
      {
        options: [
          { id: "clay", label: "Studio clay" },
          { id: "paper", label: "Practice paper" },
        ],
      },
      uuid(f.wheel),
    ],
    [
      "notes",
      "question",
      "short_text",
      "What would you like to practise?",
      false,
      {},
      null,
    ],
    [
      "terms",
      "policy",
      "booking_terms",
      "I acknowledge the fictional studio booking terms.",
      true,
      {},
      null,
    ],
    [
      "privacy",
      "policy",
      "privacy_notice",
      "I have read the fictional studio privacy notice.",
      true,
      {},
      null,
    ],
    [
      "marketing",
      "policy",
      "marketing",
      "I would like occasional fictional studio news.",
      false,
      {},
      null,
    ],
  ];
  const ids = {};
  let statement =
    "begin; insert into reserve_internal.booking_form_settings values('" +
    target +
    "',true,'email');";
  for (const [
    name,
    family,
    kind,
    wording,
    required,
    rules,
    service,
  ] of definitions) {
    const id = randomUUID();
    ids[name] = id;
    statement += `insert into reserve_internal.booking_form_items(tenant_id,id,family,customer_visible) values('${target}','${id}','${family}',true);
      insert into reserve_internal.booking_form_revisions values('${target}','${id}','${family}',1,${service ? "'" + service + "'" : "null"},null,'${kind}','${wording}',${required},'${JSON.stringify(rules)}');
      update reserve_internal.booking_form_items set published_revision=1 where tenant_id='${target}' and id='${id}';`;
  }
  sql(statement + "commit");
  return ids;
}
export function revise(f, id) {
  return Number(
    sql(`begin;
    insert into reserve_internal.booking_form_revisions
    select r.tenant_id,r.item_id,r.family,r.revision+1,r.service_id,r.location_id,r.kind,r.wording||' Revised.',r.required,r.rules
    from reserve_internal.booking_form_revisions r join reserve_internal.booking_form_items i on i.tenant_id=r.tenant_id and i.id=r.item_id and i.published_revision=r.revision
    where r.tenant_id='${uuid(f.target)}' and r.item_id='${uuid(id)}';
    update reserve_internal.booking_form_items set published_revision=published_revision+1 where tenant_id='${f.target}' and id='${id}' returning published_revision;commit`),
  );
}
