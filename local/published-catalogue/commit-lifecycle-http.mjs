import assert from "node:assert/strict";
import console from "node:console";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { clearTimeout, setImmediate, setTimeout } from "node:timers";
import { URLSearchParams } from "node:url";
import { repeatToken } from "./commit-page.mjs";
import { bookingTransport } from "./public-booking.mjs";
import { publicClient } from "./commit-http.mjs";
import { keyFile } from "./fixture.mjs";
import { futureMonday } from "./proposal-acceptance.mjs";
import { listen } from "./server.mjs";
import { sql } from "../practitioner-schedules/fixture.mjs";

const deltas = {
  customers: 1,
  customer_profiles: 1,
  public_booking_principals: 1,
  appointments: 1,
  booking_participants: 1,
  booking_people_context: 1,
  booking_answers: 1,
  booking_consent_evidence: 3,
  appointment_history: 1,
  public_booking_receipts: 1,
  appointment_outbox: 1,
};

function counts(tenant) {
  return sql(
    "select " +
      Object.keys(deltas)
        .map(
          (table) =>
            `(select count(*) from reserve_internal.${table} where tenant_id='${tenant}')`,
        )
        .join(","),
  )
    .split("|")
    .map(Number);
}

// Pause exactly one transport call. The original methods still use the disposable database.
function barrier() {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const timeout = setTimeout(
    () => entered.reject(Error("Transport did not reach the test barrier")),
    5000,
  );
  return {
    entered: entered.promise,
    release() {
      clearTimeout(timeout);
      release.resolve();
    },
    async pause() {
      entered.resolve();
      await release.promise;
    },
  };
}

export async function submissionLifecycle(f, ids) {
  const stack = dirname(keyFile),
    key = readFileSync(keyFile, "utf8");
  const date = new Date(Date.parse(futureMonday() + "T12:00Z") + 42 * 86400000)
    .toISOString()
    .slice(0, 10);
  const args = new URLSearchParams({
    version: f.version,
    service: f.wheel,
    location: f.river,
    staff: f.mara,
    date,
  });
  async function scenario(name, run) {
    let clock = Date.now();
    const control = { commits: 0 };
    const server = await listen(
      key,
      0,
      stack,
      undefined,
      () => clock,
      undefined,
      () => {
        const db = bookingTransport(stack);
        return {
          ...db,
          async recover(...args) {
            if (control.offline) throw Error("receipt lookup unavailable");
            const result = await db.recover(...args);
            const gate = control.recoverGate;
            control.recoverGate = null;
            await gate?.pause();
            return result;
          },
          async commit(...args) {
            control.commits++;
            await control.commitGate?.pause();
            const result = await db.commit(...args);
            if (control.unknown) {
              assert(result.ok);
              return { ok: false, reason: "unknown" };
            }
            return result;
          },
        };
      },
    );
    try {
      const { review, starts } = publicClient(
        "http://127.0.0.1:" + server.address().port,
        args,
        ids,
      );
      const choices = await starts();
      assert(choices.length >= 2);
      const session = await review(choices[0]);
      const before = counts(f.target);
      const records = (n) =>
        assert.deepEqual(
          counts(f.target),
          before.map((v, i) => v + n * Object.values(deltas)[i]),
        );
      await run({
        session,
        control,
        records,
        alternative: choices[1],
        server,
        expire: () => {
          clock += 600_001;
        },
      });
      console.log("PASS HTTP submission lifecycle", name);
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  }
  const path = "/proposal/alder-clay";
  const repeat = (session) =>
    session.req(path, {
      action: "again",
      nonce: repeatToken(
        session.jar.get("reserve_recovery").split(".")[1],
        "alder-clay",
        "form",
      ),
    });
  for (const action of ["abandon", "editDetails", "replace"]) {
    await scenario(
      action + " wins before Book",
      async ({ session, control, records, alternative }) => {
        const original = [...session.jar.values()].join("; ");
        const response =
          action === "replace"
            ? await session.replace(alternative)
            : await session.change(action);
        assert.equal(response.status, 303);
        assert.equal(session.jar.has("reserve_recovery"), action !== "abandon");
        const late = await session.book({ cookie: original });
        assert([202, 403].includes(late.status));
        assert.equal(control.commits, 0);
        records(0);
      },
    );
  }

  await scenario(
    "Book owns recovery; duplicate joins; discard, edit and replacement wait",
    async ({ session, control, records, alternative, server }) => {
      const gate = (control.recoverGate = barrier());
      const first = session.book();
      let second;
      try {
        await gate.entered;
        const cookie = session.jar.get("reserve_recovery");
        for (const change of [
          () => repeat(session),
          () => session.change("abandon"),
          () => session.change("editDetails"),
          () => session.replace(alternative),
          () => session.req(path, null, { cookie }),
        ]) {
          const response = await change();
          assert.equal(response.status, 409);
          assert.deepEqual(response.headers.getSetCookie(), []);
          assert.equal(session.jar.get("reserve_recovery"), cookie);
        }
        assert.equal(control.commits, 0);
        records(0);
        const bodyRead = new Promise((done) =>
          server.once("request", (req) =>
            req.once("end", () => setImmediate(done)),
          ),
        );
        second = session.book();
        await bodyRead;
      } finally {
        gate.release();
      }
      for (const response of await Promise.all([first, second])) {
        assert.equal(response.status, 303);
        assert.equal(response.headers.get("location"), path);
      }
      assert.equal(control.commits, 1);
      records(1);
      assert.equal((await session.req()).status, 200);
      assert.match(session.html(), /Appointment booked/);
    },
  );

  await scenario(
    "definitive outbox rollback and same-ticket HTTP retry",
    async ({ session, records }) => {
      sql(
        "create trigger fail_http_outbox before insert on reserve_internal.appointment_outbox for each row execute function reserve_sample.fail_commit_stage()",
      );
      try {
        await session.book();
        await session.req();
        assert.match(session.html(), /transaction failed/i);
        assert(!session.html().includes("Appointment booked"));
        records(0);
      } finally {
        sql(
          "drop trigger fail_http_outbox on reserve_internal.appointment_outbox",
        );
      }
      await session.book();
      await session.req();
      assert.match(session.html(), /original booking confirmation/);
      records(1);
    },
  );
  for (const phase of ["recoverGate", "commitGate"]) {
    await scenario(
      "draft expires during " + phase,
      async ({ session, control, records, expire, alternative }) => {
        const gate = (control[phase] = barrier());
        const first = session.book();
        try {
          await gate.entered;
          expire();
          const replacement = await session.replace(alternative);
          assert.equal(replacement.status, 409);
          assert.deepEqual(replacement.headers.getSetCookie(), []);
          records(0);
        } finally {
          gate.release();
        }
        const started = phase === "commitGate";
        assert.equal((await first).status, started ? 303 : 410);
        assert.equal(control.commits, Number(started));
        records(Number(started));
        session.jar.delete("reserve_proposal");
        assert.equal((await session.req()).status, started ? 200 : 202);
        if (started) assert.match(session.html(), /Appointment booked/);
        else {
          assert.match(session.html(), /Proposal expired/);
          const restarted = await repeat(session);
          assert.equal(
            restarted.headers.get("location"),
            "/catalogue/alder-clay",
          );
          records(0);
        }
      },
    );
  }
  await scenario(
    "uncertain result preserves receipt authority until reconciliation",
    async ({ session, control, records, alternative }) => {
      control.unknown = true;
      const cookie = session.jar.get("reserve_recovery");
      assert.equal((await session.book()).status, 503);
      records(1);
      control.offline = true;
      for (const attempt of [
        () => session.change("abandon"),
        () => repeat(session),
        () => session.change("editQuestions"),
        () => session.replace(alternative),
      ]) {
        const response = await attempt();
        assert.equal(response.status, 503);
        assert.deepEqual(response.headers.getSetCookie(), []);
      }
      control.offline = false;
      // A browser can lose just its short-lived draft cookie before retrying.
      assert.equal((await session.req(path, null, { cookie })).status, 200);
      assert.match(session.html(), /Appointment booked/);
      const discard = await session.change("abandon");
      assert.equal(discard.headers.get("location"), path);
      assert.equal(session.jar.get("reserve_recovery"), cookie);
      await session.req();
      assert.match(session.html(), /Appointment booked/);
      records(1);
      assert.equal(control.commits, 1);
    },
  );
}
