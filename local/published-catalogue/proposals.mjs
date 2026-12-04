import {
  confirmPage,
  expiredPage,
  retryPage,
  recoveryPage,
  recoveryCookie,
  recoveryCredential,
  submissionNonce,
  repeatToken,
} from "./commit-page.mjs";
import { reviewedRequest, fixedOffer } from "./public-booking.mjs";
import { randomBytes, createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { setInterval, clearInterval } from "node:timers";
import { URLSearchParams } from "node:url";
import { catalogue, parseSelection } from "./contract.mjs";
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
export async function reconcileSubmission(
  writer,
  slug,
  draft,
  prepared,
  sessions,
  now,
) {
  try {
    if (await writer.recover(slug, prepared.key, prepared.secret))
      return { ok: true, recovered: true };
    if (
      sessions.get(draft.id) !== draft ||
      draft.until <= now() ||
      draft.step !== "review" ||
      draft.prepared !== prepared
    )
      return { ok: false, reason: "draft_unavailable" };
    return await writer.commit(slug, prepared);
  } catch {
    return { ok: false, reason: "unknown" };
  }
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
  // Retain only a bounded, purpose-bound proof of a known unused/rolled-back ticket.
  const expired = new Map();
  const sweep = () => {
    for (const [proof, until] of expired)
      if (until <= now()) expired.delete(proof);
    for (const [id, draft] of sessions)
      if (!draft.busy && !draft.submission && draft.until <= now()) {
        if (draft.prepared && !draft.uncertain) {
          if (expired.size >= 128) expired.delete(expired.keys().next().value);
          expired.set(
            repeatToken(
              draft.prepared.secret,
              draft.selected.q.slug,
              "expired",
            ),
            now() + 86400000,
          );
        }
        sessions.delete(id);
      }
  };
  const matches = (draft, credential) =>
    !!credential &&
    draft?.prepared?.key === credential.key &&
    draft.prepared.secret === credential.secret;
  const location = (path) => ({ status: 303, path });
  async function submit(draft, slug, path, prepared) {
    const outcome = await reconcileSubmission(
      writer,
      slug,
      draft,
      prepared,
      sessions,
      now,
    );
    if (outcome.ok) {
      sessions.delete(draft.id);
      return { ...location(path), committed: !outcome.recovered };
    }
    draft.uncertain =
      outcome.reason === "unknown" ||
      (draft.uncertain && outcome.reason === "draft_unavailable");
    if (draft.uncertain) return { status: 503 };
    if (outcome.reason === "draft_unavailable") return { status: 410 };
    if (outcome.reason === "verification_required") {
      draft.proof = null;
      draft.challenge = null;
      draft.prepared = null;
      draft.step = "verify";
      return location(path);
    }
    if (outcome.reason === "practice_contact") {
      draft.prepared = null;
      draft.step = "details";
      draft.error =
        "Public submission is unavailable. Please contact the practice.";
      return location(path);
    }
    if (outcome.reason === "stale_time") {
      draft.selected = { ...draft.selected, start: null };
      draft.prepared = null;
      draft.step = "details";
      return location(availability(draft.selected) + "#time-unavailable");
    }
    if (outcome.reason === "authority_unavailable") {
      sessions.delete(draft.id);
      return { status: 404 };
    }
    if (
      outcome.reason === "requirements_changed" ||
      outcome.reason === "admission_changed"
    ) {
      draft.prepared = null;
      draft.step = "questions";
      return location(path);
    }
    if (outcome.reason === "terms_changed") {
      draft.prepared = null;
      draft.step = "questions";
      draft.error = "The service terms changed. Review the current offer.";
      return location(path);
    }
    if (["invalid_input", "self_only"].includes(outcome.reason)) {
      draft.step = "details";
      draft.prepared = null;
      draft.error =
        "Please check the self-booking details and complete the questions again.";
    } else if (outcome.reason === "busy") {
      draft.error = "The booking service is busy. Try the same request again.";
    } else if (outcome.reason === "idempotency_conflict") {
      draft.error =
        "This submission differs from the reviewed request. Check the status of the original booking.";
    } else {
      draft.error =
        "The transaction failed. No booking was made. You can retry this submission.";
    }
    return location(path);
  }
  const timer = setInterval(sweep, 1000);
  timer.unref();
  return {
    close() {
      clearInterval(timer);
      sessions.clear();
      expired.clear();
    },
    async handle(req, res, enteringGuest) {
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
      let draft, lockedDraft;
      const discard = () => {
        if (draft) sessions.delete(draft.id);
        res.appendHeader("Set-Cookie", cookie("", 0));
      };
      try {
        const credential = recoveryCredential(req.headers.cookie);
        const params = post ? await body(req) : null;
        if (post && !params) return fail(400);
        const action = post ? one(params, "action") : null;
        const book = action === "book";
        const again = action === "again";
        if (action === "withdraw") {
          allowFields(params, ["revision", "confirmed"]);
          if (
            !credential ||
            !writer?.protected ||
            one(params, "revision") !== "1" ||
            one(params, "confirmed") !== "yes" ||
            one(params, "nonce") !==
              repeatToken(credential.secret, slug, "withdraw:1")
          )
            return fail(403);
          try {
            const receipt = await writer.withdraw(
              slug,
              credential.key,
              credential.secret,
              1,
            );
            if (!receipt) return fail(404);
            return redirect(path);
          } catch {
            return send(503, recoveryPage(slug));
          }
        }
        if (again) {
          allowFields(params, []);
          if (
            !writer ||
            !credential ||
            one(params, "nonce") !==
              repeatToken(credential.secret, slug, "form")
          )
            return fail(403);
        }
        if (book) {
          allowFields(params, []);
          if (
            !credential ||
            one(params, "nonce") !== submissionNonce(credential.secret) ||
            !writer
          )
            return fail(403);
        }

        // The body can yield. Resolve the current draft and claim it in one turn.
        draft = sessions.get(id);
        if (draft && draft.selected.q.slug !== slug) {
          if (post || !query) return fail(403);
          if (draft.busy || draft.submission || draft.uncertain)
            return fail(409);
          lockedDraft = draft;
          lockedDraft.busy = true;
          draft = undefined;
        }
        let recoveryOnly = false;
        if (credential && !matches(draft, credential)) {
          // The shorter-lived draft cookie can disappear while Book is in flight.
          const owner = [...sessions.values()].find((d) =>
            matches(d, credential),
          );
          if (owner?.busy || owner?.submission)
            return send(409, recoveryPage(slug));
          recoveryOnly = !!owner;
        }
        if (draft?.busy) return fail(409);
        if (book && matches(draft, credential) && draft.step === "review") {
          const owner = !draft.submission;
          if (owner) {
            const prepared = draft.prepared;
            // Install the shared operation before starting any asynchronous work.
            draft.submission = Promise.resolve().then(() =>
              submit(draft, slug, path, prepared),
            );
          }
          let result;
          try {
            result = await draft.submission;
          } finally {
            if (owner) draft.submission = null;
          }
          if (owner && result.committed && afterCommit?.())
            return res.destroy();
          if (result.path) return redirect(result.path);
          if (result.status === 503) return send(503, recoveryPage(slug));
          if (result.status === 410)
            return send(410, expiredPage(slug, credential));
          return fail(result.status);
        }
        if (
          draft?.submission ||
          (draft?.uncertain && !matches(draft, credential))
        )
          return send(409, recoveryPage(slug));
        if (draft) {
          draft.busy = true;
          lockedDraft = draft;
        }

        // A permit retires only this confirmed journey. A delayed repeat response
        // can never clear or replace the recovery secret for a subsequent booking.
        const permitted =
          credential &&
          (req.headers.cookie ?? "")
            .split(/;\s*/)
            .includes(
              "reserve_repeat=" +
                repeatToken(credential.secret, slug, "permit"),
            );
        const following =
          credential &&
          (draft?.previousReceiptKey === credential.key ||
            (!draft && query !== undefined && permitted));
        if (
          writer &&
          credential &&
          (again || book || !following) &&
          (!post ||
            again ||
            book ||
            action === "abandon" ||
            draft?.uncertain ||
            recoveryOnly)
        ) {
          let receipt;
          try {
            receipt = await writer.recover(
              slug,
              credential.key,
              credential.secret,
            );
          } catch {
            return send(503, recoveryPage(slug));
          }
          const knownExpired =
            !draft &&
            expired.has(repeatToken(credential.secret, slug, "expired"));
          if (receipt || knownExpired) {
            const page = receipt
              ? confirmPage(receipt, slug, credential)
              : expiredPage(slug, credential);
            if (matches(draft, credential)) sessions.delete(draft.id);
            if (again) {
              if (!(await catalogue(key, parseSelection("/catalogue/" + slug))))
                return send(
                  409,
                  receipt
                    ? confirmPage(receipt, slug, credential, true)
                    : recoveryPage(slug),
                );
              res.appendHeader(
                "Set-Cookie",
                "reserve_repeat=" +
                  repeatToken(credential.secret, slug, "permit") +
                  "; Path=" +
                  path +
                  "; HttpOnly; SameSite=Strict; Max-Age=86400",
              );
              return redirect("/catalogue/" + slug);
            }
            if (knownExpired && !receipt) return send(202, page);
            return post ? redirect(path) : send(200, page);
          }
          if (matches(draft, credential)) {
            if (draft.uncertain && draft.until <= now())
              return send(202, recoveryPage(slug));
            draft.uncertain = false;
          }
          if (writer.protected && !draft && !again && !recoveryOnly) {
            if (action === "abandon") return fail(403);
            if (book) {
              try {
                await writer.retry(slug, credential.key, credential.secret);
                return redirect(path);
              } catch {
                return send(409, recoveryPage(slug));
              }
            }
            if (
              !post &&
              (await writer.resume(slug, credential.key, credential.secret))
            )
              return send(200, retryPage(slug, credential));
          }
          if (again || recoveryOnly || !draft)
            return send(202, recoveryPage(slug));
        }
        if (book) return fail(403);
        const selected =
          query !== undefined
            ? dayRequest(req.url.replace("/proposal/", "/catalogue/"))
            : draft?.selected;
        if (!selected || (query !== undefined && selected.start === null))
          return fail(410);
        if (post) {
          if (!draft || one(params, "nonce") !== draft.nonce) return fail(403);

          if (
            writer?.protected &&
            draft.prepared &&
            ["abandon", "editDetails", "editQuestions"].includes(action)
          ) {
            const prior = await writer.retire(
              slug,
              draft.prepared.key,
              draft.prepared.secret,
            );
            if (prior) return redirect(path);
          }
          if (action === "abandon") {
            allowFields(params, []);
            if (credential && !following)
              res.appendHeader(
                "Set-Cookie",
                "reserve_recovery=; Path=/proposal/" +
                  slug +
                  "; HttpOnly; SameSite=Strict; Max-Age=0",
              );
            discard();
            return redirect("/catalogue/" + slug);
          }
        }
        if (writer?.protected && query !== undefined && draft?.prepared) {
          const prior = await writer.retire(
            slug,
            draft.prepared.key,
            draft.prepared.secret,
          );
          if (prior) return redirect(path);
        }
        const { q } = selected;
        let day, form, dto, admission;
        try {
          day = await reader.read(selected);
          form = await reader.form(q);
          dto = await catalogue(key, q);
          if (writer?.admission) admission = await writer.admission(q);
        } catch {
          discard();
          return fail(503);
        }
        if (
          !dto ||
          !validForm(form) ||
          !day ||
          (writer?.admission && !admission)
        ) {
          discard();
          return fail(404);
        }
        if (
          admission &&
          admission.effective !== "INSTANT" &&
          !(
            writer?.protected &&
            admission.effective === "APPROVAL_REQUIRED" &&
            q.staff
          )
        ) {
          discard();
          const message =
            admission.effective === "APPROVAL_REQUIRED"
              ? writer?.protected
                ? "Choose a named practitioner to submit a request, or contact the practice."
                : "Approval is required. Public requests are not yet available."
              : admission.effective === "SUSPENDED"
                ? "Public booking is temporarily suspended. Contact the practice to arrange this service."
                : "Contact the practice to arrange this service.";
          return send(
            409,
            "<!doctype html><html lang=en><title>Booking unavailable</title><main><h1>Booking unavailable</h1><p>" +
              message +
              "</p></main></html>",
          );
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
            previousReceiptKey: following ? credential.key : null,
            until: now() + lifetime,
            step: "details",
            selected,
            nonce: random(),
            answers: {},
            busy: true,
          };
          sessions.set(draft.id, draft);
          if (lockedDraft) {
            sessions.delete(lockedDraft.id);
            lockedDraft.busy = false;
          }
          lockedDraft = draft;
          res.setHeader("Set-Cookie", cookie(draft.id, 600));
          if (writer?.protected) {
            const guest =
              enteringGuest ?? writer.guestCookie(slug, req.headers.cookie);
            draft.identity = guest.identity;
            res.appendHeader(
              "Set-Cookie",
              `reserve_guest=${guest.value}; Path=/proposal/${slug}; HttpOnly; SameSite=Strict; Max-Age=${guest.maxAge}`,
            );
          }
        }
        draft.selected = selected;
        if (writer?.protected) {
          if (draft.guestKind !== admission.effective) {
            draft.proof = null;
            draft.challenge = null;
          }
          draft.guestKind = admission.effective;
        }
        draft.admissionRevision = admission?.revision;
        const signature = createHash("sha256")
          .update(JSON.stringify([form, draft.admissionRevision]))
          .digest("hex");
        const changed = draft.signature && draft.signature !== signature;
        draft.signature = signature;
        if (changed) {
          draft.prepared = null;
          draft.answers = retainAnswers(draft.answers, form);
          if (
            draft.people &&
            (!draft.people[form.contact] ||
              (!form.onBehalf && draft.people.mode === "other"))
          ) {
            draft.people = undefined;
            draft.answers = {};
          }
          draft.step = draft.people
            ? writer?.protected && !draft.proof
              ? "verify"
              : "questions"
            : "details";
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
          draft.prepared = null;
          draft.selected = { ...selected, start: null };
          draft.step = "details";
          draft.nonce = random();
          draft.error =
            "Please review the information retained for your new time.";
          return redirect(availability(selected) + "#time-unavailable");
        }
        if (query !== undefined) {
          draft.prepared = null;
          draft.step = "details";
          draft.nonce = random();
          return redirect(path);
        }
        if (post) {
          if (changed) return redirect(path);
          try {
            if (action === "details" && draft.step === "details") {
              const previous = draft.people?.email;
              savePeople(draft, params, form);
              if (writer?.protected && previous !== draft.people.email) {
                draft.proof = null;
                draft.challenge = null;
              }
              draft.step =
                writer?.protected && !draft.proof ? "verify" : "questions";
            } else if (action === "sendCode" && draft.step === "verify") {
              allowFields(params, []);
              if (form.contact !== "email" || draft.people.mode !== "self")
                throw new InvalidForm(
                  "Contact the practice to arrange this booking.",
                );
              try {
                draft.challenge = await writer.issue(
                  q,
                  draft.identity,
                  draft.people.email,
                  draft.guestKind,
                );
              } catch {
                throw new InvalidForm(
                  "Verification is unavailable. Please contact the practice.",
                );
              }
            } else if (
              action === "verify" &&
              draft.step === "verify" &&
              draft.challenge
            ) {
              allowFields(params, ["code"]);
              const code = one(params, "code") ?? "";
              try {
                draft.proof = await writer.verify(
                  q,
                  draft.identity,
                  draft.people.email,
                  draft.guestKind,
                  draft.challenge,
                  code,
                );
              } catch {
                draft.proof = null;
              }
              if (!draft.proof)
                throw new InvalidForm(
                  "Verification was unsuccessful. Check the code or contact the practice.",
                );
              draft.step = "questions";
            } else if (action === "questions" && draft.step === "questions") {
              draft.answers = answers(params, form);
              draft.step = "review";
            } else if (
              action === "editDetails" ||
              (action === "editQuestions" && draft.people)
            ) {
              allowFields(params, []);
              draft.prepared = null;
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
              draft.prepared = await writer.prepare(
                slug,
                request,
                draft.identity,
                draft.proof,
                draft.until,
              );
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
        if (lockedDraft) lockedDraft.busy = false;
        leave();
      }
    },
  };
}
