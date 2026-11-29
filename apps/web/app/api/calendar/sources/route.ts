import type { AccessContext } from "@crossline/core";
import { requestCodexSupervisor, CodexSupervisorRequestError } from "../../../../lib/codex-runtime";
import { isCrossSiteWrite } from "../../../../lib/same-origin";
import { resolveAccessContext } from "../../../../lib/access-guard";
import { planInputsChanged } from "../../../../lib/plan-inputs";

/**
 * Which calendars the reality lane is read from.
 *
 * Through the worker, like the sync itself, because the worker owns the Graph tokens. Listing is a
 * read; saving writes one settings row in the ledger, and the chosen calendars are then read at once.
 */
const relay = async (ctx: AccessContext, init: RequestInit) => {
  try {
    const result = await requestCodexSupervisor<unknown>(ctx, "/v1/calendar/sources", {
      ...init, signal: AbortSignal.timeout(30_000)
    });
    return Response.json({ ok: true, accounts: result });
  } catch (error) {
    if (error instanceof CodexSupervisorRequestError) {
      return Response.json({ ok: false, code: error.blocker.code, message: error.blocker.message }, { status: error.status });
    }
    return Response.json({ ok: false, code: "CALENDAR_SOURCES_UNAVAILABLE" }, { status: 503 });
  }
};

export async function GET(request: Request) {
  const access = await resolveAccessContext(request);
  if ("response" in access) return access.response;
  return relay(access.ctx, { method: "GET" });
}

export async function POST(request: Request) {
  if (isCrossSiteWrite(request)) return Response.json({ ok: false, code: "REQUEST_FORBIDDEN" }, { status: 403 });
  const access = await resolveAccessContext(request);
  if ("response" in access) return access.response;
  const body = (await request.json().catch(() => ({}))) as { keys?: unknown };
  const keys = Array.isArray(body.keys) ? body.keys.filter((key): key is string => typeof key === "string") : [];
  const response = await relay(access.ctx, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ keys })
  });
  // The chosen calendars are read now, not at the next tick (2026-11-29), and the calendars written from the plan follow. Not awaited.
  if (response.ok) {
    const ctx = access.ctx;
    void requestCodexSupervisor(ctx, "/v1/calendar/sync", { method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      signal: AbortSignal.timeout(120_000) }).then(() => planInputsChanged(ctx.workspaceId)).catch(() => undefined);
  }
  return response;
}
