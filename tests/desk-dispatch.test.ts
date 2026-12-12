import { afterEach, expect, it, vi } from "vitest";
import { deskTransport } from "../app/lib/desk-dispatch.server";
const target = crypto.randomUUID(),
  permit = crypto.randomUUID();
const env = {
  VENI_ENV: "dev",
  SUPABASE_URL: "http://127.0.0.1:59421",
  SUPABASE_PUBLISHABLE_KEY: "public",
  RESERVE_DESK_TENANT: target,
  RESERVE_DESK_CREDENTIAL: "f".repeat(64),
};
const body = { target, request_key: crypto.randomUUID(), receipt_only: false };
const begin = (deadline = Date.now() + 5000) =>
  deskTransport(
    env,
    deadline,
    crypto.randomUUID(),
    new AbortController().signal,
  );
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it.each([
  "commit_creation",
  "commit_assisted_creation",
  "confirm_pending_appointment",
  "check_in_appointment",
  "start_service_appointment",
  "complete_service_appointment",
  "mark_no_show",
  "move_scheduled_appointment",
  "cancel_scheduled_appointment",
])("binds %s to operator and original intent", async (name) => {
  const calls = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ permit }))
    .mockResolvedValueOnce(
      Response.json({ appointment_id: crypto.randomUUID() }),
    );
  vi.stubGlobal("fetch", calls);
  const tx = begin();
  await tx.call(env, "operator", name, body);
  expect(calls).toHaveBeenCalledTimes(2);
  const [guard, write] = calls.mock.calls;
  expect(guard[0]).toMatch(/reserve_desk_dispatch$/);
  expect(guard[1].headers["X-Reserve-Installation"]).toBe(
    env.RESERVE_DESK_CREDENTIAL,
  );
  expect(JSON.parse(guard[1].body)).toMatchObject({
    operation_key: body.request_key,
    target,
    command_name: name,
    recovery: false,
  });
  expect(write[1].headers).toMatchObject({
    Authorization: "Bearer operator",
    "X-Reserve-Permit": permit,
  });
  expect(write[1].headers).not.toHaveProperty("X-Reserve-Installation");
  expect(JSON.parse(write[1].body)).toEqual(body);
  expect(tx.outcome()).toBe("committed");
});
it("expires while waiting without dispatching", async () => {
  vi.useFakeTimers();
  const call = vi.fn(async () => {
    vi.advanceTimersByTime(501);
    return Response.json({ permit });
  });
  vi.stubGlobal("fetch", call);
  const tx = begin(Date.now() + 500);
  await expect(tx.call(env, "jwt", "commit_creation", body)).rejects.toThrow();
  expect(call).toHaveBeenCalledTimes(1);
  expect(tx.outcome()).toBe("not_dispatched");
});
it("does not expose a provisional negative while an old writer holds the permit", async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ recorded: false }))
    .mockResolvedValueOnce(Response.json({}, { status: 503 }));
  vi.stubGlobal("fetch", call);
  await expect(
    begin().call(env, "jwt", "commit_creation", {
      ...body,
      receipt_only: true,
    }),
  ).rejects.toThrow();
  expect(call).toHaveBeenCalledTimes(2);
  expect(call.mock.calls[1][0]).toMatch(/reserve_desk_dispatch$/);
});
it("returns a confirmed original receipt without reserving another seat", async () => {
  const evidence = { appointment_id: crypto.randomUUID() };
  const call = vi.fn().mockResolvedValueOnce(Response.json(evidence));
  vi.stubGlobal("fetch", call);
  const result = await begin().call(env, "jwt", "commit_creation", {
    ...body,
    receipt_only: true,
  });
  expect(await result.json()).toEqual(evidence);
  expect(call).toHaveBeenCalledTimes(1);
  expect(call.mock.calls[0][0]).toMatch(/reserve_commit_creation$/);
  expect(call.mock.calls[0][1].headers).not.toHaveProperty(
    "X-Reserve-Installation",
  );
});
it("observes a commit between a provisional negative and successful retirement", async () => {
  const evidence = { appointment_id: crypto.randomUUID() };
  const call = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ recorded: false }))
    .mockResolvedValueOnce(Response.json({ settled: true }))
    .mockResolvedValueOnce(Response.json(evidence));
  vi.stubGlobal("fetch", call);
  const result = await begin().call(env, "jwt", "confirm_pending_appointment", {
    ...body,
    receipt_only: true,
  });
  expect(await result.json()).toEqual(evidence);
  expect(call.mock.calls[0][1].body).toBe(call.mock.calls[2][1].body);
  expect(call.mock.calls[1][0]).toMatch(/reserve_desk_dispatch$/);
});
it("records dispatch loss as uncertainty and reconciles with a new request", async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ permit }))
    .mockRejectedValueOnce(Error("transport"))
    .mockResolvedValueOnce(Response.json({ recorded: false }))
    .mockResolvedValueOnce(Response.json({ settled: true }))
    .mockResolvedValueOnce(Response.json({ recorded: false }));
  vi.stubGlobal("fetch", call);
  const tx = begin();
  await expect(tx.call(env, "jwt", "commit_creation", body)).rejects.toThrow();
  expect(tx.outcome()).toBe("uncertain");
  await begin().call(env, "jwt", "commit_creation", {
    ...body,
    receipt_only: true,
  });
  expect(JSON.parse(call.mock.calls[3][1].body)).toMatchObject({
    recovery: true,
    operation_key: body.request_key,
  });
  expect(call.mock.calls[4][1].headers).not.toHaveProperty("X-Reserve-Permit");
});
it("rejects missing credentials and pre-exhausted Account budgets", async () => {
  const call = vi.fn();
  vi.stubGlobal("fetch", call);
  const off = { ...env, RESERVE_DESK_CREDENTIAL: undefined };
  await expect(
    deskTransport(
      off,
      Date.now() + 5000,
      "trace",
      new AbortController().signal,
    ).call(off, "jwt", "commit_creation", body),
  ).rejects.toThrow();
  await expect(
    begin(Date.now() - 1).call(env, "jwt", "workspace_context", { target }),
  ).rejects.toThrow();
  expect(call).not.toHaveBeenCalled();
});

it("uses a single deployment credential for two independently scoped requests", async () => {
  const { RESERVE_DESK_TENANT: _legacy, ...shared } = env;
  expect(_legacy).toBe(target);
  const call = vi.fn(async (url: string) =>
    Response.json(
      url.endsWith("reserve_desk_dispatch")
        ? { permit }
        : { appointment_id: crypto.randomUUID() },
    ),
  );
  vi.stubGlobal("fetch", call);
  const targets = [target, crypto.randomUUID()];
  for (const tenant of targets) {
    const tx = deskTransport(
      shared,
      Date.now() + 5000,
      "trace",
      new AbortController().signal,
    );
    await tx.call(shared, "operator", "commit_creation", {
      ...body,
      target: tenant,
    });
  }
  expect(call).toHaveBeenCalledTimes(4);
  for (const [index, tenant] of targets.entries()) {
    const options = vi.mocked(fetch).mock.calls[index * 2][1]!;
    expect(JSON.parse(String(options.body)).target).toBe(tenant);
    expect(options.headers).toMatchObject({
      "X-Reserve-Installation": env.RESERVE_DESK_CREDENTIAL,
    });
  }
});
