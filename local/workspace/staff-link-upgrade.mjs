import {historicalMoves, verifyUpgrade} from "./reschedule-receipts-upgrade.mjs";
import { withEngine, fixedCommitClock, at, committed } from "../practitioner-schedules/engine-fixture.mjs";
import { prepareDecision } from "./staff-decision-fixture.mjs";
import assert from "node:assert/strict";
import console from "node:console";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import process from "node:process";
import {
  newUser,
  registerClient,
  authorize,
  approveClient,
  withdrawClient,
  createBusiness,
  ok,
  rpc,
  sql,
} from "../practitioner-schedules/fixture.mjs";
import { snapshot } from "../published-catalogue/form-upgrade.mjs";
import { seedAgenda } from "./agenda-fixture.mjs";
import {
  authority,
  checkAuthority,
  checkFinalAuthority,
} from "./staff-link-upgrade-catalog.mjs";

const install = (file) =>
  execFileSync(
    process.execPath,
    ["local/workspace/install-agenda.mjs", process.argv[2], file],
    { stdio: "inherit" },
  );
const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
const roster = "reserve_internal.staff_user_links";
const assignments = () =>
  JSON.parse(
    sql(
      "select coalesce(jsonb_agg(to_jsonb(l) order by id),'[]') from " +
        roster +
        " l",
    ),
  );
const client = await registerClient();
approveClient(client);
try {
  const [manager, worker, assistant] = await Promise.all([
    newUser(),
    newUser(),
    newUser(),
  ]);
  const [token, own, peer] = await Promise.all(
    [manager, worker, assistant].map((u) => authorize(client, u.token)),
  );
  const targets = [
    (await createBusiness(token)).target,
    (await createBusiness(token)).target,
  ];
  await createBusiness(own);
  await createBusiness(peer);
  const fixtures = [];
  const handles = [],
    workers = [worker, assistant];
  const day = "2026-11-24";
  for (const target of targets) {
    const f = seedAgenda(
      sql,
      target,
      manager.id,
      Date.parse(day + "T16:00:00Z"),
      2,
    );
    fixtures.push(f);
    for (const [i, user] of workers.entries()) {
      const membership = randomUUID(),
        staff = i === 0 ? f.staff : f.otherStaff;
      txn(`insert into reserve.memberships(id,tenant_id,user_id,status) values('${membership}','${target}','${user.id}','ACTIVE');
        insert into reserve.membership_roles values('${membership}','10000000-0000-4000-8000-000000000004')`);
      const args = { target, staff, member_user: user.id };
      const { link } = await ok(
        await rpc(token, "set_staff_user_link", {
          ...args,
          revoke_link: false,
          expected_link: null,
        }),
      );
      handles.push({
        args,
        link,
        membership,
        staffToken: i === 0 ? own : peer,
      });
    }
  }
  const [active, paused, other, historical] = handles;
  const legacy = (h, flag) =>
    rpc(token, "set_staff_user_link", {
      ...h.args,
      revoke_link: flag,
      expected_link: flag ? h.link : null,
    }).then((r) => r.json());
  const read = (h, t, name = "today_agenda") =>
    rpc(t, name, { target: h.args.target, local_day: day }).then((r) =>
      r.json(),
    );
  const suspend = (h, status) =>
    txn(
      `update reserve.memberships set status='${status}' where id='${h.membership}'`,
    );
  assert.equal((await legacy(historical, true)).revoked, true);
  suspend(paused, "SUSPENDED");
  assert.equal((await read(active, own)).items.length, 2);
  assert.equal((await read(other, own)).items.length, 2);
  assert.equal((await read(paused, peer)).error, "access_denied");
  const beforeLinks = assignments(),
    catalog31 = authority();
  const dataTables =
    sql(`select format('%I.%I',schemaname,tablename) from pg_tables
    where (schemaname in ('reserve','reserve_internal','reserve_sample','public','performance','performance_internal','veni_account_entitlements','veni_account_routing','veni_account_session') or (schemaname='auth' and tablename='users'))
    and not (schemaname='reserve_internal' and tablename='staff_user_links') order by 1`).split(
      /\r?\n/,
    );
  const beforeRows = snapshot(dataTables);
  install("20261125124957_reserve_staff_link_lifecycle.sql");
  checkAuthority(catalog31, 32);
  assert.equal(snapshot(dataTables), beforeRows);
  const afterLinks = assignments();
  assert.equal(afterLinks.length, beforeLinks.length);
  for (const [i, old] of beforeLinks.entries()) {
    const { creation_key, withdrawal_source, ...row } = afterLinks[i];
    assert.equal(creation_key, null);
    if (old.revoked_at === null) {
      assert.equal(withdrawal_source, "upgrade_reverification");
      assert.ok(row.revoked_at);
      assert.deepEqual({ ...row, revoked_at: null }, old);
    } else {
      assert.equal(withdrawal_source, null);
      assert.deepEqual(row, old);
    }
  }
  console.log(
    "PASS populated v32 retained establishment and historical revocation evidence; unchanged records in",
    dataTables.length,
    "relations; exact authority delta",
  );
  suspend(paused, "ACTIVE");
  for (const h of handles) {
    assert.equal((await read(h, h.staffToken)).error, "staff_link_required");
    assert.equal((await read(h, token)).items.length, 4);
  }
  const committedKey = randomUUID();
  const { link: replacement } = await ok(
    await rpc(token, "establish_staff_link", {
      ...active.args,
      creation_key: committedKey,
    }),
  );
  assert.notEqual(replacement, active.link);
  assert.deepEqual(await legacy(active, true), { error: "link_conflict" });
  assert.equal((await read(active, own)).items.length, 2);
  const catalog32 = authority(),
    allTables = [...dataTables, roster, "reserve_internal.staff_link_fences"],
    rows32 = snapshot(allTables);
  install("20261125130104_reserve_operational_calendar.sql");
  checkAuthority(catalog32, 33);
  assert.equal(snapshot(allTables), rows32);
  for (const h of handles) {
    const page = await read(h, h.staffToken, "calendar_page");
    if (h === active)
      assert.ok(
        page.items.length === 2 &&
          page.items.every((a) => a.staffId === h.args.staff),
      );
    else assert.equal(page.error, "staff_link_required");
    assert.equal((await read(h, token, "calendar_page")).items.length, 4);
  }
  console.log(
    "PASS populated v33 Calendar retained scoped access in both businesses and data and assignment history; compared actual grants with intended grants and identified the legacy delegate discrepancy",
  );
  const catalog33 = authority();
  install("20261125180459_reserve_require_staff_creation_key.sql");
  checkFinalAuthority(catalog33);
  assert.equal(snapshot(allTables), rows32);
  for (const h of handles)
    assert.deepEqual(await legacy(h, false), {
      error: "creation_key_required",
    });
  assert.deepEqual(await legacy(active, true), { error: "link_conflict" });
  assert.equal((await read(active, own, "calendar_page")).items.length, 2);
  assert.equal(
    (await read(other, own, "calendar_page")).error,
    "staff_link_required",
  );
  console.log(
    "PASS v34 refuses unkeyed creation; legacy exact-ID revocation cannot affect replacements",
  );
  install("20261126044556_reserve_staff_decision_lifecycle.sql");
  assert.equal(snapshot(allTables), rows32);
  assert.deepEqual(
    await ok(
      await rpc(token, "establish_staff_link", {
        ...active.args,
        creation_key: committedKey,
      }),
    ),
    { link: replacement },
  );
  const pending = [];
  for (const h of handles.slice(1))
    pending.push(await prepareDecision(token, h.args));
  suspend(paused, "SUSPENDED");
  assert.equal(
    (await (await rpc(token, "establish_staff_link", pending[0])).json()).error,
    "link_conflict",
  );
  suspend(paused, "ACTIVE");
  suspend(other, "REVOKED");
  suspend(other, "ACTIVE");
  assert.equal(
    (await (await rpc(token, "establish_staff_link", pending[1])).json()).error,
    "link_conflict",
  );
  // Retiring this member in the other business cannot invalidate a different
  // practitioner decision or an independent business's pending decision.
  for (const args of [pending[0], pending[2]])
    assert.ok((await ok(await rpc(token, "establish_staff_link", args))).link);
  const beforeDetail = snapshot([
    ...allTables,
    "reserve_internal.staff_link_decisions",
  ]);
  install("20261126044836_reserve_appointment_detail.sql");
  assert.equal(
    snapshot([...allTables, "reserve_internal.staff_link_decisions"]),
    beforeDetail,
  );
  const booking = sql(
    `select id from reserve_internal.appointments where tenant_id='${active.args.target}' and staff_id='${active.args.staff}' limit 1`,
  );
  const d = await ok(
    await rpc(own, "appointment_detail", {
      target: active.args.target,
      booking,
    }),
  );
  assert.equal(d.practitioner, "Alex Vale");
  assert.equal(
    sql(
      "select has_function_privilege('anon','public.reserve_appointment_detail(uuid,uuid,integer,integer)','execute'),has_function_privilege('service_role','reserve_internal.appointment_detail(uuid,uuid,integer,integer)','execute'),has_function_privilege('authenticated','reserve_internal.appointment_detail(uuid,uuid,integer,integer)','execute')",
    ),
    "f|f|t",
  );
  console.log(
    "PASS populated 35–36 preserve existing appointments and history; decisions survive temporary suspension and independent practitioner withdrawals",
  );
  const unused = await prepareDecision(token, active.args),
    unrelated = await prepareDecision(token, other.args);
  const exact = {
    ...active.args,
    expected_link: replacement,
    revoke_link: true,
  };
  assert.equal(
    (await ok(await rpc(token, "set_staff_user_link", exact))).revoked,
    true,
  );
  const before37 = snapshot(allTables);
  install("20261126053856_reserve_workspace_confirmation.sql");
  assert.equal(snapshot(allTables), before37);
  assert.deepEqual(
    await (await rpc(token, "establish_staff_link", unused)).json(),
    { error: "link_conflict" },
  );
  assert.ok(
    (await ok(await rpc(token, "establish_staff_link", unrelated))).link,
  );
  const verified = await prepareDecision(token, active.args);
  assert.ok(
    (await ok(await rpc(token, "establish_staff_link", verified))).link,
  );
  assert.deepEqual(
    await (await rpc(token, "set_staff_user_link", exact)).json(),
    { error: "link_conflict" },
  );
  console.log(
    "PASS populated v37 preserved assignments and operational records, retired affected unused decisions and preserved unrelated decisions",
  );
  const before38 = snapshot([
    ...allTables,
    "reserve_internal.staff_link_decisions",
  ]);
  const acl = () =>
    sql(
      `select concat_ws('|',n.nspname,p.oid::regprocedure::text,coalesce(p.proacl::text,'default')) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('reserve_internal','reserve','public') and p.proname not in ('check_in_appointment','reserve_check_in_appointment') order by 1`,
    );
  const authority37 = acl();
  install("20261126065152_reserve_workspace_check_in.sql");
  assert.equal(acl(), authority37);
  assert.equal(
    snapshot([...allTables, "reserve_internal.staff_link_decisions"]),
    before38,
  );
  for (const fn of [
    "public.reserve_check_in_appointment",
    "reserve_internal.check_in_appointment",
  ]) {
    assert.equal(
      sql(
        `select has_function_privilege('anon','${fn}(uuid,uuid,integer,uuid,boolean)','execute'),has_function_privilege('service_role','${fn}(uuid,uuid,integer,uuid,boolean)','execute'),has_function_privilege('authenticated','${fn}(uuid,uuid,integer,uuid,boolean)','execute')`,
      ),
      "f|f|t",
    );
  }
  console.log(
    "PASS populated v38 preserved operational data and existing function ACLs; exact check-in grant delta",
  );
  const data38 = snapshot([
    ...allTables,
    "reserve_internal.staff_link_decisions",
  ]);
  const catalog38 = authority();
  install("20261126075021_reserve_workspace_start_service.sql");
  assert.equal(
    snapshot([...allTables, "reserve_internal.staff_link_decisions"]),
    data38,
  );
  checkAuthority(catalog38, 39);
  console.log(
    "PASS populated v39: unchanged operational records and existing routines, exact two function owners and grants, unchanged policies and role memberships",
  );
  const catalog39 = authority();
  install("20261126083319_reserve_workspace_complete_service.sql");
  assert.equal(
    snapshot([...allTables, "reserve_internal.staff_link_decisions"]),
    data38,
  );
  checkAuthority(catalog39, 40);
  console.log(
    "PASS populated v40: all existing records, functions, grants, policies and memberships preserved; exact completion authority delta",
  );
  const catalog40 = authority();
  install("20261126091757_reserve_workspace_cancellation.sql");
  assert.equal(
    snapshot([...allTables, "reserve_internal.staff_link_decisions"]),
    data38,
  );
  checkAuthority(catalog40, 41);
  console.log(
    "PASS populated v41 cancellation: records, owners, grants, policies and memberships verified; two changed definitions and two new functions",
  );
  const target = active.args.target;
  const seed = fixtures[0],
    future = Date.now() + 864000000;
  seed.visits(future, 1, 3600000, 30);
  txn(
    `insert into reserve_internal.operator_booking_gates(tenant_id) values('${target}') on conflict do nothing`,
  );
  const historicalInput = {
    target,
    booking: sql(
      `select id from reserve_internal.appointments where staff_id='${seed.staff}' and start_ms=${future}`,
    ),
    expected: 1,
    request_key: randomUUID(),
  };
  const oldReceipt = await ok(
    await rpc(token, "transition_operator_appointment", {
      ...historicalInput,
      new_status: "NO_SHOW",
    }),
  );
  const setting = "reserve_internal.tenant_business_settings";
  const retained = [
    ...allTables.filter((t) => t !== setting),
    "reserve_internal.staff_link_decisions",
  ];
  const historicalData = snapshot(retained);
  const settings = () =>
    sql(
      "select jsonb_agg(to_jsonb(s)-'no_show_grace_minutes' order by tenant_id) from " +
        setting +
        " s",
    );
  const oldSettings = settings(),
    catalog41 = authority();
  install("20261126101047_reserve_workspace_no_show.sql");
  checkAuthority(catalog41, 42);
  assert.equal(settings(), oldSettings);
  assert.equal(
    sql("select bool_and(no_show_grace_minutes=15) from " + setting),
    "t",
  );
  for (const receipt_only of [true, false])
    assert.deepEqual(
      await ok(
        await rpc(token, "mark_no_show", { ...historicalInput, receipt_only }),
      ),
      { ...oldReceipt, target_status: "NO_SHOW" },
    );
  assert.deepEqual(
    await ok(
      await rpc(token, "transition_operator_appointment", {
        ...historicalInput,
        new_status: "NO_SHOW",
      }),
    ),
    oldReceipt,
  );
  assert.equal(snapshot(retained), historicalData);
  console.log(
    "PASS populated v42 exact data, function, grant, policy and membership delta; historical future-dated no-show recovers without new evidence",
  );
  const tables43=[...retained,setting];
  await withEngine(async f=>fixedCommitClock(async()=>{
    const first=await f.add(), second=await f.add(), stamp=at(1);
    const historical=await historicalMoves(f,first);
    const catalog42=authority(), data42=snapshot(tables43);
    install("20261127045452_reserve_workspace_rescheduling.sql");
    checkAuthority(catalog42,43);
    assert.equal(snapshot(tables43),data42);
    console.log("PASS populated v43 all rows, receipts, grants, owners, policies, memberships and exact reschedule function delta");
    const booking=committed(await f.create(f.proposal(stamp,first))).appointment_id;
    const rpcOk=async(name,args)=>ok(await rpc(f.token,name,{target:f.target,booking,...args}));
    const day=await rpcOk("appointment_move_day",{expected:1,on_date:"2026-11-01"});
    const original={expected:1,request_key:randomUUID(),practitioner:first,service:f.service,location:f.location,start_ms:at(1,10),review:day.review};
    const receipt=await rpcOk("move_scheduled_appointment",{...original,receipt_only:false});
    const before=authority(), data=snapshot(tables43);
    install("20261127101022_reserve_practitioner_reassignment.sql");
    checkAuthority(before,44);
    assert.equal(snapshot(tables43),data);
    const next=await rpcOk("named_move_day",{expected:2,on_date:day.date,destination:second});
    const reassignment={...original,expected:2,request_key:randomUUID(),practitioner:second,review:next.review};
    const reassigned=await rpcOk("move_scheduled_appointment",{...reassignment,receipt_only:false});
    for(const receipt_only of [true,false]) assert.deepEqual(await rpcOk("move_scheduled_appointment",{...original,receipt_only}),receipt);
    console.log("PASS populated v44 exact catalogue and data delta, genuine v43 receipt recovered after same-time reassignment");
    const catalog44=authority(), data44=snapshot(tables43);
    install("20261127110650_reserve_reschedule_receipt_only.sql");
    checkAuthority(catalog44,45);
    assert.equal(snapshot(tables43),data44);
    await verifyUpgrade(f,historical,[
      {args:{target:f.target,booking,...original},receipt},
      {args:{target:f.target,booking,...reassignment},receipt:reassigned}
    ]);
    const catalog45=authority(), data45=snapshot(tables43);
    const probe=async()=>{
      const args={expected:4,on_date:day.date,destination:second};
      const authorized=await rpcOk("named_move_day",args);
      assert.ok(authorized.starts.length);
      // The day is evaluated at the same fixed instant while the commit clock advances.
      const firstStart=authorized.starts[0];
      const clock=sql("select pg_get_functiondef('reserve_internal.operator_commit_time()'::regprocedure)");
      try{
        await fixedCommitClock(async()=>{
          assert.deepEqual(await rpcOk("named_move_day",args),authorized);
        },firstStart);
        await fixedCommitClock(async()=>{
          const response=await rpc(f.token,"named_move_day",{target:f.target,booking,...args});
          assert.equal(response.status,409);
          assert.equal((await response.json()).message,"booking_window");
        },firstStart+1);
      }finally{sql(clock)}
      for(const {args,receipt} of historical)
        assert.deepEqual(await ok(await rpc(f.token,"reschedule_operator_appointment",args)),receipt);
      for(const [args,saved] of [[original,receipt],[reassignment,reassigned]])
        assert.deepEqual(await rpcOk("move_scheduled_appointment",{...args,receipt_only:true}),saved);
      return authorized;
    };
    const accepted=await probe();
    install("20261128035927_reserve_named_preview_snapshot.sql");
    checkAuthority(catalog45,46);
    assert.deepEqual(await probe(),accepted);
    assert.equal(snapshot(tables43),data45);
    console.log("PASS populated v46 exact data and authority delta, complete preview and digest parity, live notice boundary and five historical receipts");
  }),client);
} finally {
  withdrawClient(client);
}
