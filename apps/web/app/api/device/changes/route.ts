import { gzipSync } from "node:zlib";
import { mirrorChanges } from "@crossline/db";
import { getStore } from "../../../../lib/crossline";
import { deviceAccess } from "../../../../lib/device";

/** The longest a request waits for a change before answering with none. */
const MAX_WAIT_MS = 25_000;
const POLL_MS = 500;

/**
 * The change feed (docs/plans/realtime-sync-1128.md §2.1): a linked computer asks for its account's changes after the number it holds
 * (`since`, from the last snapshot or answer) and gets each changed row as it is now, filtered like the snapshot (`mirrorChanges`).
 * A long poll: with nothing new it waits up to `wait` seconds (25 at most), looking every half second, so a change made on the phone
 * reaches the computer within about a second. `reset: true` means the feed no longer reaches back to `since` and the computer takes a
 * whole snapshot again. `device` token only; GET, so not in the CSRF discovery test.
 */
export async function GET(request: Request) {
  const access = deviceAccess(request, { needsKey: false });
  if ("response" in access) return access.response;
  const url = new URL(request.url);
  const since = Number(url.searchParams.get("since"));
  if (!Number.isSafeInteger(since) || since < 0) return Response.json({ ok: false, code: "DEVICE_CHANGES_SINCE_INVALID" }, { status: 400 });
  const wait = Math.min(MAX_WAIT_MS, Math.max(0, Number(url.searchParams.get("wait") ?? 0) * 1000 || 0));
  const workspaceId = access.ctx.workspaceId;
  const deadline = Date.now() + wait;
  let feed = mirrorChanges(getStore(), workspaceId, since);
  while (!feed.reset && !feed.changes.length && !feed.more && Date.now() < deadline && !request.signal.aborted) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    feed = mirrorChanges(getStore(), workspaceId, since);
  }
  return new Response(new Uint8Array(gzipSync(JSON.stringify(feed))), { headers: { "content-type": "application/gzip", "cache-control": "no-store" } });
}
