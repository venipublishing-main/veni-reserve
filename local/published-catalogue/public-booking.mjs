import pg from "pg";
import { guestTransport } from "./guest-transport.mjs";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { dayConnection } from "./day-reader.mjs";

export function reviewedRequest(draft, dto, form) {
  const { q, date, start } = draft.selected;
  const service = dto.services.find((i) => i.id === q.service);
  const location = dto.locations.find((i) => i.id === q.location);
  return {
    ...(draft.admissionRevision === undefined
      ? {}
      : { admission: draft.admissionRevision }),
    ...(draft.guestKind ? { kind: draft.guestKind } : {}),
    version: q.version,
    service: q.service,
    location: q.location,
    staff: q.staff ?? null,
    date,
    start,
    people: draft.people,
    answers: draft.answers,
    requirements: {
      contact: form.contact,
      onBehalf: form.onBehalf,
      items: form.items.map((i) => [i.id, i.revision]),
    },
    terms: {
      minutes: service.minutes ?? null,
      price: service.price ?? null,
      zone: location.timezone,
    },
  };
}
export const fixedOffer = (p) =>
  p.people.mode === "self" &&
  p.terms.minutes > 0 &&
  p.terms.price?.display === "AMOUNT";
const unavailable = new Set([
  "required_source_unavailable",
  "subject_unavailable",
  "policy_unavailable",
  "source_unavailable",
  "authority_unavailable",
]);
export function resultCode(err) {
  if (unavailable.has(err.message)) return "authority_unavailable";
  if (err.code === "23P01" || err.code === "PT409") return "stale_time";
  if (
    err.code === "P5400" &&
    [
      "admission_changed",
      "self_only",
      "terms_changed",
      "invalid_input",
      "requirements_changed",
      "idempotency_conflict",
    ].includes(err.message)
  )
    return err.message;
  if (["40001", "40P01", "55P03", "53300"].includes(err.code)) return "busy";
  if (err.code?.startsWith("22")) return "invalid_input";
  return "transaction_failed";
}
export function bookingTransport(stack, deliver) {
  const path = join(stack, "commit-transport-key");
  if (!existsSync(path)) return null;
  const pool = new pg.Pool({
    ...dayConnection(stack),
    user: "reserve_sample_commit_transport",
    password: readFileSync(path, "utf8").trim(),
    max: 4,
    connectionTimeoutMillis: 800,
    idleTimeoutMillis: 1000,
  });
  pool.on("error", () => {});
  const base = {
    close: () => pool.end(),
    async admission(q) {
      const { rows } = await pool.query(
        "select reserve_sample.proposal_admission($1,$2,$3,$4,$5,$6) as policy",
        [
          q.slug,
          q.version,
          q.service,
          q.location,
          q.staff ?? null,
          q.automatic,
        ],
      );
      return rows[0].policy;
    },
    async prepare(slug, p) {
      const actor = randomUUID(),
        key = randomUUID(),
        secret = randomBytes(32).toString("hex");
      const args = [slug, actor, key, secret, p];
      const { rows } = await pool.query(
        "select reserve_sample.prepare_booking($1,$2,$3,$4,$5) as ticket",
        args,
      );
      return { actor, key, secret, ticket: rows[0].ticket, request: p };
    },
    async recover(slug, key, secret) {
      const { rows } = await pool.query(
        "select reserve_sample.recover_booking($1,$2,$3) as result",
        [slug, key, secret],
      );
      return rows[0].result;
    },
    async commit(slug, prepared) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        let db,
          committing = false,
          broken = false;
        try {
          db = await pool.connect();
          await db.query("begin isolation level serializable");
          const { actor, key, secret, request, ticket } = prepared;
          const { rows } = await db.query(
            "select reserve_sample.commit_booking($1,$2,$3,$4,$5,$6) as result",
            [slug, actor, key, secret, request, ticket],
          );
          committing = true;
          await db.query("commit");
          return { ok: true, confirmation: rows[0].result, attempt };
        } catch (err) {
          if (db)
            try {
              await db.query("rollback");
            } catch {
              broken = true;
            }
          if (["40001", "40P01", "23505"].includes(err.code) && attempt < 3) {
            await delay(15 * attempt);
            continue;
          }
          const uncertain =
            committing &&
            !["40001", "40P01", "P5400"].includes(err.code) &&
            !err.code?.startsWith("23");
          return {
            ok: false,
            reason: uncertain ? "unknown" : resultCode(err),
            attempt,
          };
        } finally {
          db?.release(broken);
        }
      }
    },
  };
  return existsSync(join(stack, "guest-delivery-key"))
    ? guestTransport(stack, pool, base, deliver)
    : base;
}
