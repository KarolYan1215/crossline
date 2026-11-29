import { NextResponse } from "next/server";
import { resolveAccessContext } from "../../../../lib/access-guard";
import { readQuota } from "../../../../lib/quota";

export const dynamic = "force-dynamic";

/**
 * The account's quota as this site's worker reads it. A linked computer's settings page asks it here (forwarded, `REPLICA_FORWARDED_READS`):
 * the site's worker is the one that spends it (docs/plans/realtime-sync-1128.md §2.3).
 */
export async function GET(request: Request) {
  const access = await resolveAccessContext(request);
  if ("response" in access) return access.response;
  return NextResponse.json(await readQuota(access.ctx), { headers: { "cache-control": "no-store" } });
}
