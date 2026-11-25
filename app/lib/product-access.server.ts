import { accountEntry, safeReturnPath } from "../features/site/navigation";

export const privateHeaders = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow" };

/** Entry response when a protected route has no verified Reserve session. */
export async function requireProductSession(request: Request) {
  if (!["GET", "HEAD"].includes(request.method)) return rejectAccountWrite(request);
  const next = safeReturnPath(new URL(request.url).pathname);
  return new Response(null, { status: 302, headers: { ...privateHeaders, Location: accountEntry("login", next) } });
}
export function unavailable() {
  return Response.json({ error: { code: "shared_identity_not_configured" } }, { status: 503, headers: privateHeaders });
}
export function localReviewAllowed(request: Request, developmentBuild: boolean, environment: string) {
  const u = new URL(request.url);
  return developmentBuild && environment === "dev" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)
    && u.protocol === "http:" && ["GET", "HEAD"].includes(request.method);
}

/** Consume a bounded opaque rejected body without parsing, retaining or logging it.
 * Returning before small POST bodies finish can poison local workerd keep-alive. */
export async function rejectAccountWrite(request: Request, response = unavailable()) {
  const reader = request.body?.getReader();
  if (!reader) return response;
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8192) return Response.json({ error: { code: "body_too_large" } }, { status: 413, headers: privateHeaders });
    }
    return response;
  } catch { return unavailable(); }
  finally { reader.releaseLock(); }
}

/** A matching subject is only a document precondition. Callers verify the session first. */
export function workspaceSubjectError(request: Request, subject: string | undefined) {
  if (!subject) return { error: "unauthenticated", status: 401 };
  const expected = request.headers.get("X-Reserve-Subject");
  if (!["GET", "HEAD"].includes(request.method) && !expected) return { error: "subject_required", status: 428 };
  if (expected !== null && expected !== subject) return { error: "session_changed", status: 403 };
}
