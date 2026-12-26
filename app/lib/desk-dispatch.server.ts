import type { AccountBindings } from "./reserve-account.server";
import { workspaceRpc } from "./workspace-context.server";
import { tenantIdPattern } from "./workspace-context";

const commands = new Set([
  "commit_creation",
  "commit_assisted_creation",
  "confirm_pending_appointment",
  "check_in_appointment",
  "start_service_appointment",
  "complete_service_appointment",
  "cancel_scheduled_appointment",
  "mark_no_show",
  "move_scheduled_appointment",
]);

export function remaining(deadline: number, ceiling = 5000) {
  const ms = Math.min(deadline - Date.now(), ceiling);
  if (ms < 1) throw Error("Request budget exhausted");
  return ms;
}

// Request-local only. Cross-instance ordering and one-use consumption belong to SQL.
// No operator input ever supplies an installation credential or dispatch header.
export function deskTransport(
  env: AccountBindings,
  deadline: number,
  correlation: string,
  signal: AbortSignal,
) {
  let permit: string | undefined;
  let state:
    | "not_dispatched"
    | "dispatched"
    | "uncertain"
    | "committed"
    | "rejected"
    | "recovery"
    | undefined;
  const call: typeof workspaceRpc = async (
    bindings,
    token,
    name,
    body = {},
    timeout,
    _correlation,
    headers,
  ) => {
    const args = body as Record<string, unknown>;
    const credential = env.RESERVE_DESK_CREDENTIAL;
    const restricted =
      env.VENI_ENV === "stg" || !!credential || !!env.RESERVE_DESK_TENANT;
    if (!commands.has(name) || !restricted)
      return workspaceRpc(
        bindings,
        token,
        name,
        body,
        remaining(deadline, timeout),
        correlation,
        name==="today_agenda" || name==="calendar_page" ? headers : undefined,
      );

    const recovery = args.receipt_only === true;
    state = recovery ? "recovery" : "not_dispatched";
    const installed = args.target;
    if (
      typeof installed !== "string" ||
      !tenantIdPattern.test(installed) ||
      (env.RESERVE_DESK_TENANT && installed !== env.RESERVE_DESK_TENANT) ||
      !credential ||
      !/^[a-f0-9]{64}$/.test(credential) ||
      typeof args.request_key !== "string" ||
      !tenantIdPattern.test(args.request_key) ||
      typeof args.receipt_only !== "boolean" ||
      signal.aborted
    )
      throw Error("Desk unavailable");
    const admission = async (settle: boolean) => {
      const r = await workspaceRpc(
        bindings,
        token,
        "desk_dispatch",
        {
          target: installed,
          command_name: name,
          operation_key: args.request_key,
          deadline_ms: deadline,
          recovery: settle,
        },
        remaining(deadline),
        correlation,
        { "X-Reserve-Installation": credential },
      );
      if (!r.ok) throw Error("Dispatch unavailable");
      const result = await r.json<{ permit?: string; settled?: boolean }>();
      if (settle && result.settled !== true) throw Error("Unresolved dispatch");
      return result.permit;
    };
    if (recovery) {
      const lookup = () =>
        workspaceRpc(
          bindings,
          token,
          name,
          body,
          remaining(deadline),
          correlation,
        );
      // A canonical positive is immutable and already scoped to the original
      // operator and fingerprint. The route still validates its complete shape.
      const prior = await lookup();
      if (!prior.ok) return prior;
      const evidence = await prior
        .clone()
        .json<{ recorded?: boolean; appointment_id?: string }>();
      if (
        evidence.recorded !== false &&
        evidence.appointment_id &&
        tenantIdPattern.test(evidence.appointment_id)
      )
        return prior;
      if (evidence.recorded !== false) throw Error("Unverified receipt");
      // Never expose a provisional negative. Retire the matching permit, then
      // ask a new transaction, which can now see any intervening commit.
      await admission(true);
      return lookup();
    }
    permit ??= await admission(false);
    if (!permit || !tenantIdPattern.test(permit) || signal.aborted)
      throw Error("No dispatch authority");
    const ms = remaining(deadline, timeout);
    state = "dispatched";
    try {
      const response = await workspaceRpc(
        bindings,
        token,
        name,
        body,
        ms,
        correlation,
        { "X-Reserve-Permit": permit },
      );
      if (response.ok) {
        const receipt = await response
          .clone()
          .json<{ appointment_id?: string; expired?: boolean }>();
        state =
          receipt.expired === true ||
          (receipt.appointment_id &&
            tenantIdPattern.test(receipt.appointment_id))
            ? "committed"
            : "uncertain";
      } else if (response.status < 500) {
        state = "rejected";
        await admission(true).catch(() => undefined);
      } else state = "uncertain";
      return response;
    } catch (e) {
      state = "uncertain";
      throw e;
    }
  };
  return { call, outcome: () => state };
}
