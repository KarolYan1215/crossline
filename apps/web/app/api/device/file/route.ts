import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEVICE_FILE_MAX_BYTES, deviceFileFolder, deviceFilePath } from "@crossline/core";
import { dataDirectory, getStore } from "../../../../lib/crossline";
import { deviceAccess } from "../../../../lib/device";

/**
 * One file a linked computer's page shows, for its worker to keep beside its copy of the ledger (docs/device-mode.md 「文件」):
 * `?kind=portrait|sources|materials&path=<relative path>`. `device` token only, and only the token's own account: a figure from its own
 * portrait folder, a document file one of its documents names, a file under one of its own tasks' materials folders. Paths are plain
 * relative segments, resolved and checked to stay inside the kind's folder; nothing else under the data directory is reachable.
 * GET, so not in the CSRF discovery test.
 */
const notFound = () => Response.json({ ok: false, code: "DEVICE_FILE_NOT_FOUND" }, { status: 404 });

export async function GET(request: Request) {
  const access = deviceAccess(request, { needsKey: false });
  if ("response" in access) return access.response;
  const url = new URL(request.url);
  const asked = deviceFilePath(url.searchParams.get("kind"), url.searchParams.get("path"));
  if (!asked) return Response.json({ ok: false, code: "DEVICE_FILE_INVALID" }, { status: 400 });
  const workspaceId = access.ctx.workspaceId, store = getStore();
  const root = path.resolve(dataDirectory(), ...deviceFileFolder(asked.kind, workspaceId));
  const file = path.resolve(root, ...asked.segments);
  if (!file.startsWith(root + path.sep)) return Response.json({ ok: false, code: "DEVICE_FILE_INVALID" }, { status: 400 });
  // `sources` is one folder for every account: a file there is this account's only when one of its documents names it.
  const owned = asked.kind === "portrait" ? true
    : asked.kind === "materials" ? Boolean(store.getWorkOrder(workspaceId, asked.segments[0]!))
    : store.listSourceDocuments(workspaceId).some((doc) => { try { return path.resolve(fileURLToPath(doc.uri)) === file; } catch { return false; } });
  if (!owned) return notFound();
  let size: number;
  try {
    // A link inside the folder is followed only to somewhere inside it.
    if (!realpathSync(file).startsWith(realpathSync(root) + path.sep)) return notFound();
    const stat = statSync(file);
    if (!stat.isFile()) return notFound();
    size = stat.size;
  } catch { return notFound(); }
  if (size > DEVICE_FILE_MAX_BYTES) return Response.json({ ok: false, code: "DEVICE_FILE_TOO_LARGE" }, { status: 413 });
  return new Response(new Uint8Array(readFileSync(file)), { headers: { "content-type": "application/octet-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}
