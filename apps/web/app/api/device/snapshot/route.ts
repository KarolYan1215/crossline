import { Readable } from "node:stream";
import { createGzip, type Gzip } from "node:zlib";
import { mirrorTables, mirrorVersion } from "@crossline/db";
import { getStore } from "../../../../lib/crossline";
import { deviceAccess } from "../../../../lib/device";

/** When each workspace last got a whole body: at most one a minute (a 304 costs nothing to send). */
const lastBody = new Map<string, number>();
/** Rows stringified at a time: the largest table (`events`) is never one string. */
const ROWS_PER_WRITE = 200;

/** Writes into the gzip stream, waiting while its buffer is full; false once the reader went away. */
async function write(gzip: Gzip, text: string): Promise<boolean> {
  if (gzip.destroyed) return false;
  if (gzip.write(text)) return true;
  await new Promise<void>((resolve) => {
    const done = () => { gzip.off("drain", done); gzip.off("close", done); resolve(); };
    gzip.on("drain", done); gzip.on("close", done);
  });
  return !gzip.destroyed;
}

/**
 * The device mirror (docs/device-mode.md): a linked computer fetches its account's ledger, one way, server to device. `device` token
 * only; the machine's own settings, token hashes and identity tables are left out (`mirrorTables`).
 *
 * Cheap before it is whole (2026-11-29: building every table, stringifying it twice and gzipping it on every poll ran the hosted web
 * container out of memory eighteen times in twenty minutes). The ETag is the install, the migration level and the number of the account's
 * last change a device would receive (`mirrorVersion`) — read without a row, and blind to this request's own bookkeeping, which never
 * travels — so `If-None-Match` answers 304 before anything is built; the once-a-minute limit is checked before building too. The body is
 * streamed: one table read at a time, its rows stringified a few hundred at a time straight into gzip.
 */
export async function GET(request: Request) {
  const access = deviceAccess(request, { needsKey: false });
  if ("response" in access) return access.response;
  const workspaceId = access.ctx.workspaceId;
  const store = getStore();
  const ownerId = store.getWorkspaceOwnerId(workspaceId);
  if (!ownerId) return Response.json({ ok: false, code: "MIRROR_WORKSPACE_NOT_FOUND" }, { status: 404 });
  const etag = `"${process.env.CROSSLINE_APP_VERSION ?? "dev"}:${mirrorVersion(store, workspaceId)}"`;
  if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag } });
  const now = Date.now();
  if (now - (lastBody.get(workspaceId) ?? 0) < 60_000) return Response.json({ ok: false, code: "DEVICE_SNAPSHOT_TOO_SOON" }, { status: 429, headers: { "retry-after": "60" } });
  lastBody.set(workspaceId, now);
  // The feed's number before the rows are read: a change landing in between (or while the stream waits on the reader) is sent again by
  // the feed, and applying it twice is harmless.
  const seq = store.changeSeq();
  const gzip = createGzip();
  void (async () => {
    if (!await write(gzip, `{"format":1,"workspaceId":${JSON.stringify(workspaceId)},"ownerId":${JSON.stringify(ownerId)},"seq":${seq},"tables":{`)) return;
    let first = true;
    for (const [table, rows] of mirrorTables(store, workspaceId)) {
      if (!await write(gzip, `${first ? "" : ","}${JSON.stringify(table)}:[`)) return;
      first = false;
      for (let at = 0; at < rows.length; at += ROWS_PER_WRITE) {
        if (!await write(gzip, (at ? "," : "") + rows.slice(at, at + ROWS_PER_WRITE).map((row) => JSON.stringify(row)).join(","))) return;
      }
      if (!await write(gzip, "]")) return;
    }
    gzip.end("}}");
  })().catch((error: unknown) => gzip.destroy(error instanceof Error ? error : new Error(String(error))));
  return new Response(Readable.toWeb(gzip) as unknown as ReadableStream<Uint8Array>,
    { headers: { "content-type": "application/gzip", etag, "cache-control": "no-store" } });
}
