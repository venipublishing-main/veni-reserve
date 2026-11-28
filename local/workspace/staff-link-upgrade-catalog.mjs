import assert from "node:assert/strict";
import { sql } from "../practitioner-schedules/fixture.mjs";

// Use physical ACLs so a pre-existing table grant does not appear as a new
// column grant whenever a migration adds a column.
const schemas = "n.nspname !~ '^pg_' and n.nspname <> 'information_schema'";
const routine =
  "n.nspname||'.'||p.proname||'('||oidvectortypes(p.proargtypes)||')'";
const grantee =
  "case when a.grantee=0 then 'PUBLIC' else a.grantee::regrole::text end";
function rows(query) {
  return sql(query).split(/\r?\n/).filter(Boolean);
}
export function authority() {
  return {
    functions: rows(
      `select ${routine},p.proowner::regrole,md5(pg_get_functiondef(p.oid)) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where ${schemas} and p.prokind='f'`,
    ),
    execute: rows(
      `select ${routine},${grantee},a.privilege_type,a.is_grantable from pg_proc p join pg_namespace n on n.oid=p.pronamespace cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where ${schemas} and a.grantee<>p.proowner`,
    ),
    grants: rows(
      `select n.nspname||'.'||c.relname,${grantee},a.privilege_type,a.is_grantable from pg_class c join pg_namespace n on n.oid=c.relnamespace cross join lateral aclexplode(c.relacl) a where ${schemas} and a.grantee<>c.relowner`,
    ),
    columns: rows(
      `select n.nspname||'.'||c.relname||'.'||x.attname,${grantee},a.privilege_type,a.is_grantable from pg_attribute x join pg_class c on c.oid=x.attrelid join pg_namespace n on n.oid=c.relnamespace cross join lateral aclexplode(x.attacl) a where ${schemas}`,
    ),
    schemas: rows(
      `select n.nspname,${grantee},a.privilege_type,a.is_grantable from pg_namespace n cross join lateral aclexplode(n.nspacl) a where ${schemas}`,
    ),
    policies: rows(
      `select polrelid::regclass,polname,polcmd,polpermissive,array_to_string(array(select r::regrole from unnest(polroles) r order by r),','),md5(coalesce(pg_get_expr(polqual,polrelid),'')||'/'||coalesce(pg_get_expr(polwithcheck,polrelid),'')) from pg_policy`,
    ),
    memberships: rows(
      "select roleid::regrole,member::regrole,grantor::regrole,admin_option,inherit_option,set_option from pg_auth_members",
    ),
  };
}
const priv = "reserve_internal.",
  pub = "public.reserve_",
  links = priv + "staff_user_links",
  fence = priv + "staff_link_fences",
  manager = "reserve_staff_link_manager",
  lifecycle = "reserve_link_lifecycle",
  reader = "reserve_agenda_reader";
const signature = (name, args) => name + "(" + args.join(", ") + ")";
const uuids = Array(4).fill("uuid");
const record = signature(priv + "staff_link_record", [...uuids, "boolean"]),
  read = signature(pub + "read_staff_link", uuids),
  create = signature(pub + "establish_staff_link", uuids);
const calArgs = [
    "uuid",
    "date",
    "integer",
    "uuid",
    "uuid",
    "bigint",
    "uuid",
    "text",
  ],
  calendar = [
    signature(priv + "calendar_page", calArgs),
    signature(pub + "calendar_page", calArgs),
  ];
const execute = (names) => names.map((n) => n + "|authenticated|EXECUTE|f");
const columns = (table, names, role, op) =>
  names.map((n) => [table + "." + n, role, op, "f"].join("|"));
const expected32 = {
  functions: [
    priv + "staff_link_transition()|" + lifecycle,
    priv + "staff_link_admin(uuid)|" + manager,
    record + "|" + manager,
    read + "|postgres",
    create + "|postgres",
  ],
  execute: execute([record, read, create]),
  grants: [
    fence + "|" + lifecycle + "|SELECT|f",
    fence + "|" + lifecycle + "|INSERT|f",
  ],
  columns: [
    ...columns(fence, ["generation"], lifecycle, "UPDATE"),
    ...columns(
      "reserve.memberships",
      ["tenant_id", "user_id", "status"],
      lifecycle,
      "SELECT",
    ),
    ...columns(
      priv + "staff_members",
      ["tenant_id", "id", "status"],
      lifecycle,
      "SELECT",
    ),
    ...columns(
      links,
      ["tenant_id", "staff_id", "user_id", "revoked_at"],
      lifecycle,
      "SELECT",
    ),
    ...columns(links, ["revoked_at", "withdrawal_source"], lifecycle, "UPDATE"),
    ...columns(links, ["creation_key"], manager, "INSERT"),
  ],
  schemas: ["reserve", "reserve_internal"].map(
    (s) => s + "|" + lifecycle + "|USAGE|f",
  ),
  policies: [
    [fence, "link_fence", "*"],
    ["reserve.memberships", "link_live_member", "r"],
    [priv + "staff_members", "link_live_staff", "r"],
    [links, "link_retirement_read", "r"],
    [links, "link_retirement_write", "w"],
  ].map((a) => a.join("|") + "|t|" + lifecycle),
  memberships: [lifecycle + "|postgres|supabase_admin|t|f|f"],
};
const expected33 = {
  functions: [calendar[0] + "|" + reader, calendar[1] + "|postgres"],
  execute: execute(calendar),
  columns: columns(links, ["id"], reader, "SELECT"),
};
function statusAuthority(
  name,
  args = ["uuid", "uuid", "integer", "uuid", "boolean"],
) {
  const routines = [signature(priv + name, args), signature(pub + name, args)];
  return {
    functions: [
      routines[0] + "|reserve_lifecycle_executor",
      routines[1] + "|postgres",
    ],
    execute: execute(routines),
  };
}
function moveAuthority() {
  const day = statusAuthority("appointment_move_day", [
    "uuid",
    "uuid",
    "integer",
    "date",
  ]);
  const move = statusAuthority("move_scheduled_appointment", [
    "uuid",
    "uuid",
    "integer",
    "uuid",
    "uuid",
    "uuid",
    "uuid",
    "bigint",
    "text",
    "boolean",
  ]);
  const helpers = [
    "check_move_terms(reserve_internal.appointments)",
    "move_display(jsonb)",
    "move_digest(uuid, uuid, integer, date, text, jsonb, bigint)",
    "require_move_authority(uuid)",
  ].map((fn) => priv + fn);
  return {
    columns: [
      ...columns(
        priv + "services",
        ["duration_minutes", "buffer_before_minutes", "buffer_after_minutes"],
        "reserve_lifecycle_executor",
        "SELECT",
      ),
      ...columns(
        priv + "eligibility_links",
        [
          "duration_override_minutes",
          "buffer_before_override_minutes",
          "buffer_after_override_minutes",
        ],
        "reserve_lifecycle_executor",
        "SELECT",
      ),
    ],
    functions: [
      ...day.functions,
      ...move.functions,
      ...helpers.map((fn) => fn + "|postgres"),
    ],
    execute: [
      ...day.execute,
      ...move.execute,
      ...helpers.map((fn) => fn + "|reserve_lifecycle_executor|EXECUTE|f"),
    ],
  };
}
function reassignmentAuthority() {
  const roster = statusAuthority("move_practitioners", [
    "uuid",
    "uuid",
    "integer",
  ]);
  const day = statusAuthority("named_move_day", [
    "uuid",
    "uuid",
    "integer",
    "date",
    "uuid",
  ]);
  return {
    functions: [...roster.functions, ...day.functions],
    execute: [...roster.execute, ...day.execute],
    columns: Object.entries({
      staff_members: ["status", "online_bookable", "public_visible"],
      services: ["status", "online_bookable"],
      locations: ["status"],
      eligibility_links: ["location_id", "online_bookable_override"],
    }).flatMap(([table, fields]) =>
      columns(priv + table, fields, "reserve_lifecycle_executor", "SELECT"),
    ),
  };
}
function noShowAuthority() {
  const wrapper = statusAuthority("mark_no_show");
  const defs = [
    ["read_no_show_grace", ["uuid"]],
    ["save_no_show_grace", ["uuid", "integer", "integer"]],
  ];
  const due = priv + "no_show_due(bigint, integer)";
  const lifecycle = "reserve_lifecycle_executor";
  return {
    functions: [
      ...wrapper.functions,
      due + "|postgres",
      ...defs.flatMap(([name, args]) => [
        signature(priv + name, args) + "|reserve_settings_executor",
        signature(pub + name, args) + "|postgres",
      ]),
    ],
    execute: [
      ...wrapper.execute,
      ...execute(
        defs.flatMap(([name, args]) => [
          signature(priv + name, args),
          signature(pub + name, args),
        ]),
      ),
      due + "|" + reader + "|EXECUTE|f",
      due + "|" + lifecycle + "|EXECUTE|f",
      priv + "booking_evaluation_time()|" + reader + "|EXECUTE|f",
    ],
    columns: [
      ...[reader, lifecycle].flatMap((role) =>
        columns(
          priv + "tenant_business_settings",
          ["no_show_grace_minutes"],
          role,
          "SELECT",
        ),
      ),
      ...columns(
        priv + "tenant_business_settings",
        ["no_show_grace_minutes"],
        "reserve_settings_executor",
        "UPDATE",
      ),
    ],
  };
}
function previewAuthority() {
  const snapshot = signature(priv + "booking_assignment_snapshot", [
    ...uuids,
    "bigint",
    "jsonb",
    "text",
    "integer",
  ]);
  const window = signature(priv + "require_live_booking_window", [
    "bigint",
    "text",
    "integer",
    "integer",
  ]);
  const projection = signature(priv + "named_preview_projection", [
    "uuid",
    "uuid",
    "integer",
    "date",
    "uuid",
  ]);
  return {
    functions: [snapshot, window, projection].map((name) => name + "|postgres"),
    execute: [
      ...[snapshot, window].flatMap((name) =>
        ["reserve_lifecycle_executor", "reserve_booking_executor"].map(
          (role) => name + "|" + role + "|EXECUTE|f",
        ),
      ),
      projection + "|reserve_lifecycle_executor|EXECUTE|f",
    ],
  };
}
export function checkAuthority(before, stage) {
  const after = authority(),
    expected = {
      46: previewAuthority(),
      45: {},
      44: reassignmentAuthority(),
      43: moveAuthority(),
      42: noShowAuthority(),
      32: expected32,
      33: expected33,
      39: statusAuthority("start_service_appointment"),
      40: statusAuthority("complete_service_appointment"),
      41: statusAuthority("cancel_scheduled_appointment", [
        "uuid",
        "uuid",
        "integer",
        "uuid",
        "text",
        "boolean",
      ]),
    }[stage];
  if (stage === 46) {
    for (const row of expected.functions) {
      const name = row.split("|")[0];
      assert.equal(
        sql(`select not p.prosecdef, p.proconfig = array['search_path=""'],
        has_function_privilege('anon',p.oid,'execute'),has_function_privilege('authenticated',p.oid,'execute'),
        has_function_privilege('service_role',p.oid,'execute') from pg_proc p where p.oid='${name}'::regprocedure`),
        "t|t|f|f|f",
      );
    }
  }
  if ([41, 42, 43, 44, 45, 46].includes(stage)) {
    // Pin changed bodies per version and require the existing owners to match.
    before = { ...before, functions: [...before.functions] };
    for (const name of stage === 46
      ? ["resolve_booking_assignment", "named_move_day"]
      : stage === 45
        ? ["reschedule_operator_appointment"]
        : stage === 44
          ? ["appointment_move_day", "move_scheduled_appointment"]
          : stage === 43
            ? ["reschedule_operator_appointment", "workspace_context"]
            : stage === 41
              ? ["cancel_operator_appointment", "workspace_context"]
              : [
                  "appointment_detail",
                  "today_agenda",
                  "transition_operator_appointment",
                ]) {
      const prefix = priv + name + "(";
      const old = before.functions.filter((row) => row.startsWith(prefix));
      const fresh = after.functions.filter((row) => row.startsWith(prefix));
      assert.equal(old.length, 1);
      assert.equal(fresh.length, 1);
      assert.equal(
        old[0].slice(0, old[0].lastIndexOf("|")),
        fresh[0].slice(0, fresh[0].lastIndexOf("|")),
      );
      assert.notEqual(old[0], fresh[0]);
      before.functions[before.functions.indexOf(old[0])] = fresh[0];
    }
  }
  for (const key of Object.keys(before)) {
    const prior = new Set(before[key]),
      next = new Set(after[key]);
    assert.deepEqual(
      [...prior].filter((row) => !next.has(row)),
      [],
      key + " changed existing authority",
    );
    const added = [...next]
      .filter((row) => !prior.has(row))
      .map((row) =>
        ["functions", "policies"].includes(key)
          ? row.slice(0, row.lastIndexOf("|"))
          : row,
      );
    // Pin the observed v33 discrepancy. Only the explicit v34 repair below
    // can satisfy the intended final ACL. An unexpected extra grant fails.
    if (
      stage === 33 &&
      key === "execute" &&
      added.includes(calendar[0] + "|PUBLIC|EXECUTE|f")
    ) {
      assert.deepEqual(
        added.sort(),
        [
          calendar[0] + "|PUBLIC|EXECUTE|f",
          calendar[1] + "|authenticated|EXECUTE|f",
        ].sort(),
      );
      continue;
    }
    assert.deepEqual(
      added.sort(),
      [...(expected[key] ?? [])].sort(),
      "version " + stage + " " + key + " additions",
    );
  }
}

export function checkFinalAuthority(before) {
  const after = authority();
  const legacy = signature(priv + "set_staff_user_link", [
    "uuid",
    "uuid",
    "uuid",
    "boolean",
    "uuid",
  ]);
  const affected = [
    legacy,
    signature(priv + "today_agenda", [
      "uuid",
      "date",
      "uuid",
      "text",
      "bigint",
      "uuid",
    ]),
    calendar[0],
  ];
  const expected = { ...before };
  const keepOthers = (row) => !affected.includes(row.split("|")[0]);
  expected.execute = [
    ...before.execute.filter(keepOthers),
    ...execute(affected),
  ];
  const oneReplacement = (key, prefix) => {
    const old = before[key].filter((r) => r.startsWith(prefix)),
      now = after[key].filter((r) => r.startsWith(prefix));
    assert.equal(old.length, 1);
    assert.equal(now.length, 1);
    assert.notEqual(now[0], old[0]);
    expected[key] = [...before[key].filter((r) => r !== old[0]), now[0]];
  };
  oneReplacement("functions", legacy + "|" + manager + "|");
  oneReplacement("policies", links + "|manage_links_add|a|t|" + manager + "|");
  for (const key of Object.keys(after))
    assert.deepEqual(after[key].sort(), expected[key].sort(), "v34 " + key);
  for (const routine of affected) {
    assert.equal(
      sql(
        `select has_function_privilege('anon','${routine}','execute'),has_function_privilege('service_role','${routine}','execute'),has_function_privilege('authenticated','${routine}','execute')`,
      ),
      "f|f|t",
    );
  }
}
