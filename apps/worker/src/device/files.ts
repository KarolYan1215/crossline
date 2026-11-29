import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DEVICE_FILE_MAX_BYTES, deviceFileFolder, deviceFilePath } from "@crossline/core";

/**
 * Files follow the replica on demand (docs/device-mode.md 「文件」): a page on this computer asks for a file its copy of the ledger names
 * but its disk does not hold (a figure, a document, a task's material), and this worker, which alone holds the device token, fetches it
 * from the hosted site (`GET /api/device/file`) into the same place under this computer's data directory. The site answers from the
 * token's account, so its own workspace id is never needed; here the file goes under this computer's id of the same workspace.
 * Only the one site the device is linked to, only the kinds `deviceFilePath` allows.
 */
const pending = new Map<string, Promise<{ status: number; body: unknown }>>();

export async function fetchDeviceFile(input: { url: string; token: string | undefined; dataDir: string; workspaceId: string; request: unknown;
  fetch?: typeof fetch; label?: string }): Promise<{ status: number; body: unknown }> {
  const request = input.request as { kind?: unknown; path?: unknown; since?: unknown } | null | undefined;
  const asked = deviceFilePath(request?.kind, request?.path);
  if (!asked) return { status: 400, body: { blocker: { code: "DEVICE_FILE_INVALID", message: "file" } } };
  const root = path.resolve(input.dataDir, ...deviceFileFolder(asked.kind, input.workspaceId));
  const target = path.resolve(root, ...asked.segments);
  if (!target.startsWith(root + path.sep)) return { status: 400, body: { blocker: { code: "DEVICE_FILE_INVALID", message: "file" } } };
  // A copy here is kept unless the page says the site wrote the file again after it (`since`, ms: a rebuilt tutorial).
  const since = typeof request?.since === "number" && Number.isFinite(request.since) ? request.since : undefined;
  if (existsSync(target) && (since === undefined || statSync(target).mtimeMs >= since)) return { status: 200, body: { ok: true } };
  if (!input.token) return { status: 401, body: { blocker: { code: "DEVICE_TOKEN_UNREADABLE", message: "device token unreadable" } } };
  // Two pages asking for the same figure at once fetch it once.
  const running = pending.get(target);
  if (running) return running;
  const work = (async () => {
    const site = new URL("/api/device/file", input.url);
    site.searchParams.set("kind", asked.kind);
    site.searchParams.set("path", asked.path);
    let response: Response;
    try {
      response = await (input.fetch ?? fetch)(site, { signal: AbortSignal.timeout(120_000),
        headers: { authorization: `Bearer ${input.token}`, ...(input.label ? { "x-crossline-device": input.label } : {}) } });
    } catch {
      return { status: 502, body: { blocker: { code: "REPLICA_PRIMARY_UNREACHABLE", message: "site unreachable" } } };
    }
    if (!response.ok) return { status: response.status === 404 ? 404 : 502, body: { blocker: { code: `DEVICE_FILE_HTTP_${response.status}`, message: "file" } } };
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > DEVICE_FILE_MAX_BYTES) return { status: 413, body: { blocker: { code: "DEVICE_FILE_TOO_LARGE", message: "file" } } };
    // Written beside it and renamed, so a page never reads half a file.
    mkdirSync(path.dirname(target), { recursive: true });
    const part = `${target}.${randomUUID()}.part`;
    try { writeFileSync(part, bytes); renameSync(part, target); } finally { rmSync(part, { force: true }); }
    return { status: 200, body: { ok: true, bytes: bytes.length } };
  })();
  pending.set(target, work);
  try { return await work; } finally { pending.delete(target); }
}
