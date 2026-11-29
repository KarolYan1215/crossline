import { NextResponse } from "next/server";
import { resolveAccessContext } from "../../../../lib/access-guard";
import { getAuth } from "../../../../lib/auth";
import { CodexSupervisorRequestError, requestCodexSupervisor } from "../../../../lib/codex-runtime";
import { forgetDeviceLink } from "../../../../lib/device-mode";
import { isHostedBeta } from "../../../../lib/hosting";
import type { Translate } from "../../../../lib/i18n";
import { tOf } from "../../../../lib/locale";
import { isCrossSiteWrite } from "../../../../lib/same-origin";

/**
 * This computer as a device of a hosted account (docs/device-mode.md), on the install itself: the link's state and what waits to be
 * sent (GET), linking with the hosted site's address and a `device` token (POST `{url, token}` — checked against the site before it is
 * kept), and unlinking (DELETE). The worker keeps the token (DPAPI) and restarts itself into the other mode; this app only relays.
 */
// The worker restarts into the other mode after every link change: for a few seconds there is nothing to answer, which is not a failure.
const failed = (error: unknown, t: Translate) => error instanceof CodexSupervisorRequestError
  ? NextResponse.json({ ok: false, code: error.blocker.code, message: error.blocker.code === "CODEX_SUPERVISOR_UNAVAILABLE"
    ? t("后台服务没有响应：可能正在重启，稍等几秒。") : error.blocker.message }, { status: error.status })
  : NextResponse.json({ ok: false, code: "DEVICE_LINK_FAILED", message: t("后台服务没有响应。") }, { status: 503 });

// The hosted site is never a device of another site: no account there may link or unlink the server (the review of 2026-11-03).
const notHere = () => NextResponse.json({ ok: false, code: "NOT_FOUND" }, { status: 404 });

export async function GET(request: Request) {
  if (isHostedBeta()) return notHere();
  const access = await resolveAccessContext(request);
  if ("response" in access) return access.response;
  try { return NextResponse.json(await requestCodexSupervisor<unknown>(access.ctx, "/v1/device/link")); }
  catch (error) { return failed(error, tOf(access.ctx)); }
}

export async function POST(request: Request) {
  if (isCrossSiteWrite(request)) return NextResponse.json({ ok: false, code: "REQUEST_FORBIDDEN" }, { status: 403 });
  if (isHostedBeta()) return notHere();
  const access = await resolveAccessContext(request);
  if ("response" in access) return access.response;
  const body = await request.json().catch(() => ({})) as { url?: unknown; token?: unknown; confirm?: unknown };
  if (typeof body.url !== "string" || typeof body.token !== "string") return NextResponse.json({ ok: false, code: "DEVICE_LINK_INVALID", message: tOf(access.ctx)("需要地址和令牌。") }, { status: 400 });
  // This computer's own account, from its session (never from the page's body): the worker compares it with the token's account and
  // links another one only on `confirm: true`, after copying the ledger.
  const localEmail = await (async () => (await getAuth().api.getSession({ headers: request.headers }))?.user.email)().catch(() => undefined);
  try {
    const result = await requestCodexSupervisor<unknown>(access.ctx, "/v1/device/link", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: body.url, token: body.token, ...(localEmail ? { localEmail } : {}), ...(body.confirm === true ? { confirm: true } : {}) }),
      signal: AbortSignal.timeout(30_000) });
    forgetDeviceLink();
    return NextResponse.json(result);
  } catch (error) { return failed(error, tOf(access.ctx)); }
}

export async function DELETE(request: Request) {
  if (isCrossSiteWrite(request)) return NextResponse.json({ ok: false, code: "REQUEST_FORBIDDEN" }, { status: 403 });
  if (isHostedBeta()) return notHere();
  const access = await resolveAccessContext(request);
  if ("response" in access) return access.response;
  try {
    const result = await requestCodexSupervisor<unknown>(access.ctx, "/v1/device/link", { method: "DELETE" });
    forgetDeviceLink();
    return NextResponse.json(result);
  } catch (error) { return failed(error, tOf(access.ctx)); }
}
