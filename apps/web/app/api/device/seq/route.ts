import { lastTravellingSeq } from "@crossline/db";
import { getStore } from "../../../../lib/crossline";
import { deviceAccess } from "../../../../lib/device";

/**
 * Read-your-writes for a linked computer (docs/plans/realtime-sync-1128.md §2.2): after it forwarded a write, its worker asks for the
 * number of the account's last change it would receive and holds the page's answer until its mirror has caught up to it (5 s at most).
 * `device` token only; GET, so not in the CSRF discovery test.
 */
export async function GET(request: Request) {
  const access = deviceAccess(request, { needsKey: false });
  if ("response" in access) return access.response;
  return Response.json({ ok: true, seq: lastTravellingSeq(getStore(), access.ctx.workspaceId) }, { headers: { "cache-control": "no-store" } });
}
