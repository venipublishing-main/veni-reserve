import { env } from "cloudflare:workers";
import type { LoaderFunctionArgs } from "react-router";
import { data, useLoaderData } from "react-router";
import { WorkspaceShell } from "../features/site/workspace-shell";
import { workspaceRoute, accessStatus } from "../lib/workspace-context";
import { resolveWorkspace } from "../lib/workspace-context.server";
import { reserveAccount } from "../lib/reserve-account.server";
import {
  privateHeaders,
  requireProductSession,
} from "../lib/product-access.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const account = reserveAccount(request, env);
  const failure = (status: number) =>
    data(
      {
        status,
        context: null,
        subject: null,
        page: "overview",
        appointment: null,
      },
      { status, headers: privateHeaders },
    );
  let session;
  try {
    session = await account?.currentSession(request, true);
  } catch {
    return failure(503);
  }
  if (!session) throw await requireProductSession(request);
  const route = workspaceRoute(new URL(request.url).pathname);
  if (!route) return failure(404);
  const context = await resolveWorkspace(env, session.token, route.target);
  if (context instanceof Response) return failure(context.status);
  const status = context.selected
    ? accessStatus(context.selected, route.page)
    : 200;
  if (status !== 200) return failure(status);
  return data(
    {
      status,
      context,
      subject: session.id,
      page: route.page,
      appointment: route.appointment ?? null,
    },
    { headers: privateHeaders },
  );
}
export const headers = () => privateHeaders;
export async function action({ request }: LoaderFunctionArgs) {
  throw await requireProductSession(request);
}
export default function Workspace() {
  const { context, subject, page, status, appointment } =
    useLoaderData<typeof loader>();
  return context && subject ? (
    <WorkspaceShell
      key={subject + context.selected?.id + page + appointment}
      context={context}
      subject={subject}
      page={page}
      appointment={appointment}
    />
  ) : (
    <main className="mx-auto max-w-xl space-y-5 p-8">
      <h1 className="text-2xl font-semibold">
        {status === 503
          ? "Workspace temporarily unavailable"
          : status === 403
            ? "Workspace access restricted"
            : "Workspace destination unavailable"}
      </h1>
      <p>
        {status === 503
          ? "Account or business information could not be verified. Try again shortly."
          : "Check your current access or choose an authorized business."}
      </p>
      <a href="/app" className="underline">
        Return to workspace
      </a>{" "}
      ·{" "}
      <a href="/login" className="underline">
        Sign in
      </a>
    </main>
  );
}
