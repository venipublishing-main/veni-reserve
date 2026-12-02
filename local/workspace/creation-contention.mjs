import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import process from "node:process";
import console from "node:console";
import {
  install,
  keyFile,
  seed,
  decision,
  configureHours,
} from "../published-catalogue/fixture.mjs";
import { installCommit } from "../published-catalogue/commit-fixture.mjs";
import { installFormReader } from "../published-catalogue/form-fixture.mjs";
import {
  bookingTransport,
  reviewedRequest,
} from "../published-catalogue/public-booking.mjs";
import { catalogue } from "../published-catalogue/contract.mjs";
import { dayReader } from "../published-catalogue/day-reader.mjs";
import { futureMonday } from "../published-catalogue/proposal-acceptance.mjs";
import { ok, rpc, sql } from "../practitioner-schedules/fixture.mjs";

if (sql("select to_regnamespace('reserve_sample') is null") === "t") {
  install();
  installFormReader();
  installCommit();
}
const assisted = process.argv.includes("--assisted"),
  item = randomUUID();
const slug = assisted ? "assisted-" + item.slice(0, 8) : "creation-studio",
  f = await seed(false);
decision(f.target);
const { customer, version } = await configureHours(f, slug);
sql(`insert into reserve_internal.booking_form_settings values('${f.target}',false,'email');
insert into reserve_internal.customer_profiles(tenant_id,customer_id,given_name,surname) values('${f.target}','${customer}','Existing','Customer');`);
const q = {
    slug,
    version,
    service: f.wheel,
    location: f.river,
    staff: f.mara,
    automatic: false,
  },
  date = futureMonday(),
  stack = dirname(keyFile),
  reader = dayReader(stack),
  writer = bookingTransport(stack);
const rpcArgs = {
  target: f.target,
  service: f.wheel,
  location: f.river,
  practitioner: f.mara,
  customer,
};
const call = async (name, args) => {
  for (let i = 0; i < 3; i++) {
    const r = await rpc(f.token, name, args),
      v = await r.json();
    if (!["40001", "40P01"].includes(v.code)) return { ok: r.ok, v };
  }
  throw Error("Unresolved transaction");
};
let capture;
if (assisted) {
  sql(`insert into reserve_internal.booking_form_items(tenant_id,id,family,customer_visible) values('${f.target}','${item}','question',true);
 insert into reserve_internal.booking_form_revisions(tenant_id,item_id,revision,family,kind,wording,required) values('${f.target}','${item}',1,'question','yes_no','Synthetic arrival question',true);
 update reserve_internal.booking_form_items set published_revision=1 where tenant_id='${f.target}' and id='${item}'`);
  const { version } = await ok(
    await rpc(f.token, "creation_requirements", {
      target: f.target,
      customer,
      service: f.wheel,
      location: f.river,
    }),
  );
  capture = {
    version,
    channel: "in_person",
    destination: "desk@example.invalid",
    responses: [{ key: "item_" + item + "_1", value: false }],
  };
}
const commitName = assisted ? "commit_assisted_creation" : "commit_creation";
const offer = async (start_ms) => {
  const args = { ...rpcArgs, start_ms, ...(assisted ? { capture } : {}) };
  return {
    ...args,
    review: (
      await ok(
        await rpc(
          f.token,
          assisted ? "review_booking" : "creation_review",
          args,
        ),
      )
    ).review,
    request_key: randomUUID(),
    receipt_only: false,
  };
};
try {
  const dto = await catalogue(readFileSync(keyFile, "utf8"), q),
    form = await reader.form(q),
    day = await reader.read({ q, date });
  const [first, last] = [day.starts[0], day.starts.at(-1)];
  const op = await offer(first),
    request = reviewedRequest(
      {
        selected: { q, date, start: first },
        people: {
          mode: "self",
          first: "Synthetic",
          last: "Guest",
          email: "guest@example.invalid",
        },
        answers: assisted ? { ["item_" + item + "_1"]: true } : {},
      },
      dto,
      form,
    );
  const ticket = await writer.prepare(slug, request);
  const results = await Promise.all([
    writer.commit(slug, ticket),
    call(commitName, op),
  ]);
  assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
  const occupied = (ms) =>
    sql(
      `select count(*) from reserve_internal.appointments where tenant_id='${f.target}' and staff_id='${f.mara}' and occupied @> ${ms}::bigint`,
    );
  assert.equal(occupied(first), "1");
  const original = await call(commitName, await offer(last));
  assert.ok(original.ok, JSON.stringify(original.v));
  const booking = original.v.appointment_id,
    mid = day.starts.find((ms) => ms > first + 7200000 && ms < last - 3600000);
  const creation = await offer(mid),
    move = await ok(
      await rpc(f.token, "named_move_day", {
        target: f.target,
        booking,
        expected: 1,
        on_date: date,
        destination: f.mara,
      }),
    );
  assert.ok(move.starts.includes(mid));
  const moved = {
    target: f.target,
    booking,
    expected: 1,
    service: f.wheel,
    location: f.river,
    practitioner: f.mara,
    start_ms: mid,
    review: move.review,
    request_key: randomUUID(),
    receipt_only: false,
  };
  const race = await Promise.all([
    call("move_scheduled_appointment", moved),
    call(commitName, creation),
  ]);
  assert.equal(race.filter((r) => r.ok).length, 1, JSON.stringify(race));
  assert.equal(occupied(mid), "1");
  assert.equal(occupied(last), race[0].ok ? "0" : "1");
  console.log(
    "PASS one winner and preserved buffered allocation in guest/operator creation and reviewed move/operator creation races",
  );
} finally {
  await reader.close();
  await writer.close();
}
