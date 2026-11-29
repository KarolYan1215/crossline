import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { handleSourceFolderRequest, readJsonBody, sendJson, type SourceFolderHandlers } from "@crossline/codex";
import { verifyCapability } from "@crossline/codex/capability";
import { tFor, type Locale } from "@crossline/core";
import type { DeviceCodexAccount } from "./codex-account";

/**
 * A linked device's loopback server (docs/device-mode.md), on the port the supervisor would use, so the local web app's `/device` page
 * works unchanged: the folder routes (the folders are on this machine), the link itself, the speech model's status and one-time
 * download, and this computer's own Codex sign-in (`codex`: the installed copy's `/login` reads and starts it here as on the supervisor).
 * Everything else — every route that would run a model — answers `DEVICE_MODE`: there is no Codex here to run it.
 *
 * Every route but the status one checks the same capability token the supervisor does (signed by the web app with the shared secret),
 * so nothing else on the loopback can drive it.
 */
export type DeviceServerOptions = {
  port: number;
  host?: string;
  capabilitySecret: string | undefined;
  folders: SourceFolderHandlers;
  link: { handle: (method: string, pathname: string, workspaceId: string, body: Record<string, unknown> | undefined) => Promise<{ status: number; body: unknown } | undefined> };
  transcription: { status: () => Promise<unknown>; download: () => Promise<unknown> };
  /** A write on this computer's page, sent on to the hosted site (`device/forward.ts`); the body is the web app's, at most 40 MB as base64. */
  forward?: (workspaceId: string, body: Record<string, unknown> | undefined) => Promise<{ status: number; body: unknown }>;
  /** This computer's Codex sign-in: read, a ChatGPT sign-in and its cancel, and (for the pre-session bootstrap only) sign-out. */
  codex?: DeviceCodexAccount;
  /** A file this computer's page shows and its disk lacks, fetched from the hosted site (`device/files.ts`). */
  file?: (workspaceId: string, body: Record<string, unknown> | undefined) => Promise<{ status: number; body: unknown }>;
  /** The workspace's language, for the few answers this server words itself (docs/i18n.md). */
  locale?: (workspaceId: string) => Locale | undefined;
};

/**
 * The supervisor's sign-in routes, with the same answers as the full supervisor's (`packages/codex`). Only a ChatGPT sign-in is started
 * here (an API key goes through the device page's node login); sign-out only for the empty workspace — the installed copy's pre-session
 * bootstrap (「换一个 ChatGPT 账号」), never a signed-in request.
 */
async function handleCodexAccount(request: IncomingMessage, response: ServerResponse, pathname: string, workspaceId: string,
  codex: DeviceCodexAccount): Promise<boolean> {
  if (request.method === "GET" && pathname === "/v1/codex/account") { sendJson(response, 200, await codex.read()); return true; }
  if (request.method !== "POST" || !["/v1/codex/login", "/v1/codex/login/cancel", "/v1/codex/logout"].includes(pathname)) return false;
  if (pathname === "/v1/codex/logout" && workspaceId) return false;
  if (request.headers.origin) { sendJson(response, 403, { blocker: { code: "SYNC_REQUEST_FORBIDDEN", message: "Use the local Web API" } }); return true; }
  if (pathname === "/v1/codex/login") {
    const type = ((await readJsonBody(request).catch(() => undefined)) as { type?: unknown } | undefined)?.type;
    if (type !== undefined && type !== "chatgpt") return false;
    sendJson(response, 200, await codex.login());
    return true;
  }
  if (pathname === "/v1/codex/login/cancel") {
    const result = await codex.cancel();
    if (result) sendJson(response, 200, result);
    else sendJson(response, 409, { blocker: { code: "CODEX_LOGIN_NOT_PENDING", message: "No Codex login is pending" } });
    return true;
  }
  await codex.logout();
  sendJson(response, 200, { ok: true });
  return true;
}

export function startDeviceServer(options: DeviceServerOptions): Promise<{ server: Server; url: string; bootId: string; stop: () => Promise<void> }> {
  const host = options.host ?? "127.0.0.1";
  const bootId = randomUUID();
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", `http://${host}`).pathname;
    try {
      if (request.method === "GET" && pathname === "/v1/codex/status") { sendJson(response, 200, { state: "device", supervisorBootId: bootId }); return; }
      let workspaceId = "";
      if (options.capabilitySecret) {
        const verified = verifyCapability(request.headers["x-crossline-capability"] as string | undefined, options.capabilitySecret,
          { operation: `${request.method} ${pathname}`, supervisorBootId: bootId });
        if (!verified.ok) { sendJson(response, 401, { blocker: { code: verified.code, message: "Use the local Web API" } }); return; }
        workspaceId = verified.capability.workspaceId;
      }
      if (pathname.startsWith("/v1/sources/folders") && await handleSourceFolderRequest(request, response, pathname, workspaceId, options.folders)) return;
      if (pathname === "/v1/device/link" || pathname === "/v1/device/node" || pathname === "/v1/device/remote") {
        const method = request.method ?? "GET";
        if (method !== "GET" && request.headers.origin) { sendJson(response, 403, { blocker: { code: "SYNC_REQUEST_FORBIDDEN", message: "Use the local Web API" } }); return; }
        const answer = await options.link.handle(method, pathname, workspaceId, method === "GET" ? undefined : await readJsonBody(request).catch(() => undefined));
        if (answer) { sendJson(response, answer.status, answer.body); return; }
      }
      if (request.method === "POST" && pathname === "/v1/device/forward" && options.forward) {
        if (request.headers.origin) { sendJson(response, 403, { blocker: { code: "SYNC_REQUEST_FORBIDDEN", message: "Use the local Web API" } }); return; }
        const answer = await options.forward(workspaceId, await readJsonBody(request, 56 * 1024 * 1024).catch(() => undefined));
        sendJson(response, answer.status, answer.body);
        return;
      }
      if (options.codex && await handleCodexAccount(request, response, pathname, workspaceId, options.codex)) return;
      if (request.method === "POST" && pathname === "/v1/device/file" && options.file) {
        if (request.headers.origin) { sendJson(response, 403, { blocker: { code: "SYNC_REQUEST_FORBIDDEN", message: "Use the local Web API" } }); return; }
        const answer = await options.file(workspaceId, await readJsonBody(request).catch(() => undefined));
        sendJson(response, answer.status, answer.body);
        return;
      }
      if (request.method === "GET" && pathname === "/v1/transcription/status") { sendJson(response, 200, await options.transcription.status()); return; }
      if (request.method === "POST" && pathname === "/v1/transcription/download") {
        if (request.headers.origin) { sendJson(response, 403, { blocker: { code: "SYNC_REQUEST_FORBIDDEN", message: "Use the local Web API" } }); return; }
        sendJson(response, 200, await options.transcription.download());
        return;
      }
      sendJson(response, 404, { blocker: { code: "DEVICE_MODE", message: tFor(options.locale?.(workspaceId))("这台电脑是网页版账号的设备：模型工作在网页版进行。") } });
    } catch {
      sendJson(response, 500, { blocker: { code: "DEVICE_SERVER_FAILED", message: tFor(undefined)("没有完成这次操作") } });
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : options.port;
      resolve({ server, url: `http://${host}:${port}`, bootId, stop: () => new Promise((done) => server.close(() => done())) });
    });
  });
}
