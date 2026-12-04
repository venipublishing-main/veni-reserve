import pg from "pg";
import { guestCookieIssuer } from "./guest-cookie.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dayConnection } from "./day-reader.mjs";
import { setTimeout as delay } from "node:timers/promises";

// Restricted to the disposable database. Delivery is an injected server-side
// callback; the public listener has no recipient-directory or mailbox endpoint.
export function guestTransport(stack, pool, base, deliver) {
  const delivery = new pg.Pool({
    ...dayConnection(stack),
    user: "reserve_sample_guest_delivery",
    password: readFileSync(join(stack, "guest-delivery-key"), "utf8").trim(),
    max: 2,
    // Two delivery sessions are shared by every worker. Release each after its command.
    maxUses: 1,
    connectionTimeoutMillis: 800,
  });
  delivery.on("error", () => {});
  let retries = 0;
  async function dispatch(site, identity, action, args) {
    const deadline = Date.now() + 5000;
    const params = [site, identity, action, JSON.stringify(args)];
    const permit = (
      await pool.query(
        "select reserve_sample.guest_permit($1,$2,$3,$4) token",
        params,
      )
    ).rows[0].token;
    if (!permit) throw Error("practice_contact");
    for (let attempt = 1; attempt <= 3; attempt++) {
      const db = await pool.connect();
      let broken = false;
      try {
        await db.query(
          ["commit", "retry"].includes(action)
            ? "begin isolation level serializable"
            : "begin",
        );
        const remaining = deadline - Date.now();
        if (remaining <= 0)
          throw Object.assign(Error("operation_timeout"), {
            code: "57014",
            attempt,
          });
        await db.query("select set_config('statement_timeout',$1,true)", [
          remaining + "ms",
        ]);
        const { rows } = await db.query(
          "select reserve_sample.guest_dispatch($1,$2,$3,$4,$5) result",
          [...params, permit],
        );
        await db.query("commit");
        if (rows[0].result.denied)
          throw Object.assign(Error(rows[0].result.denied), { attempt });
        return { value: rows[0].result.value, attempt };
      } catch (e) {
        try {
          await db.query("rollback");
        } catch {
          broken = true;
        }
        if (!["40001", "40P01", "23505"].includes(e.code) || attempt === 3)
          throw Object.assign(e, { attempt });
        retries++;
      } finally {
        db.release(broken);
      }
      await delay(15 * attempt);
    }
  }
  const recoveryIdentity = (secret) =>
    createHash("sha256")
      .update("guest-recovery:" + secret)
      .digest("hex");
  return {
    ...base,
    protected: true,
    get retryCount() {
      return retries;
    },
    guestCookie: guestCookieIssuer(
      readFileSync(join(stack, "commit-transport-key")),
    ),
    async traffic(site, identity = null) {
      return (
        await pool.query("select reserve_sample.guest_traffic($1,$2) ok", [
          site,
          identity,
        ])
      ).rows[0].ok;
    },
    async issue(q, identity, email, kind) {
      if (!deliver) throw Error("delivery_unavailable");
      const { rows } = await delivery.query(
        "select reserve_sample.guest_send($1,$2,$3,$4,$5,$6) challenge",
        [q.slug, q.version, q.service, identity, email, kind],
      );
      const issued = rows[0].challenge;
      if (!issued) return randomUUID(); // same user-visible destination and response for throttled contacts
      try {
        await deliver({ destination: email, code: issued.code, purpose: kind });
      } catch {
        throw Error("delivery_unavailable");
      }
      return issued.challenge;
    },
    async verify(q, identity, email, kind, challenge, code) {
      const r = await dispatch(q.slug, identity, "verify", {
        version: q.version,
        email,
        kind,
        challenge,
        code,
      });
      return r.value ? { challenge, secret: r.value } : null;
    },
    async prepare(site, request, identity, proof, until) {
      const actor = randomUUID(),
        key = randomUUID(),
        secret = randomBytes(32).toString("hex");
      const { value: ticket } = await dispatch(site, identity, "prepare", {
        actor,
        key,
        secret,
        request,
        proof,
        until,
      });
      return { actor, key, secret, request, ticket, identity, proof };
    },
    async commit(site, prepared) {
      const { identity, ...args } = prepared;
      try {
        const r = await dispatch(site, identity, "commit", args);
        return { ok: true, confirmation: r.value, attempt: r.attempt };
      } catch (e) {
        const reason = [
          "practice_contact",
          "verification_required",
          "stale_time",
          "requirements_changed",
          "terms_changed",
          "admission_changed",
          "authority_unavailable",
          "idempotency_conflict",
          "invalid_input",
        ].includes(e.message)
          ? e.message
          : "unknown";
        return { ok: false, reason, attempt: e.attempt ?? 1 };
      }
    },
    async recover(site, key, secret) {
      return (
        await dispatch(site, recoveryIdentity(secret), "recover", {
          key,
          secret,
        })
      ).value;
    },
    async resume(site, key, secret) {
      return (
        await dispatch(site, recoveryIdentity(secret), "resume", {
          key,
          secret,
        })
      ).value;
    },
    async retry(site, key, secret) {
      return (
        await dispatch(site, recoveryIdentity(secret), "retry", { key, secret })
      ).value;
    },
    async retire(site, key, secret) {
      return (
        await dispatch(site, recoveryIdentity(secret), "retire", {
          key,
          secret,
        })
      ).value;
    },
    async withdraw(site, key, secret, expected) {
      return (
        await dispatch(site, recoveryIdentity(secret), "withdraw", {
          key,
          secret,
          expected,
        })
      ).value;
    },
    async cleanup() {
      await delivery.query("select reserve_sample.guest_maintenance()");
    },
    async close() {
      await Promise.all([base.close(), delivery.end()]);
    },
  };
}
