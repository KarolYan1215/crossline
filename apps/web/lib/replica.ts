import "server-only";
import type { AccessContext } from "@crossline/core";
import { readLocale } from "@crossline/db";
import { CodexSupervisorRequestError, requestCodexSupervisor } from "./codex-runtime";
import { getStore } from "./crossline";
import { devicePrimaryUrl } from "./device-mode";
import { workspaceForDeviceToken } from "./energy";
import { isHostedBeta } from "./hosting";

/**
 * A linked computer as a live replica (docs/plans/realtime-sync-1128.md §2.2, the owner's decision of 2026-11-28): its pages render from
 * its own copy of the ledger, and a write made on them is forwarded, through the computer's worker (which holds the device token), to the
 * hosted site, which runs it as the person's own request (`authMethod: "replica"`) through the same route and checks. Done inside
 * `resolveAccessContext`, after this machine's own cross-site check and session, because every API route calls it before reading its body
 * and returns its `response` as is.
 */

/**
 * Routes whose writes stay on this computer: what belongs to the machine (`MIRROR_LOCAL`), signing in here, and what runs only here.
 * Prefixes of the path after `/api/`. Everything else is forwarded, so a new route is the hosted site's by default and no write is lost
 * to the next mirror batch. `replica.test.ts` checks each entry is a route.
 */
export const REPLICA_LOCAL_ROUTES = [
  "device", // the link, the node switch, this computer's uploads
  "auth", "local-auth", "account", // signing in here; deleting or resetting the account is the hosted session's alone
  "codex/account", "model/provider", // this computer's Codex sign-in and model connection
  "locale", // the browser's cookie (and it reads its body first)
  "node/pair", "connectors/tailscale",
  "push", // the subscription is made with this install's key
  "voice/transcribe", "voice/model", "transcription", // the speech model and the clip are this computer's
  "settings/local-activity", "settings/sleep-tracking", "settings/agent-history", "settings/energy-signals", "settings/autostart",
  "settings/device-location", "settings/recordings", "settings/telemetry",
  "sources/folders", "sources/git-repos", // folder authorizations, exclusions, 「仅本地」, PDK terms
  // Website logins live in this computer's secret store. The 代填隐私卡's items are forwarded (2026-12-01): plain ones are the site's
  // facts, mirrored back; a sensitive one reaches this computer's NodeVault from the site's worker, the one path that holds it.
  "apply-logins",
  "remote-browser", "computer", "forms/browser-use", // this computer's own browser and screen
  "mcp", "health/token", // making tokens is the signed-in browser's alone
  "restore", "diagnostic-snapshot", "telemetry"
] as const;

/** Reads that only the hosted worker can answer (they ask its supervisor, which a device does not run); every other read is local. */
export const REPLICA_FORWARDED_READS = [
  "agent/tasks", "apps/calendar", "automations", "calendar/sources", "calendar/subscriptions", "forms", "import", "mail", "onboarding/research",
  // Microsoft Graph runs on the hosted site, per account (2026-11-29, docs/device-mode.md 「Outlook 日历」): both sign-ins are made there.
  "calendar/write-login", "calendar/read-login",
  "settings/models", "skills/public/install",
  // The quota is the site's: its worker spends it (P3, 2026-11-28).
  "onboarding/quota", "runtime/quota"
] as const;

/** What the hosted site never runs from a replica, whatever the computer sends: the three things the owner kept to the signed-in browser. */
export const REPLICA_REFUSED_ROUTES = ["account", "auth", "local-auth", "device/token", "mcp", "health/token", "node/pair", "invites"] as const;

export const REPLICA_HEADER = "x-crossline-replica";
const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const routeOf = (request: Request) => new URL(request.url).pathname.replace(/^\/api\/?/, "");
const under = (prefixes: readonly string[], route: string) => prefixes.some((prefix) => route === prefix || route.startsWith(`${prefix}/`));

/** Whether this request, on a linked computer, goes to the hosted site. */
export function forwardsToPrimary(method: string, route: string): boolean {
  if (under(REPLICA_LOCAL_ROUTES, route)) return false;
  return WRITES.has(method) || (method === "GET" && under(REPLICA_FORWARDED_READS, route));
}

/**
 * On the hosted site: a request a linked computer's worker forwarded (`x-crossline-replica` with the device token) is the person's own,
 * except on `REPLICA_REFUSED_ROUTES`. Undefined when the request is not one, so the session is asked as always. Only on the hosted beta:
 * an installed copy holds no device token hash (the mirror never sends one), and must not start taking them.
 */
export function replicaAccess(request: Request): { ctx: AccessContext } | { response: Response } | undefined {
  if (!isHostedBeta() || request.headers.get(REPLICA_HEADER) !== "1") return undefined;
  const bearer = /^Bearer\s+([A-Za-z0-9_-]{20,100})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  const store = getStore();
  const workspaceId = bearer ? workspaceForDeviceToken(bearer, "device") : undefined;
  const ownerId = workspaceId ? store.getWorkspaceOwnerId(workspaceId) : undefined;
  if (!workspaceId || !ownerId) return { response: Response.json({ ok: false, code: "DEVICE_TOKEN_INVALID" }, { status: 401 }) };
  if (under(REPLICA_REFUSED_ROUTES, routeOf(request))) return { response: Response.json({ ok: false, code: "REPLICA_ROUTE_REFUSED" }, { status: 403 }) };
  return { ctx: { principalId: ownerId, workspaceId, role: "owner", identity: { provider: "credential", issuer: "crossline-replica", subject: ownerId },
    authMethod: "replica", requestId: `replica:${Date.now()}`, locale: readLocale(store, workspaceId) } };
}

/** The headers a forwarded request keeps: what routes read, never the cookie, the origin or this machine's own capability. */
const FORWARDED_HEADERS = ["content-type", "accept", "accept-language", "if-match", "if-none-match"];

/**
 * On a linked computer: the hosted site's answer to this request, by way of the worker (`POST /v1/device/forward`), which also holds it
 * until this computer's copy has the write (read-your-writes). Undefined when the request stays here.
 */
export async function forwardToPrimary(request: Request, ctx: AccessContext): Promise<Response | undefined> {
  if (isHostedBeta() || !devicePrimaryUrl()) return undefined;
  const url = new URL(request.url);
  if (!forwardsToPrimary(request.method, routeOf(request))) return undefined;
  if (request.bodyUsed) return Response.json({ ok: false, code: "REPLICA_BODY_READ" }, { status: 500 });
  const headers = Object.fromEntries(FORWARDED_HEADERS.flatMap((name) => { const value = request.headers.get(name); return value ? [[name, value]] : []; }));
  for (const [name, value] of request.headers) if (name.startsWith("x-crossline-") && name !== "x-crossline-capability" && name !== "x-crossline-path") headers[name] = value;
  const body = request.method === "GET" || request.method === "HEAD" ? undefined : Buffer.from(await request.arrayBuffer()).toString("base64");
  try {
    const answer = await requestCodexSupervisor<{ status: number; contentType?: string; disposition?: string; body: string }>(ctx, "/v1/device/forward", {
      method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(190_000),
      body: JSON.stringify({ method: request.method, path: `${url.pathname}${url.search}`, headers, ...(body === undefined ? {} : { body }) }) });
    return new Response(answer.status === 204 || answer.status === 304 ? null : new Uint8Array(Buffer.from(answer.body, "base64")), { status: answer.status,
      headers: { ...(answer.contentType ? { "content-type": answer.contentType } : {}), ...(answer.disposition ? { "content-disposition": answer.disposition } : {}),
        "cache-control": "no-store" } });
  } catch (error) {
    const status = error instanceof CodexSupervisorRequestError ? error.status : 503;
    const code = error instanceof CodexSupervisorRequestError ? error.blocker.code : "REPLICA_FORWARD_FAILED";
    return Response.json({ ok: false, code, ...(error instanceof CodexSupervisorRequestError ? { message: error.blocker.message } : {}) }, { status });
  }
}
