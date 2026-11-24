import {
  confirmPage,
  recoveryPage,
  recoveryCookie,
  recoveryCredential,
  submissionNonce,
} from "./commit-page.mjs";
import { reviewedRequest, fixedOffer } from "./public-booking.mjs";
import { randomBytes, createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { setInterval, clearInterval } from "node:timers";
import { URLSearchParams } from "node:url";
import { catalogue } from "./contract.mjs";
import { dayRequest, selectionParams } from "./day-reader.mjs";
import {
  allowFields,
  answers,
  details,
  InvalidForm,
  one,
  retainAnswers,
  validForm,
} from "./form-contract.mjs";
import { proposalPage } from "./proposal-page.mjs";
import { unavailable } from "./page.mjs";
const random = () => randomBytes(32).toString("hex");
const lifetime = 600_000,
  limit = 16_384;
const cookie = (value, age) =>
  `reserve_proposal=${value}; Path=/proposal/; HttpOnly; SameSite=Strict; Max-Age=${age}`;
function availability({ q, date }) {
  const params = selectionParams(q);
  params.set("date", date);
  return "/catalogue/" + q.slug + "?" + params;
}
async function body(req) {
  const length = Number(req.headers["content-length"]);
  if (
    !Number.isInteger(length) ||
    length < 1 ||
    length > limit ||
    req.headers["content-type"] !== "application/x-www-form-urlencoded"
  )
    return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  if (size !== length) return null;
  const raw = Buffer.concat(chunks).toString("utf8");
  if (raw.includes("\ufffd") || /%(?![0-9a-f]{2})/i.test(raw)) return null;
  const params = new URLSearchParams(raw);
  if (
    params.size > 296 ||
    [...params].some(([k, v]) => v.includes("\ufffd") || k.length > 64)
  )
    return null;
  return params;
}
function savePeople(draft, params, form) {
  const people = details(params, form);
  if (JSON.stringify(people) !== JSON.stringify(draft.people))
    draft.answers = {};
  draft.people = people;
}
export function proposals(
  key,
  reader,
  enter,
  now = Date.now,
  writer,
  afterCommit,
) {
  const sessions = new Map();
  const sweep = () => {
    for (const [id, draft] of sessions)
      if (draft.until <= now()) sessions.delete(id);
  };
  const timer = setInterval(sweep, 1000);
  timer.unref();
  return {
    close() {
      clearInterval(timer);
      sessions.clear();
    },
    async handle(req, res) {
      const fail = (status) => {
        res.statusCode = status;
        res.end(unavailable());
      };
      const redirect = (path) => {
        res.writeHead(303, { Location: path });
        res.end();
      };
      const send = (status, html) => {
        res.statusCode = status;
        res.end(html);
      };
      const [path, query] = req.url.split("?");
      if (
        !/^\/proposal\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(path) ||
        (req.headers["sec-fetch-site"] &&
          !["same-origin", "none"].includes(req.headers["sec-fetch-site"])) ||
        !["GET", "POST"].includes(req.method) ||
        req.headers["transfer-encoding"]
      )
        return fail(400);
      const slug = path.slice(10),
        post = req.method === "POST";
      // no-referrer native form navigations send an opaque Origin in Edge.
      // Require browser-controlled same-origin Fetch Metadata for that case and the same nonce below.
      const sameOrigin =
        req.headers.origin === "http://" + req.headers.host ||
        (req.headers.origin === "null" &&
          req.headers["sec-fetch-site"] === "same-origin" &&
          req.headers["sec-fetch-mode"] === "navigate" &&
          req.headers["sec-fetch-dest"] === "document");
      if (post && (query !== undefined || !sameOrigin)) return fail(403);
      if (!post && Number(req.headers["content-length"] ?? 0) !== 0)
        return fail(400);
      const leave = enter(req.socket.remoteAddress, slug);
      if (!leave) return fail(429);
      sweep();
      const id = (req.headers.cookie ?? "")
        .split(/;\s*/)
        .find((c) => /^reserve_proposal=[a-f0-9]{64}$/.test(c))
        ?.split("=")[1];
      let draft = sessions.get(id),
        locked = false;
      const discard = () => {
        if (draft) sessions.delete(draft.id);
        res.appendHeader("Set-Cookie", cookie("", 0));
      };
      try {
        if (draft && draft.selected.q.slug !== slug) {
          if (post || !query) return fail(403);
          draft = undefined;
        }
        const credential = recoveryCredential(req.headers.cookie);
        const params = post ? await body(req) : null;
        if (post && !params) return fail(400);
        const action = post ? one(params, "action") : null;
        const book = post && action === "book";
        if (book) {
          allowFields(params, []);
          if (
            !credential ||
            one(params, "nonce") !== submissionNonce(credential.secret) ||
            !writer
          )
            return fail(403);
        }
        if (writer && credential && (!post || book)) {
          let receipt;
          if (draft?.committing && !book) await draft.committing;
          try {
            receipt = await writer.recover(
              slug,
              credential.key,
              credential.secret,
            );
          } catch {
            return send(503, recoveryPage(slug));
          }
          if (receipt) {
            if (draft) sessions.delete(draft.id);
            return post ? redirect(path) : send(200, confirmPage(receipt));
          }
          if (!draft && !query) return send(202, recoveryPage(slug));
        }
        if (book) {
          if (
            draft?.step !== "review" ||
            draft.until <= now() ||
            draft.prepared?.key !== credential.key ||
            draft.prepared.secret !== credential.secret
          )
            return fail(403);
          if (draft.busy && !draft.committing) return fail(409);
          draft.busy = true;
          locked = true;
          const pending = (draft.committing ??= writer.commit(
            slug,
            draft.prepared,
          ));
          const outcome = await pending;
          if (outcome.ok) {
            sessions.delete(draft.id);
            if (afterCommit?.()) {
              res.destroy();
              return;
            }
            return redirect(path);
          }
          draft.committing = null;
          if (outcome.reason === "unknown")
            return send(503, recoveryPage(slug));
          if (outcome.reason === "stale_time") {
            draft.selected = { ...draft.selected, start: null };
            draft.prepared = null;
            draft.step = "details";
            return redirect(availability(draft.selected) + "#time-unavailable");
          }
          if (outcome.reason === "authority_unavailable") {
            discard();
            return fail(404);
          }
          if (outcome.reason === "requirements_changed") {
            draft.prepared = null;
            draft.step = "questions";
            return redirect(path);
          }
          if (outcome.reason === "terms_changed") {
            draft.prepared = null;
            draft.step = "questions";
            draft.error =
              "The service terms changed. Review the current offer.";
            return redirect(path);
          }
          if (["invalid_input", "self_only"].includes(outcome.reason)) {
            draft.step = "details";
            draft.prepared = null;
            draft.error =
              "Please check the self-booking details and complete the questions again.";
          } else if (outcome.reason === "busy") {
            draft.error =
              "The booking service is busy. Try the same request again.";
          } else if (outcome.reason === "idempotency_conflict") {
            draft.error =
              "This submission differs from the reviewed request. Check the status of the original booking.";
          } else {
            draft.error =
              "The transaction failed. No booking was made. You can retry this submission.";
          }
          return redirect(path);
        }
        if (draft?.busy) return fail(409);
        if (draft) {
          draft.busy = true;
          locked = true;
        }
        const selected =
          query !== undefined
            ? dayRequest(req.url.replace("/proposal/", "/catalogue/"))
            : draft?.selected;
        if (!selected || (query !== undefined && selected.start === null))
          return fail(410);
        if (post) {
          if (!draft || one(params, "nonce") !== draft.nonce) return fail(403);

          if (action === "abandon") {
            if (credential)
              res.appendHeader(
                "Set-Cookie",
                "reserve_recovery=; Path=/proposal/" +
                  slug +
                  "; HttpOnly; SameSite=Strict; Max-Age=0",
              );
            allowFields(params, []);
            discard();
            return redirect("/catalogue/" + slug);
          }
        }
        const { q } = selected;
        let day, form, dto;
        try {
          day = await reader.read(selected);
          form = await reader.form(q);
          dto = await catalogue(key, q);
        } catch {
          discard();
          return fail(503);
        }
        if (!dto || !validForm(form) || !day) {
          discard();
          return fail(404);
        }
        if (
          draft &&
          (sessions.get(draft.id) !== draft || draft.until <= now())
        ) {
          discard();
          return fail(410);
        }
        if (draft && draft.selected.q.version !== q.version) {
          discard();
          draft = undefined;
        }
        if (!draft) {
          if (post || sessions.size >= 128) return fail(post ? 410 : 429);
          draft = {
            id: random(),
            until: now() + lifetime,
            step: "details",
            selected,
            nonce: random(),
            answers: {},
            busy: true,
          };
          sessions.set(draft.id, draft);
          locked = true;
          res.setHeader("Set-Cookie", cookie(draft.id, 600));
        }
        draft.selected = selected;
        const signature = createHash("sha256")
          .update(JSON.stringify(form))
          .digest("hex");
        const changed = draft.signature && draft.signature !== signature;
        draft.signature = signature;
        if (changed) {
          draft.answers = retainAnswers(draft.answers, form);
          if (
            draft.people &&
            (!draft.people[form.contact] ||
              (!form.onBehalf && draft.people.mode === "other"))
          ) {
            draft.people = undefined;
            draft.answers = {};
          }
          draft.step = draft.people ? "questions" : "details";
          draft.nonce = random();
          draft.error =
            "Booking requirements changed. Please review your details and current choices.";
        }
        if (!day.starts.includes(selected.start)) {
          // Preserve only input that validates against the current rules and actor context.
          if (post && !changed) {
            try {
              if (action === "details" && draft.step === "details") {
                savePeople(draft, params, form);
              } else if (action === "questions" && draft.step === "questions")
                draft.answers = answers(params, form);
            } catch (err) {
              if (!(err instanceof InvalidForm)) throw err;
            }
          }
          draft.selected = { ...selected, start: null };
          draft.step = "details";
          draft.nonce = random();
          draft.error =
            "Please review the information retained for your new time.";
          return redirect(availability(selected) + "#time-unavailable");
        }
        if (query !== undefined) {
          draft.step = "details";
          draft.nonce = random();
          return redirect(path);
        }
        if (post) {
          if (changed) return redirect(path);
          try {
            if (action === "details" && draft.step === "details") {
              savePeople(draft, params, form);
              draft.step = "questions";
            } else if (action === "questions" && draft.step === "questions") {
              draft.answers = answers(params, form);
              draft.step = "review";
            } else if (
              action === "editDetails" ||
              (action === "editQuestions" && draft.people)
            ) {
              allowFields(params, []);
              draft.step = action === "editDetails" ? "details" : "questions";
            } else return fail(409);
            draft.error = undefined;
          } catch (err) {
            if (!(err instanceof InvalidForm)) throw err;
            draft.error = err.message;
          }
          draft.nonce = random();
          return redirect(path);
        }
        if (writer && draft.step === "review") {
          const request = reviewedRequest(draft, dto, form);
          if (!fixedOffer(request)) {
            draft.prepared = null;
            draft.commitLimit =
              request.people.mode !== "self"
                ? "Commitment is available for self-booking only."
                : "Choose a service with a confirmed price and duration to book in this preview.";
          } else {
            if (
              JSON.stringify(draft.prepared?.request) !==
              JSON.stringify(request)
            ) {
              draft.prepared = await writer.prepare(slug, request);
            }
            res.appendHeader(
              "Set-Cookie",
              recoveryCookie(slug, draft.prepared.key, draft.prepared.secret),
            );
          }
        } else draft.prepared = null;
        return send(
          200,
          proposalPage(draft, dto, form, availability(selected)),
        );
      } catch {
        return fail(400);
      } finally {
        if (locked && draft) draft.busy = false;
        leave();
      }
    },
  };
}
