import { resolveAccessContext } from "../../../lib/access-guard";
import { getStore } from "../../../lib/crossline";
import { liveToken } from "../../../lib/live";

/** This account's change token (`liveToken`), which an open page compares to know when to draw its data again. Read-only. */
export async function GET(request: Request) {
  const access = await resolveAccessContext(request);
  if ("response" in access) return access.response;
  return Response.json({ ok: true, token: liveToken(getStore(), access.ctx.workspaceId) }, { headers: { "cache-control": "no-store" } });
}
