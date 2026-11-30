// i18n-exempt: the compute node's own words, shown by the standalone node program (bundled alone, without the catalogues; Chinese only)
import { createServer, type IncomingMessage, type Server } from "node:http";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { JsonLineRpcClient, type CodexRpcBoundary, type PoolMember } from "@crossline/codex";
import type { NodeShellLink } from "./task-sync";
import { codexVersionOf, IMAGE_FILE, IMAGE_MAX_BYTES, NODE_CAPACITY_MAX, NODE_PROTOCOL, parseFrame, underRoots, type NodeFrame } from "./protocol";

/**
 * The hosted worker's end of the compute node (docs/compute-node.md): the person's computers connect out to `wss://<site>/node` (Caddy
 * hands it to this port on loopback) with a device or node token, and while they are connected and ready that account's model runs are
 * spread over them and this server's own runtime (`members`, runtime-pool.ts). Nothing here starts on its own: a node is accepted only for
 * the workspace its token belongs to, once that account switched it on (`allowed`), and with no node connected every run stays on the
 * server exactly as before. Any account may pair its own computer (方案 C); a node is never given another account's work.
 *
 * A node is someone's computer, so nothing it says is believed where it matters: its model requests reach the gateway only on its own
 * workspace's route and only the two endpoints Codex calls (`gatewayWorkspace`), and their tokens are counted here from the gateway's
 * answer (`meter`), not from what the node's runtime reports. What a run answers is checked by the same validators as anywhere.
 *
 * Several nodes of one account work at once: a linked device and the standalone node, or two computers. Each is known by its kind and host
 * (`key`); the same computer reconnecting (after sleep) replaces its own earlier connection, never another's. A linked device ranks above
 * the standalone node (the owner: the device-mode computer is the stronger one); each says how many runs it takes at once (`capacity`).
 *
 * What a node asks of the server is held to the server's skill roots (`files`: a plugin's directory to mirror before installing it), its
 * image roots (`image`) and its model gateway (`gw`: a provider thread's request, given the key here). The runtime's lines pass through
 * unchanged.
 */
export type NodeRole = "device" | "standalone";
export type NodeEntry = { key: string; host: string; role: NodeRole; codex: string; capacity: number; state: "connected" | "ready" | "refused" | "offline";
  at: string; message?: string; shell?: boolean;
  /** Remote control from the phone is on there (its level is not 「关」). */
  remote?: boolean };
/** The account's nodes as the card shows them: the best state among them, the strongest ready one's host and Codex, and each node. */
export type NodeStatus = { state: "connected" | "ready" | "refused" | "offline"; host?: string; codex?: string; at: string; message?: string; nodes?: NodeEntry[] };

export type NodeHubOptions = {
  port: number;
  host?: string;
  /** The workspace a device token belongs to, if any. */
  authenticate: (token: string) => string | undefined;
  /** Whether this workspace may connect a node now (the runtime owner, switched on). */
  allowed: (workspaceId: string) => boolean;
  /** The server's directories a node may mirror for this workspace (the Crossline marketplace, the workspace's skill library). */
  roots: (workspaceId: string) => string[];
  /** Where the pictures a turn hands the model live on the server (the input box's typed copies, the data directory). */
  imageRoots?: (workspaceId: string) => string[];
  /** The server's model gateway origin (`http://127.0.0.1:<port>`), which a provider thread's `base_url` starts with. */
  gateway: () => string | undefined;
  /** The workspace a gateway path's route was made for (model-gateway.ts `workspaceOfPath`); a node may use only its own. */
  gatewayWorkspace?: (path: string) => string | undefined;
  /** Tokens the gateway's answer to a node's request spent, with the thread (the request's `prompt_cache_key`), Skill and model it named. */
  meter?: (workspaceId: string, request: { threadId?: string; skill?: string; model?: string }, usage: Record<string, unknown>) => void;
  /** The server runtime's Codex version: a node must run the same one. */
  serverCodex: () => string;
  /** Run once a node is connected, before any run is given to it (installs the Crossline plugin through the node's runtime). */
  prepare: (client: CodexRpcBoundary, workspaceId: string) => Promise<void>;
  onStatus?: (workspaceId: string, status: NodeStatus) => void;
  log?: (event: Record<string, unknown>) => void;
  now?: () => Date;
  /** Reading a directory to send (tests replace it). */
  readTree?: (dir: string) => Array<{ rel: string; data: Buffer }>;
  readFile?: (file: string) => Buffer;
  fetch?: typeof fetch;
  heartbeatMs?: number;
  /** A node silent this long (no pong) is let go; longer than one beat, so a pong late under load never drops a working node. */
  deadAfterMs?: number;
  /** What a computer with remote control on reports about its sessions (docs/plans/remote-control-1122.md), as it arrives. */
  onRemoteEvent?: (workspaceId: string, host: string, event: Record<string, unknown>) => void;
  /** A computer with remote control on came online (「电脑上线时通知我」, §8) or went away. */
  onRemoteChange?: (workspaceId: string, host: string, online: boolean) => void;
  /** 「核对」 (§7.3): the ledger's `remote.*` events of the last seven days for this computer, read only. */
  remoteLedger?: (workspaceId: string, host: string) => Array<{ type: string; at: string; nonce?: string; session?: string }>;
};

/** A computer of the account with remote control on: what it offers, and one request carried to it (remote.ts answers). */
export type NodeRemoteLink = { key: string; host: string; role: NodeRole; level: "remote" | "unattended"; phones: number; folders: boolean; transcribe: boolean; forms: boolean;
  call: (request: Record<string, unknown>, timeoutMs?: number) => Promise<unknown> };

/** A reader's browser on one of the account's computers: the operations of browser.ts, answered over its connection. */
export type NodeBrowserLink = { host: string; call: (request: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
  /** The computer keeps the sensitive profile items in its own secret store (`hello.vault`, browser.ts `NodeVault`). */
  vault?: boolean };

export type NodeHub = {
  /** A ready node of the account that runs a reader's browser (strongest kind first), or undefined. */
  browserFor: (workspaceId: string) => NodeBrowserLink | undefined;
  /** The account's ready nodes as runtime-pool members: strongest kind first. */
  members: (workspaceId: string) => PoolMember[];
  /** How many runs the account's ready nodes take at once, together (the model gate adds them to the account's share). */
  capacity: (workspaceId: string) => number;
  /** A ready node of the account whose person allowed the shell assistant on it (strongest kind first), or undefined. */
  shellFor: (workspaceId: string) => NodeShellLink | undefined;
  /** The account's connected computers with remote control on (strongest kind first); a phone picks one by host. */
  remoteFor: (workspaceId: string) => NodeRemoteLink[];
  /** The strongest ready node's runtime, or undefined. */
  clientFor: (workspaceId: string) => CodexRpcBoundary | undefined;
  status: (workspaceId: string) => NodeStatus | undefined;
  port: number;
  close: () => Promise<void>;
};

/**
 * What a shell run on this node must know about the computer it lands on (2026-11-04): Codex's own environment block names only the
 * shell (`powershell` for both 5.1 and 7), and a run on the owner's Windows laptop wrote `python3`, curl flags and `/data`. Concrete
 * substitutes, not just the platform's name: naming Windows alone is known not to stop bash (anthropics/claude-code#20118).
 */
export function nodeEnvironmentNote(hello: Pick<Extract<NodeFrame, { t: "hello" }>, "platform" | "python" | "node" | "ps">): string | undefined {
  if (hello.platform !== "win32") return undefined;
  const ps = typeof hello.ps === "string" && /^\d+(\.\d+)*$/.test(hello.ps) ? hello.ps : "";
  const legacy = !ps || ps.startsWith("5.");
  const node = typeof hello.node === "string" && /^[A-Za-z]:\\[^\n"`$]{1,200}$/.test(hello.node) ? hello.node : "";
  return [
    `This run executes on the person's Windows computer. Your commands run in ${legacy ? `Windows PowerShell ${ps || "5.1"}` : `PowerShell ${ps}`}, not bash.`,
    legacy ? "Chain commands with `;` (or `if ($?) { … }`); `&&` and `||` are parse errors here." : "",
    "`curl` and `wget` are aliases of Invoke-WebRequest: call `curl.exe` with curl flags, or use Invoke-WebRequest / Invoke-RestMethod; prefer your web_search and web_fetch tools for the web.",
    "There is no /data, /tmp or any Linux path: use your working directory and paths like C:\\…; `ls`, `cat` and `rm` are PowerShell aliases with different flags (use Get-ChildItem, Get-Content, Remove-Item).",
    hello.python === true ? "Python is installed (`python`, not `python3`)."
      : `${hello.python === false ? "Python is not installed: do not call python or python3" : "Python may be missing: check with `Get-Command python` before using it"}; install nothing, and write scripts in PowerShell${node ? ` or as JavaScript run with \`& "${node}" script.mjs\`` : ""}.`
  ].filter(Boolean).join(" ");
}

/** A shell thread (the assistant's: full access) started, resumed or forked here gets the note after its own instructions; structured runs are untouched. */
export function withNote(method: string, params: unknown, note: string | undefined): unknown {
  if (!note || (method !== "thread/start" && method !== "thread/resume" && method !== "thread/fork") || !params || typeof params !== "object") return params;
  const value = params as { sandbox?: unknown; developerInstructions?: unknown };
  if (value.sandbox !== "danger-full-access") return params;
  const own = typeof value.developerInstructions === "string" ? value.developerInstructions : "";
  return own.includes(note) ? params : { ...value, developerInstructions: own ? `${own}\n\n${note}` : note };
}

/** A node may mirror no more than this of one directory. */
export const MIRROR_MAX_FILES = 800;
export const MIRROR_MAX_BYTES = 40 * 1_048_576;
/** A node's rank by kind (its most runs at once is `NODE_CAPACITY_MAX`, protocol.ts). */
export const ROLE_PRIORITY: Record<NodeRole, number> = { device: 2, standalone: 1 };
/** Offline and refused nodes stay on the card this long, then leave it. */
const GONE_SHOWN_MS = 24 * 3_600_000;

type Connection = { socket: WebSocket; workspaceId: string; token: string; client?: JsonLineRpcClient; ready: boolean; heardAt: number;
  host: string; codex: string; role: NodeRole; capacity: number; key: string; browser: boolean; vault: boolean;
  shell?: { tasks: string; home: string; windows: boolean; ffmpeg?: boolean };
  /** Said to every shell run bound to this node (`nodeEnvironmentNote`). */
  note?: string | undefined;
  tasking: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>;
  remote?: { level: "remote" | "unattended"; phones: number; folders: boolean; transcribe: boolean; forms: boolean };
  remoting: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>;
  browsing: Map<number, { chunks: Buffer[]; resolve: (value: unknown) => void; reject: (error: Error) => void }> };
let browserIds = 0;
let taskIds = 0;
let remoteIds = 0;
/** A path a node names for its task directories or home: absolute on its own platform, short, no control characters. */
const nodeDir = (value: unknown, windows: boolean): string | undefined =>
  typeof value === "string" && value.length < 300 && !/[\0\r\n]/.test(value) && (windows ? path.win32 : path.posix).isAbsolute(value) ? value : undefined;

export async function createNodeHub(options: NodeHubOptions): Promise<NodeHub> {
  const log = options.log ?? (() => {});
  const now = options.now ?? (() => new Date());
  const fetchImpl = options.fetch ?? fetch;
  const readTree = options.readTree ?? readDirectory;
  /** Per workspace, the live connections by key. */
  const connections = new Map<string, Map<string, Connection>>();
  /** Per workspace, what each node (by key) last did. */
  const entries = new Map<string, Map<string, NodeEntry>>();
  const statuses = new Map<string, NodeStatus>();
  const groupOf = (workspaceId: string) => { let group = connections.get(workspaceId); if (!group) { group = new Map(); connections.set(workspaceId, group); } return group; };
  const isCurrent = (connection: Connection) => connections.get(connection.workspaceId)?.get(connection.key) === connection;
  const all = () => [...connections.values()].flatMap((group) => [...group.values()]);
  const ready = (workspaceId: string) => [...(connections.get(workspaceId)?.values() ?? [])].filter((connection) => connection.ready && connection.client)
    .sort((a, b) => ROLE_PRIORITY[b.role] - ROLE_PRIORITY[a.role] || b.capacity - a.capacity);

  /** One node's new state, and the account's status built again from all of them. */
  const setStatus = (workspaceId: string, entry: Omit<NodeEntry, "at">) => {
    const at = now().toISOString();
    const nodes = entries.get(workspaceId) ?? new Map<string, NodeEntry>();
    entries.set(workspaceId, nodes);
    nodes.set(entry.key, { ...entry, at });
    // A refusal at the door (switched off) is no node of its own: it leaves the card once a node is in.
    if (entry.key !== "?" && (entry.state === "connected" || entry.state === "ready")) nodes.delete("?");
    for (const [key, node] of nodes) if (node.state !== "ready" && node.state !== "connected" && now().getTime() - Date.parse(node.at) > GONE_SHOWN_MS) nodes.delete(key);
    const list = [...nodes.values()].sort((a, b) => ROLE_PRIORITY[b.role] - ROLE_PRIORITY[a.role] || b.at.localeCompare(a.at));
    const best = list.find((node) => node.state === "ready") ?? list.find((node) => node.state === "connected");
    const latest = entry.state === "ready" || entry.state === "connected" ? undefined : { ...entry, at };
    const shown = best ?? latest ?? list[0]!;
    const status: NodeStatus = { state: shown.state, at, ...(shown.host ? { host: shown.host } : {}), ...(shown.codex ? { codex: shown.codex } : {}),
      ...(shown.message ? { message: shown.message } : {}), nodes: list };
    statuses.set(workspaceId, status);
    try { options.onStatus?.(workspaceId, status); } catch { /* the record is a courtesy */ }
  };
  const entryOf = (connection: Connection, state: NodeEntry["state"], message?: string): Omit<NodeEntry, "at"> => ({ key: connection.key, host: connection.host,
    role: connection.role, codex: connection.codex, capacity: connection.capacity, state, ...(message ? { message } : {}), ...(connection.shell ? { shell: true } : {}), ...(connection.remote ? { remote: true } : {}) });
  const send = (socket: WebSocket, frame: NodeFrame) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame)); };

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1_048_576 });
  const server: Server = createServer((_request, response) => { response.writeHead(404).end(); });
  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const reject = (status: number, text: string) => { socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
    if (new URL(request.url ?? "/", "http://node").pathname !== "/node") { reject(404, "Not Found"); return; }
    const token = /^Bearer (\S+)$/.exec(request.headers.authorization ?? "")?.[1];
    const workspaceId = token ? options.authenticate(token) : undefined;
    if (!workspaceId) { reject(401, "Unauthorized"); return; }
    if (!options.allowed(workspaceId)) {
      setStatus(workspaceId, { key: "?", host: "", role: "device", codex: "", capacity: 0, state: "refused", message: "网页版没有开启「作为算力节点」" });
      reject(403, "Forbidden");
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => accept(ws, workspaceId, token!));
  });

  function accept(socket: WebSocket, workspaceId: string, token: string): void {
    const connection: Connection = { socket, workspaceId, token, ready: false, heardAt: Date.now(), host: "", codex: "", role: "device", capacity: 2, key: "",
      browser: false, vault: false, tasking: new Map(), browsing: new Map(), remoting: new Map() };
    const hello = setTimeout(() => socket.close(4001, "NODE_HELLO_MISSING"), 15_000);
    const pendingGw = new Map<number, AbortController>();
    socket.on("pong", () => { connection.heardAt = Date.now(); });
    socket.on("message", (raw) => {
      const frame = parseFrame(raw.toString());
      if (!frame) return;
      if (frame.t === "hello") { clearTimeout(hello); void greet(connection, frame); return; }
      if (!isCurrent(connection)) return;
      if (frame.t === "rpc") {
        try { connection.client?.receiveLine(frame.line); } catch (error) { log({ type: "node.bad_line", workspaceId, message: error instanceof Error ? error.message : "" }); }
        return;
      }
      if (frame.t === "files") { answerFiles(socket, workspaceId, frame.id, frame.dir); return; }
      if (frame.t === "image") { answerImage(socket, workspaceId, frame.id, frame.path); return; }
      if (frame.t === "gw") { void relay(socket, workspaceId, frame, pendingGw); return; }
      if (frame.t === "task-answer") {
        const pending = connection.tasking.get(frame.id);
        connection.tasking.delete(frame.id);
        if (frame.error) pending?.reject(new Error(frame.error)); else pending?.resolve(frame.result);
        return;
      }
      if (frame.t === "remote-answer") {
        const pending = connection.remoting.get(frame.id);
        connection.remoting.delete(frame.id);
        if (frame.error) pending?.reject(new Error(frame.error)); else pending?.resolve(frame.result);
        return;
      }
      if (frame.t === "remote-event") {
        if (connection.remote && frame.event && typeof frame.event === "object") { try { options.onRemoteEvent?.(workspaceId, connection.host, frame.event); } catch (error) { log({ type: "node.remote_event_failed", message: String(error).slice(0, 200) }); } }
        return;
      }
      if (frame.t === "remote-ledger") {
        let events: Array<{ type: string; at: string; nonce?: string; session?: string }> = [];
        try { events = connection.remote ? options.remoteLedger?.(workspaceId, connection.host) ?? [] : []; } catch { events = []; }
        send(socket, { t: "remote-ledger-answer", id: frame.id, events });
        return;
      }
      if (frame.t === "browser-chunk") { connection.browsing.get(frame.id)?.chunks.push(Buffer.from(frame.data, "base64")); return; }
      if (frame.t === "browser-answer") {
        const pending = connection.browsing.get(frame.id);
        connection.browsing.delete(frame.id);
        if (!pending) return;
        if (frame.error) { pending.reject(new Error(frame.error)); return; }
        const result = frame.result as { chunked?: boolean; contentType?: string } | null;
        pending.resolve(result && result.chunked ? { state: "ok", contentType: result.contentType ?? "", bytes: Buffer.concat(pending.chunks) } : result);
        return;
      }
    });
    socket.on("close", (code, reason) => {
      clearTimeout(hello);
      for (const controller of pendingGw.values()) controller.abort();
      for (const pending of connection.browsing.values()) pending.reject(new Error("NODE_DISCONNECTED"));
      connection.browsing.clear();
      for (const pending of connection.tasking.values()) pending.reject(new Error("NODE_DISCONNECTED"));
      connection.tasking.clear();
      for (const pending of connection.remoting.values()) pending.reject(new Error("NODE_DISCONNECTED"));
      connection.remoting.clear();
      if (!isCurrent(connection)) return;
      if (connection.remote) { try { options.onRemoteChange?.(workspaceId, connection.host, false); } catch { /* a courtesy */ } }
      connections.get(workspaceId)?.delete(connection.key);
      connection.client?.disconnect(new Error("CROSSLINE_NODE_DISCONNECTED"));
      setStatus(workspaceId, entryOf(connection, "offline", reason.toString() || String(code)));
      log({ type: "node.disconnected", workspaceId, host: connection.host, role: connection.role, code, reason: reason.toString() });
    });
    socket.on("error", () => { /* the close that follows says it */ });
  }

  async function greet(connection: Connection, hello: Extract<NodeFrame, { t: "hello" }>): Promise<void> {
    const { socket, workspaceId } = connection;
    connection.host = String(hello.host ?? "").slice(0, 60);
    connection.codex = codexVersionOf({ userAgent: hello.codex });
    connection.role = hello.role === "standalone" ? "standalone" : "device";
    connection.capacity = Math.max(1, Math.min(NODE_CAPACITY_MAX, Math.floor(Number(hello.capacity) || 4)));
    connection.key = `${connection.role}:${connection.host}`;
    connection.browser = hello.browser === true;
    connection.vault = connection.browser && hello.vault === true;
    const windows = hello.platform === "win32";
    const tasks = hello.shell === true ? nodeDir(hello.tasks, windows) : undefined;
    const home = hello.shell === true ? nodeDir(hello.home, windows) : undefined;
    if (tasks && home) connection.shell = { tasks, home, windows, ...(typeof hello.ffmpeg === "boolean" ? { ffmpeg: hello.ffmpeg } : {}) };
    connection.note = nodeEnvironmentNote(hello);
    const remote = hello.remote;
    if (remote && (remote.level === "remote" || remote.level === "unattended"))
      connection.remote = { level: remote.level, phones: Math.max(0, Math.min(50, Math.floor(Number(remote.phones) || 0))), folders: remote.folders === true, transcribe: remote.transcribe === true, forms: remote.forms === true };
    const server = codexVersionOf({ userAgent: options.serverCodex() });
    // The server's own runtime is not up yet (the worker just restarted and a node was quicker): come back in a moment, not in ten minutes.
    if (!server) { log({ type: "node.server_starting", workspaceId, host: connection.host }); socket.close(4006, "NODE_SERVER_STARTING"); return; }
    if (hello.protocol !== NODE_PROTOCOL) { refuse(connection, 4002, "NODE_PROTOCOL", `节点程序的版本（${hello.protocol}）与网页版（${NODE_PROTOCOL}）不同，请更新本机 Crossline`); return; }
    if (!connection.codex || connection.codex !== server) {
      refuse(connection, 4009, "NODE_CODEX_VERSION", `本机 Codex ${connection.codex || "未知"} 与服务器 ${server || "未知"} 不同，节点暂不接活`);
      return;
    }
    // The same computer coming back (after sleep, a restart) takes the place of its own earlier connection; other nodes are left alone.
    const group = groupOf(workspaceId);
    const previous = group.get(connection.key);
    group.set(connection.key, connection);
    if (previous) previous.socket.close(4000, "NODE_REPLACED");
    send(socket, { t: "welcome", workspaceId, roots: options.roots(workspaceId), ...(options.gateway() ? { gateway: options.gateway()! } : {}) });
    connection.client = new JsonLineRpcClient((line) => send(socket, { t: "rpc", line: line.replace(/\n$/, "") }));
    // Every shell thread on this computer is told what it runs on: the owner's pool and a guest's node mode both start threads through here.
    const raw = connection.client.request.bind(connection.client);
    connection.client.request = (method, params) => raw(method, withNote(method, params, connection.note));
    setStatus(workspaceId, entryOf(connection, "connected"));
    if (connection.remote) { try { options.onRemoteChange?.(workspaceId, connection.host, true); } catch { /* a courtesy */ } }
    log({ type: "node.connected", workspaceId, host: connection.host, role: connection.role, capacity: connection.capacity, codex: connection.codex });
    try {
      await options.prepare(connection.client, workspaceId);
      if (!isCurrent(connection)) return;
      connection.ready = true;
      setStatus(workspaceId, entryOf(connection, "ready"));
      log({ type: "node.ready", workspaceId, host: connection.host, role: connection.role });
    } catch (error) {
      // A preparation cut short by the connection closing is that close, already recorded as offline; only a live one was refused.
      if (!isCurrent(connection)) return;
      refuse(connection, 4010, "NODE_PREPARE_FAILED", `节点准备失败：${error instanceof Error ? error.message.slice(0, 120) : "未知错误"}`);
    }
  }

  function refuse(connection: Connection, code: number, reason: string, message: string): void {
    setStatus(connection.workspaceId, entryOf(connection, "refused", message));
    log({ type: "node.refused", workspaceId: connection.workspaceId, host: connection.host, reason, message });
    if (isCurrent(connection)) {
      connections.get(connection.workspaceId)?.delete(connection.key);
      connection.client?.disconnect(new Error("CROSSLINE_NODE_DISCONNECTED"));
    }
    connection.socket.close(code, reason);
  }

  function answerFiles(socket: WebSocket, workspaceId: string, id: number, dir: string): void {
    if (typeof dir !== "string" || !underRoots(dir, options.roots(workspaceId))) { send(socket, { t: "files-answer", id, error: "NODE_PATH_REFUSED" }); return; }
    try {
      const files = readTree(dir);
      if (files.length > MIRROR_MAX_FILES || files.reduce((sum, file) => sum + file.data.length, 0) > MIRROR_MAX_BYTES) {
        send(socket, { t: "files-answer", id, error: "NODE_MIRROR_TOO_LARGE" });
        return;
      }
      send(socket, { t: "files-answer", id, files: files.map((file) => ({ rel: file.rel, data: file.data.toString("base64") })) });
    } catch { send(socket, { t: "files-answer", id, error: "NODE_MIRROR_UNREADABLE" }); }
  }

  function answerImage(socket: WebSocket, workspaceId: string, id: number, file: string): void {
    if (typeof file !== "string" || !IMAGE_FILE.test(file) || !underRoots(file, options.imageRoots?.(workspaceId) ?? [])) {
      send(socket, { t: "image-answer", id, error: "NODE_PATH_REFUSED" });
      return;
    }
    try {
      const data = (options.readFile ?? readFileSync)(file);
      send(socket, data.length > IMAGE_MAX_BYTES ? { t: "image-answer", id, error: "NODE_IMAGE_TOO_LARGE" } : { t: "image-answer", id, data: data.toString("base64") });
    } catch { send(socket, { t: "image-answer", id, error: "NODE_IMAGE_UNREADABLE" }); }
  }

  /** A provider thread's request from the node, to this server's gateway (which adds the key); the answer streamed back. */
  async function relay(socket: WebSocket, workspaceId: string, frame: Extract<NodeFrame, { t: "gw" }>, pending: Map<number, AbortController>): Promise<void> {
    const gateway = options.gateway();
    if (!gateway || typeof frame.path !== "string") { send(socket, { t: "gw-end", id: frame.id, error: "NODE_GATEWAY_UNAVAILABLE" }); return; }
    // Only `/<route>/responses` (POST) and `/<route>/models` (GET) of this connection's own workspace: anything else is refused here.
    const endpoint = /^\/[a-f0-9]{32}\/(responses|models)$/.exec(frame.path)?.[1];
    const method = String(frame.method ?? "GET").toUpperCase();
    if (!endpoint || (endpoint === "responses" ? method !== "POST" : method !== "GET")
      || !options.gatewayWorkspace || options.gatewayWorkspace(frame.path) !== workspaceId) {
      log({ type: "node.gateway_refused", workspaceId, path: String(frame.path).slice(0, 80), method });
      send(socket, { t: "gw-end", id: frame.id, error: "NODE_GATEWAY_REFUSED" });
      return;
    }
    const body = frame.body ? Buffer.from(frame.body, "base64") : undefined;
    const named: { threadId?: string; skill?: string; model?: string } = {};
    if (endpoint === "responses" && body) {
      try {
        const parsed = JSON.parse(body.toString("utf8")) as { prompt_cache_key?: unknown; model?: unknown };
        if (typeof parsed.prompt_cache_key === "string") named.threadId = parsed.prompt_cache_key.slice(0, 80);
        if (typeof parsed.model === "string") named.model = parsed.model.slice(0, 80);
      } catch { /* the gateway answers a request that is not JSON */ }
      const skill = Object.entries(frame.headers ?? {}).find(([name]) => name.toLowerCase() === "x-crossline-skill")?.[1];
      if (typeof skill === "string") named.skill = skill.slice(0, 80);
    }
    const tap = endpoint === "responses" && options.meter ? usageTap((usage) => options.meter!(workspaceId, named, usage)) : undefined;
    const controller = new AbortController();
    pending.set(frame.id, controller);
    try {
      const headers = Object.fromEntries(Object.entries(frame.headers ?? {}).filter(([name]) => !/^(host|content-length|connection|transfer-encoding)$/i.test(name)));
      const response = await fetchImpl(gateway + frame.path, { method, headers, signal: controller.signal, ...(body ? { body } : {}) });
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, name) => { if (!/^(content-length|connection|transfer-encoding|content-encoding)$/i.test(name)) responseHeaders[name] = value; });
      send(socket, { t: "gw-head", id: frame.id, status: response.status, headers: responseHeaders });
      if (response.body) for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        tap?.(chunk);
        send(socket, { t: "gw-data", id: frame.id, data: Buffer.from(chunk).toString("base64") });
      }
      send(socket, { t: "gw-end", id: frame.id });
    } catch (error) {
      send(socket, { t: "gw-end", id: frame.id, error: error instanceof Error ? error.message.slice(0, 200) : "NODE_GATEWAY_FAILED" });
    } finally { pending.delete(frame.id); }
  }

  // A node that stops answering pings (a laptop asleep, a dropped network) is let go, so its runs fail over instead of hanging; one whose
  // account switched it off, or whose token was revoked or replaced (解除配对), is let go at the next beat.
  const heartbeat = setInterval(() => {
    for (const connection of all()) {
      if (options.authenticate(connection.token) !== connection.workspaceId) { refuse(connection, 4004, "NODE_TOKEN_REVOKED", "令牌已撤销或已换新"); continue; }
      if (!options.allowed(connection.workspaceId)) { refuse(connection, 4003, "NODE_SWITCHED_OFF", "网页版已关闭「作为算力节点」"); continue; }
      if (Date.now() - connection.heardAt > (options.deadAfterMs ?? 45_000)) { connection.socket.terminate(); continue; }
      try { connection.socket.ping(); } catch { /* terminated next round */ }
    }
  }, options.heartbeatMs ?? 15_000);
  heartbeat.unref();

  await new Promise<void>((resolve) => server.listen(options.port, options.host ?? "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    browserFor: (workspaceId) => {
      // A computer that holds the sensitive profile items is preferred: a form typed elsewhere would miss them.
      const connection = ready(workspaceId).find((item) => item.vault) ?? ready(workspaceId).find((item) => item.browser);
      if (!connection) return undefined;
      return { host: connection.host, ...(connection.vault ? { vault: true } : {}), call: (request, timeoutMs = 10 * 60_000) => new Promise<unknown>((resolve, reject) => {
        const id = ++browserIds;
        const timer = setTimeout(() => { connection.browsing.delete(id); reject(new Error("NODE_BROWSER_TIMEOUT")); }, timeoutMs);
        connection.browsing.set(id, { chunks: [], resolve: (value) => { clearTimeout(timer); resolve(value); }, reject: (error) => { clearTimeout(timer); reject(error); } });
        send(connection.socket, { t: "browser", id, request });
      }) };
    },
    members: (workspaceId) => ready(workspaceId).map((connection) => ({ id: connection.key, client: connection.client!, capacity: connection.capacity,
      priority: ROLE_PRIORITY[connection.role] })),
    capacity: (workspaceId) => ready(workspaceId).reduce((sum, connection) => sum + connection.capacity, 0),
    shellFor: (workspaceId) => {
      const connection = ready(workspaceId).find((item) => item.shell);
      if (!connection?.shell) return undefined;
      const { tasks, home, windows, ffmpeg } = connection.shell;
      return { key: connection.key, host: connection.host, client: connection.client!, tasksRoot: tasks, home, windows, ...(ffmpeg !== undefined ? { ffmpeg } : {}),
        connected: () => isCurrent(connection) && connection.socket.readyState === connection.socket.OPEN,
        task: (request, timeoutMs = 5 * 60_000) => new Promise<unknown>((resolve, reject) => {
          if (!isCurrent(connection)) { reject(new Error("NODE_DISCONNECTED")); return; }
          const id = ++taskIds;
          const timer = setTimeout(() => { connection.tasking.delete(id); reject(new Error("NODE_TASK_TIMEOUT")); }, timeoutMs);
          connection.tasking.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value); }, reject: (error) => { clearTimeout(timer); reject(error); } });
          send(connection.socket, { t: "task", id, request: request as Record<string, unknown> });
        }) };
    },
    remoteFor: (workspaceId) => [...(connections.get(workspaceId)?.values() ?? [])]
      .filter((connection) => connection.remote && connection.client && connection.socket.readyState === connection.socket.OPEN)
      .sort((a, b) => ROLE_PRIORITY[b.role] - ROLE_PRIORITY[a.role])
      .map((connection) => ({ key: connection.key, host: connection.host, role: connection.role, ...connection.remote!,
        call: (request: Record<string, unknown>, timeoutMs = 60_000) => new Promise<unknown>((resolve, reject) => {
          if (!isCurrent(connection)) { reject(new Error("NODE_DISCONNECTED")); return; }
          const id = ++remoteIds;
          const timer = setTimeout(() => { connection.remoting.delete(id); reject(new Error("NODE_REMOTE_TIMEOUT")); }, timeoutMs);
          connection.remoting.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value); }, reject: (error) => { clearTimeout(timer); reject(error); } });
          send(connection.socket, { t: "remote", id, request });
        }) })),
    clientFor: (workspaceId) => ready(workspaceId)[0]?.client,
    status: (workspaceId) => statuses.get(workspaceId),
    close: async () => {
      clearInterval(heartbeat);
      for (const connection of all()) connection.socket.close(1001, "NODE_HUB_CLOSING");
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

/**
 * Reads a Responses event stream as it passes and hands over each `response.completed` event's `usage` (the gateway's own count, after
 * the chat bridge translated it). A line split across chunks is joined; nothing is changed in the bytes relayed.
 */
export function usageTap(onUsage: (usage: Record<string, unknown>) => void): (chunk: Uint8Array) => void {
  const decoder = new TextDecoder();
  let buffer = "";
  return (chunk) => {
    buffer += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith("data:") || !line.includes("response.completed")) continue;
      try {
        const event = JSON.parse(line.slice(5).trim()) as { type?: unknown; response?: { usage?: unknown } };
        if (event.type === "response.completed" && event.response?.usage && typeof event.response.usage === "object") onUsage(event.response.usage as Record<string, unknown>);
      } catch { /* not an event this reads */ }
    }
    // A single line this long is no event of ours: dropped rather than held.
    if (buffer.length > 4_000_000) buffer = "";
  };
}

/** Every regular file under a directory, with its path relative to it (forward slashes); links are not followed. */
export function readDirectory(dir: string): Array<{ rel: string; data: Buffer }> {
  const out: Array<{ rel: string; data: Buffer }> = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && !lstatSync(full).isSymbolicLink()) {
        out.push({ rel: path.relative(dir, full).split(path.sep).join("/"), data: readFileSync(full) });
        if (out.length > MIRROR_MAX_FILES) return;
      }
    }
  };
  walk(dir);
  return out;
}
