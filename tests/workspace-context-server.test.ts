import { workspaceSubjectError } from "../app/lib/product-access.server";
import { afterEach, expect, it, vi } from "vitest";
import { resolveWorkspace } from "../app/lib/workspace-context.server";
const env = {
  VENI_ENV: "dev",
  SUPABASE_URL: "http://127.0.0.1:56321",
  SUPABASE_PUBLISHABLE_KEY: "fixture",
};
const id = "11111111-1111-4111-8111-111111111111",
  choice = { id, name: "Business", status: "ACTIVE" },
  selected = {
    ...choice,
    timezone: null,
    locale: null,
    currency: null,
    staffPlural: null,
    capabilities: ["tenant.read"],
  };
afterEach(() => vi.unstubAllGlobals());
async function read(value: unknown, status = 200, target: string | null = id) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(value, { status })),
  );
  return resolveWorkspace(env, "test-only", target);
}
it("projects only named shell fields", async () => {
  const result = await read({
    choices: [{ ...choice, membership_id: "private" }],
    selected: { ...selected, audit: "private" },
    secret: "private",
  });
  expect(result).toEqual({ choices: [choice], selected });
});
it.each([
  [{ error: "access_denied" }, 403],
  [{ error: "tenant_unavailable" }, 404],
  [{ choices: [], selected: null }, 503],
  [{ choices: [choice], selected: { ...selected, status: "ARCHIVED" } }, 503],
  [
    { choices: [choice], selected: { ...selected, capabilities: "invalid" } },
    503,
  ],
])("handles authority and invalid context %#", async (value, status) =>
  expect(((await read(value)) as Response).status).toBe(status),
);
it("distinguishes an unavailable dependency from an empty membership list", async () => {
  expect(((await read({}, 503, null)) as Response).status).toBe(503);
  expect(await read({ choices: [], selected: null }, 200, null)).toEqual({
    choices: [],
    selected: null,
  });
});

it.each([
  ["GET", null, id, undefined],
  ["GET", "other", id, 403],
  ["PUT", null, id, 428],
  ["POST", "", id, 428],
  ["PUT", "other", id, 403],
  ["POST", id, undefined, 401],
  ["PUT", id, id, undefined],
] as const)(
  "enforces the verified subject precondition %#",
  (method, expected, subject, status) => {
    const request = new Request(
      "https://reserve.example/api/workspace/session",
      {
        method,
        headers: expected === null ? {} : { "X-Reserve-Subject": expected },
      },
    );
    expect(workspaceSubjectError(request, subject)?.status).toBe(status);
  },
);
