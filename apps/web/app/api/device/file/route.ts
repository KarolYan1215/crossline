import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { DEVICE_FILE_MAX_BYTES, deviceFileFolder, deviceFilePath, isSecretPath, type DeviceFileKind } from "@crossline/core";
import { listAgentTasks } from "@crossline/db";
import { outputRoot } from "../../../../lib/agent-ask";
import { dataDirectory, getStore } from "../../../../lib/crossline";
import { deviceAccess } from "../../../../lib/device";

/**
 * One file a linked computer's page shows, for its worker to keep beside its copy of the ledger (docs/device-mode.md 「文件」):
 * `?kind=portrait|sources|materials|attachments|outputs&path=<relative path>`. `device` token only, and only the token's own account: a
 * figure from its own portrait folder, a document file one of its documents names, a file under one of its own tasks' materials folders,
 * a capture attachment one of its own attachment rows names, a file in one of its own assistant runs' folders. Paths are plain relative segments, resolved and checked to stay inside the
 * kind's folder; nothing else under the data directory is reachable.
 * GET, so not in the CSRF discovery test.
 */
const notFound = () => Response.json({ ok: false, code: "DEVICE_FILE_NOT_FOUND" }, { status: 404 });
const invalid = () => Response.json({ ok: false, code: "DEVICE_FILE_INVALID" }, { status: 400 });

/** The repository's own folders, where capture attachments are kept and the first manualbooks were written (`lib/attachments.ts`). */
const repositoryFolder = (name: string) => path.resolve(process.cwd(), "..", "..", name);

/**
 * Where the site keeps a kind, in the order looked in: materials are in the data directory now and in the repository before the move; a
 * run's outputs are its own folder under the output directory, which nothing of the path may leave.
 */
function siteRoots(kind: DeviceFileKind, workspaceId: string, first: string): string[] {
  if (kind === "attachments") return [repositoryFolder(".crossline-attachments")];
  if (kind === "outputs") return [path.resolve(outputRoot(), first)];
  const root = path.resolve(dataDirectory(), ...deviceFileFolder(kind, workspaceId));
  return kind === "materials" ? [root, repositoryFolder(".crossline-materials")] : [root];
}

export async function GET(request: Request) {
  const access = deviceAccess(request, { needsKey: false });
  if ("response" in access) return access.response;
  const url = new URL(request.url);
  const asked = deviceFilePath(url.searchParams.get("kind"), url.searchParams.get("path"));
  if (!asked) return invalid();
  const workspaceId = access.ctx.workspaceId, store = getStore();
  const first = asked.segments[0]!;
  const places = siteRoots(asked.kind, workspaceId, first).map((root) => ({ root,
    file: path.resolve(root, ...(asked.kind === "outputs" ? asked.segments.slice(1) : asked.segments)) }));
  if (places.some(({ root, file }) => !file.startsWith(root + path.sep))) return invalid();
  const { root, file } = places.find((place) => existsSync(place.file)) ?? places[0]!;
  const names = (uri: string) => { try { return path.resolve(fileURLToPath(uri)) === file; } catch { return false; } };
  // `sources`, the attachments and the output directory are one folder for every account: a file there is this account's only when one
  // of its rows names it (for a run: one of its own runs, recorded in that very folder).
  const owned = asked.kind === "portrait" ? true
    : asked.kind === "materials" ? Boolean(store.getWorkOrder(workspaceId, first))
    : asked.kind === "attachments" ? store.listCaptureAttachments(workspaceId, first).some((item) => names(item.uri))
    : asked.kind === "outputs" ? listAgentTasks(store, workspaceId).some((row) => row.taskId === first && Boolean(row.directory) && path.resolve(row.directory) === root)
    : store.listSourceDocuments(workspaceId).some((doc) => names(doc.uri));
  if (!owned) return notFound();
  let size: number;
  try {
    // A link inside the folder is followed only to somewhere inside it; a run's secrets are not handed over (as `readTaskFile` does not).
    const real = realpathSync(file);
    if (!real.startsWith(realpathSync(root) + path.sep)) return notFound();
    if (asked.kind === "outputs" && (isSecretPath(file) || isSecretPath(real))) return notFound();
    const stat = statSync(file);
    if (!stat.isFile()) return notFound();
    size = stat.size;
  } catch { return notFound(); }
  if (size > DEVICE_FILE_MAX_BYTES) return Response.json({ ok: false, code: "DEVICE_FILE_TOO_LARGE" }, { status: 413 });
  // Streamed from disk: a file of up to 64 MB read whole into the hosted web container's memory was one of its out-of-memory causes.
  return new Response(Readable.toWeb(createReadStream(file)) as unknown as ReadableStream<Uint8Array>, { headers: { "content-type": "application/octet-stream",
    "content-length": String(size), "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}
