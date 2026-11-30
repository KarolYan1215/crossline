import { NextResponse } from "next/server";
import { requestCodexSupervisor, CodexSupervisorRequestError } from "../../../../lib/codex-runtime";
import { resolveAccessContext } from "../../../../lib/access-guard";
import { isCrossSiteWrite } from "../../../../lib/same-origin";
import { tOf } from "../../../../lib/locale";

/**
 * `{sessionId, fromSeq}`: the person's 「撤回」 of their last interview message (2026-11-29, apps/worker/src/onboarding-withdraw.ts). The worker
 * refuses it while a round runs, and waits for an extraction reading the message before it takes the round back.
 */
export async function POST(request: Request) {
  if (isCrossSiteWrite(request)) return NextResponse.json({ ok: false, blocker: { code: "REQUEST_FORBIDDEN", message: "Use the local Web API" } }, { status: 403 });
  const access = await resolveAccessContext(request);
  if ("response" in access) return access.response;
  const body = (await request.json().catch(() => ({}))) as { sessionId?: unknown; fromSeq?: unknown };
  const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
  const fromSeq = Number(body.fromSeq);
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId) || !Number.isInteger(fromSeq) || fromSeq < 1)
    return NextResponse.json({ ok: false, blocker: { code: "ONBOARDING_TURN_INVALID", message: tOf(access.ctx)("缺少会话 id") } }, { status: 400 });
  try {
    const result = await requestCodexSupervisor<unknown>(access.ctx, "/v1/onboarding/withdraw", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId, fromSeq }), signal: AbortSignal.timeout(30 * 60_000) });
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof CodexSupervisorRequestError) return NextResponse.json({ ok: false, blocker: error.blocker }, { status: error.status });
    return NextResponse.json({ ok: false, blocker: { code: "ONBOARDING_WITHDRAW_FAILED", message: tOf(access.ctx)("没有撤回成功，可以重试。") } }, { status: 503 });
  }
}
