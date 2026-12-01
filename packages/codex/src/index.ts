import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { closeSync, existsSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readCostSignal } from "./cost";
import { accountModels } from "./model-catalog";
import { providerRoutingFor } from "./providers";
import { createRuntimePool, type PoolMember, type RuntimePool } from "./runtime-pool";
import { verifyCapability } from "./capability";
import { currentUsageWorkspace, enterUsageWorkspace } from "./usage";
import { runLocale } from "./style";
import { CALENDAR_APPS, calendarAppStatuses, skillBase, tFor, type CostSignal } from "@crossline/core";
import { createRuntimeRegistry, type RuntimeRegistry, type RuntimeSidecar } from "./runtime-registry";
export * from "./skill-runner";
export * from "./model-gate";
export * from "./style";
export * from "./usage";
export * from "./analysis";
export * from "./cost";
export * from "./model-policy";
export * from "./model-catalog";
export * from "./capability";
export * from "./agent-mode";
export * from "./runtime-pool";
export * from "./runtime-registry";
export * from "./prices";
export * from "./providers";
export * from "./model-gateway";
export * from "./undici-guard";

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;

export class JsonLineRpcClient {
  #nextId = 1;
  readonly #writeLine: (line: string) => void;
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  readonly #notificationHandlers = new Set<(message: Record<string, unknown>) => void>();
  #disconnectError: Error | undefined;
  #serverRequestHandler: ((method: string, params: unknown) => unknown | Promise<unknown>) | undefined;

  constructor(writeLine: (line: string) => void) {
    this.#writeLine = writeLine;
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.#disconnectError) return Promise.reject(this.#disconnectError);
    const id = this.#nextId++;
    const promise = new Promise<unknown>((resolve, reject) => this.#pending.set(id, { resolve, reject }));
    this.#writeLine(`${JSON.stringify({ id, method, params })}\n`);
    return promise;
  }

  notify(method: string, params?: unknown): void {
    this.#writeLine(`${JSON.stringify(params === undefined ? { method } : { method, params })}\n`);
  }

  /**
   * Answers the runtime's own requests (approvals, permission asks, elicitations). They carry an `id` and a `method`, which is what tells
   * them from a response to ours. Until a handler is set, or if it throws, the runtime gets an error back rather than silence: a run
   * waiting on an approval nobody answers would otherwise sit there until its timeout.
   */
  onServerRequest(handler: (method: string, params: unknown) => unknown | Promise<unknown>): () => void {
    this.#serverRequestHandler = handler;
    return () => { if (this.#serverRequestHandler === handler) this.#serverRequestHandler = undefined; };
  }

  async #answerServerRequest(id: unknown, method: string, params: unknown): Promise<void> {
    try {
      if (!this.#serverRequestHandler) throw new Error("no handler for server requests");
      const result = await this.#serverRequestHandler(method, params);
      this.#writeLine(`${JSON.stringify({ id, result: result ?? {} })}
`);
    } catch (error) {
      this.#writeLine(`${JSON.stringify({ id, error: { code: -32601, message: error instanceof Error ? error.message : "request refused" } })}
`);
    }
  }

  onNotification(handler: (message: Record<string, unknown>) => void): () => void {
    this.#notificationHandlers.add(handler);
    return () => this.#notificationHandlers.delete(handler);
  }

  disconnect(error: Error): void {
    if (this.#disconnectError) return;
    this.#disconnectError = error;
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    for (const handler of this.#notificationHandlers) handler({ method: "crossline/runtimeDisconnected" });
  }

  receiveLine(line: string): void {
    const message = JSON.parse(line) as Record<string, unknown>;
    // The method check comes first: a request from the runtime has an id of its own, which can equal one of ours still in flight.
    if (message.id !== undefined && typeof message.method === "string") { void this.#answerServerRequest(message.id, message.method, message.params); return; }
    if (typeof message.id === "number") {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
      else pending.resolve(message.result);
      return;
    }
    for (const handler of this.#notificationHandlers) handler(message);
  }
}

export const CODEX_BASELINE_COMMIT = "3d86e43b075adeba2193ec5c22ac92f55afd82e6";
export const CODEX_GENERATED_PROTOCOL_SHA256 = "d2e1a9b1bd32c5fefd035790a2ffe6a4b448c864130b2bc521cdc4f5d19ca3cc";
/**
 * The debug build the resident app runs from `vendor/codex/codex-rs/target/debug/codex.exe`. A debug build embeds the absolute source
 * path, so the hash depends on where it was built: this one (rust-v0.163.0 plus the fork's `~/.codex` isolation, built 2026-11-01)
 * was built in the worktree `modest-nightingale-ea278c` (branch `fix/fork-codex-home-isolation-main`) and is copied to the root path. It also names the runtime in provider conformance
 * records (`RUNTIME_VERSION`), which go stale when it changes.
 */
export const CODEX_FORK_BINARY_SHA256 = "e4c4529140304f07d74e262a2dee7eae1cacefe875b640b4cc19c0819fa97df0";
/**
 * The release build of the pinned source that the installers ship (docs/local-installer.md, Codex 的 Release 构建; the 「Crossline 节点」
 * installer, docs/compute-node.md): rust-v0.172.0 plus the fork's two Windows fixes, built 2026-11-28 (docs/codex-upgrade-0.172.md).
 */
export const CODEX_RELEASE_BINARY_SHA256 = "6b1773095c4a4f8ffb78411d7f2dcad8485201109e196d7f4abd13916a05e46b";
/**
 * The Linux server of the hosted beta (docs/beta-launch.md §10): upstream's own release of the same tag, rust-v0.172.0
 * (`codex-x86_64-unknown-linux-musl.tar.gz`, asset digest a2342a8f… checked on download 2026-11-28). The fork's only changes are
 * Windows-only (the migration fix and the `~/.codex` isolation).
 */
export const CODEX_LINUX_RELEASE_BINARY_SHA256 = "ad83b94c093f0cdd8176a6bc8005a461bdf23a759863e157d40f562b8a9d664d";
/**
 * The previous pins' binaries (rust-v0.155.0, and the root's 0.163.0 debug build without the `~/.codex` isolation), still accepted while each place that runs one is moved to 0.163.0
 * (docs/codex-upgrade-0.163.md 「留给人做的事」): the Linux release on the hosted server until /srv/crossline/codex is replaced. The protocol
 * the worker speaks works with both. Remove an entry once nothing runs it.
 */
// The second entry is the rust-v0.155.0 release build an installed copy from before 2026-10-23 still ships; the third is the root's
// rust-v0.163.0 debug build before the `~/.codex` isolation (2026-10-20), accepted until the root's copy is replaced.
export const CODEX_PREVIOUS_BINARY_SHA256: readonly string[] = ["660e159a49e823ac8e5986cb238f73158ce4b957d40d9292f8de90862644b501",
  "ce19ac66ee6204888bf6318f0ae1b02f83b35f512ca5144f1e8bf42b9f7b11b9",
  "e6300d7fd03c53a11a746e49f12706c313a04eaedb4541f1857799d9551617ac",
  // rust-v0.163.0's release build (2026-10-23), which the installed copies and compute nodes ship until they are updated.
  "a28abf32699e994bbbbea94f5dd5e9b1615ba9bde1cf6922a275aa23cce9ec8a"];

export function codexProcessEnvironment(
  base: NodeJS.ProcessEnv = process.env,
  localAppData = base.LOCALAPPDATA
): NodeJS.ProcessEnv {
  // An installed copy (docs/local-installer.md) points CROSSLINE_STATE_DIR at its own folder, so on a machine that also runs a
  // checkout's resident app the two never share a Codex login, its memories or guest homes.
  const stateDir = base.CROSSLINE_STATE_DIR?.trim();
  let crosslineHome: string;
  // A Linux server's state folder is a POSIX path (the hosted beta, docs/beta-launch.md §10); a Windows one keeps Windows rules.
  if (stateDir) crosslineHome = (/^[A-Za-z]:[\\/]|\\/.test(stateDir) ? path.win32 : path.posix).join(stateDir, "codex-home");
  else {
    if (!localAppData) throw new Error("LOCALAPPDATA_UNAVAILABLE");
    const isPackagedRedirect = /\\packages\\[^\\]+\\localcache\\local$/i.test(localAppData);
    const durableLocalAppData = isPackagedRedirect && base.USERPROFILE
      ? path.win32.join(base.USERPROFILE, "AppData", "Local")
      : localAppData;
    crosslineHome = path.win32.join(durableLocalAppData, "Crossline", "codex-home");
  }
  const env: NodeJS.ProcessEnv = { ...base, CODEX_HOME: crosslineHome, CROSSLINE_CODEX_HOME: crosslineHome };
  delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE;
  return env;
}

function fileSha256(file: string): string {
  const hash = createHash("sha256");
  const handle = openSync(file, "r");
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let size: number;
    while ((size = readSync(handle, chunk, 0, chunk.length, null)) > 0) hash.update(chunk.subarray(0, size));
    return hash.digest("hex");
  } finally { closeSync(handle); }
}

// The runtime is built from the pinned fork in this checkout. PATH can contain both the official npm
// shim and Codex Desktop; neither proves the source of the child the worker owns.
export function resolveCodexCommand(
  env: NodeJS.ProcessEnv = process.env,
  exists: (file: string) => boolean = existsSync,
  platform: string = process.platform,
  sha256: (file: string) => string = fileSha256
): { command: string; args: string[] } {
  const fork = path.resolve(import.meta.dirname, "../../../vendor/codex/codex-rs/target/debug",
    platform === "win32" ? "codex.exe" : "codex");
  const executable = env.CROSSLINE_CODEX_PATH ?? fork;
  // The platform's own path rules, as in `webResearchBlocker`: a Windows path is absolute on Windows whatever the host checking it.
  const rules = platform === "win32" ? path.win32 : path.posix;
  if (!rules.isAbsolute(executable) || !exists(executable)) throw new Error("CODEX_FORK_BINARY_NOT_FOUND");
  const hash = sha256(executable);
  if (hash !== CODEX_FORK_BINARY_SHA256 && hash !== CODEX_RELEASE_BINARY_SHA256 && hash !== CODEX_LINUX_RELEASE_BINARY_SHA256
    && !CODEX_PREVIOUS_BINARY_SHA256.includes(hash)) throw new Error("CODEX_FORK_BINARY_MISMATCH");
  return { command: executable, args: [] };
}

/**
 * Web research runs through the runtime's code-mode host, a second program it starts from beside its own
 * executable. A fork built without it answers every search with "failed to spawn code-mode host", which a model
 * then reports as "the research tool is unavailable" and returns an empty report, so the cause never reached
 * the person. Checked up front, the answer names the file and where it goes.
 */
export function webResearchBlocker(
  env: NodeJS.ProcessEnv = process.env,
  exists: (file: string) => boolean = existsSync,
  platform: string = process.platform
): { code: string; message: string } | undefined {
  const executable = env.CROSSLINE_CODEX_PATH ?? path.resolve(import.meta.dirname, "../../../vendor/codex/codex-rs/target/debug",
    platform === "win32" ? "codex.exe" : "codex");
  // The platform's own path rules, not the host's: a Windows path checked on Linux has no "/" to split on.
  const p = platform === "win32" ? path.win32 : path.posix;
  const host = p.join(p.dirname(executable), platform === "win32" ? "codex-code-mode-host.exe" : "codex-code-mode-host");
  if (exists(host)) return undefined;
  return { code: "WEB_RESEARCH_HOST_MISSING",
    message: tFor(runLocale(undefined, currentUsageWorkspace()))("联网查证需要 {{host}}，但它不在那里，网页搜索无法启动。把已安装 Codex 应用 bin 目录里的 codex-code-mode-host.exe 复制到这个位置，或在 vendor/codex 里构建 codex-code-mode-host。", { host }) };
}

/**
 * The app-server as raw JSON lines, for a compute node (apps/worker/src/node/agent.ts), which relays most lines to the hosted worker
 * unread instead of answering them itself. Same binary, same environment as `startCodexAppServer`.
 */
export function spawnAppServerLines(codexHome?: string, flags: string[] = []): { write: (line: string) => void; onLine: (handler: (line: string) => void) => void;
  onExit: (handler: () => void) => void; stop: () => void } {
  const env = { ...codexProcessEnvironment(), ...(codexHome ? { CODEX_HOME: codexHome, CROSSLINE_CODEX_HOME: codexHome } : {}) };
  mkdirSync(env.CODEX_HOME!, { recursive: true });
  const codex = resolveCodexCommand(env);
  const child = spawn(codex.command, [...codex.args, ...flags, "app-server", "--listen", "stdio://", "--strict-config"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env });
  const lines = createInterface({ input: child.stdout });
  child.stderr.resume();
  const exits = new Set<() => void>();
  let ended = false;
  const finish = () => { if (ended) return; ended = true; for (const handler of exits) handler(); };
  child.once("error", finish);
  child.once("exit", finish);
  return {
    write: (line) => { if (!ended) child.stdin.write(line.endsWith("\n") ? line : `${line}\n`); },
    onLine: (handler) => { lines.on("line", handler); },
    onExit: (handler) => { exits.add(handler); },
    stop: () => { lines.close(); child.kill(); }
  };
}

/**
 * On Windows the runtime is launched preferring Codex's MXC sandbox (docs/plans/harness-1125.md §9, the owner's decision of 2026-11-25):
 * `windowsSandbox/readiness` reports the selection the process was launched with, not a thread's, so the owner's shell can only see
 * whether MXC is there when the runtime itself prefers it. Where MXC is unavailable the runtime keeps its configured backend.
 */
export function appServerLaunchFlags(platform: string = process.platform): string[] {
  return platform === "win32" ? ["-c", "features.prefer_mxc=true"] : [];
}

/** A guest runtime's `oom_score_adj` (Linux): above the owner's runtime and the worker (0), below Chromium's renderers (300). */
export const GUEST_OOM_SCORE_ADJ = 200;

export async function startCodexAppServer(codexHome?: string): Promise<{
  client: JsonLineRpcClient;
  process: ChildProcessWithoutNullStreams;
  forkVerified: true;
  initializeResult: unknown;
  onExit: (handler: () => void) => () => void;
  stop: () => void;
}> {
  // A guest account's runtime runs in its own home (runtime-registry.ts): its own auth.json and memories, never the owner's.
  const env = { ...codexProcessEnvironment(), ...(codexHome ? { CODEX_HOME: codexHome, CROSSLINE_CODEX_HOME: codexHome } : {}) };
  mkdirSync(env.CODEX_HOME!, { recursive: true });
  const codex = resolveCodexCommand(env);
  const child = spawn(codex.command, [...codex.args, ...appServerLaunchFlags(), "app-server", "--listen", "stdio://", "--strict-config"], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env
  });
  // Under a container's ceiling the kernel kills by this score: a guest's runtime (and the plugin servers it starts, which inherit it) goes
  // before the owner's runtime and the worker itself, whose loss restarts everything (2026-10-23). Raising one's own child needs no privilege.
  if (codexHome && process.platform === "linux" && child.pid) {
    try { writeFileSync(`/proc/${child.pid}/oom_score_adj`, String(GUEST_OOM_SCORE_ADJ)); } catch { /* best effort */ }
  }
  const client = new JsonLineRpcClient((line) => child.stdin.write(line));
  const lines = createInterface({ input: child.stdout });
  const exitHandlers = new Set<() => void>();
  let stopped = false;
  let exited = false;
  const observeExit = () => {
    if (exited) return;
    exited = true;
    client.disconnect(new Error("CODEX_APP_SERVER_EXITED"));
    if (!stopped) for (const handler of exitHandlers) handler();
  };
  lines.on("line", (line) => client.receiveLine(line));
  child.stderr.resume();
  child.once("error", observeExit);
  child.once("exit", observeExit);
  const initializeResult = await client.request("initialize", {
    clientInfo: { name: "crossline", title: "Crossline", version: "0.1.0" },
    capabilities: { experimentalApi: true, requestAttestation: false }
  });
  client.notify("initialized");
  return {
    client,
    process: child,
    forkVerified: true as const,
    initializeResult,
    onExit: (handler) => {
      exitHandlers.add(handler);
      return () => exitHandlers.delete(handler);
    },
    stop: () => {
      stopped = true;
      client.disconnect(new Error("CODEX_APP_SERVER_STOPPED"));
      lines.close();
      child.kill();
    }
  };
}

export type CodexRpcBoundary = Pick<JsonLineRpcClient, "request" | "onNotification"> & Partial<Pick<JsonLineRpcClient, "onServerRequest">>;

type CodexSidecar = {
  client: CodexRpcBoundary;
  initializeResult: unknown;
  forkVerified?: true;
  onExit: (handler: () => void) => () => void;
  stop: () => void;
};

type SafeCodexBlocker = { code: string; message: string };

type LoginStatus = {
  loginId: string;
  state: "pending" | "completed" | "failed" | "canceled";
  /** A device-code login's one-time code and the page it is entered on; the browser sign-in has neither. */
  type?: "chatgpt" | "chatgptDeviceCode";
  userCode?: string;
  verificationUrl?: string;
  startedAt: string;
  updatedAt: string;
  blocker?: SafeCodexBlocker;
};

export type CodexSupervisorStatus = {
  state: "ready" | "blocked";
  login: LoginStatus | null;
  accountRevision: number;
  blocker?: SafeCodexBlocker;
  plugin: { name: string; requiredSkills: string[]; discoveredSkills: string[]; state: "installed" | "blocked" } | null;
  contract: {
    runtimeVersion: string;
    sourceBaseline: string;
    generatedProtocolSha256: string;
    contractTestResult: "passed";
    relationStatus: "verified" | "unverified";
  };
  /** Regenerated every boot — never itself capability-gated, since a caller needs this to sign a
   * capability's `supervisorBootId` claim in the first place. See `capability.ts`. */
  supervisorBootId: string;
};

export type CodexSupervisor = {
  url: string;
  /** The current cost reading for a workspace (the owner's when omitted), or an explicit unavailable — never an assumed zero. */
  readCostSignal: (workspaceId?: string) => Promise<CostSignal>;
  /** The owner's runtime: the machine's own Codex, which the owner's workspace keeps. */
  client: CodexRpcBoundary;
  /** The runtime serving a workspace, if it is running; a guest's starts through `runtimes.client`. */
  clientFor: (workspaceId: string) => CodexRpcBoundary | undefined;
  runtimes?: RuntimeRegistry;
  /** The owner runtime's `userAgent` ("crossline/0.163.0 (…)"): a compute node must run the same Codex. */
  runtimeVersion: string;
  /** The owner's runs spread over this runtime and the compute nodes, when `nodes` was given: its `load` says what runs where. */
  ownerPool?: RuntimePool;
  /** Runs in flight per runtime for any account's pool (`server` for this process's runtime, else the node's key). */
  loadFor: (workspaceId: string) => Record<string, number>;
  stop: () => Promise<void>;
};

export type LocalPluginContract = {
  name: string;
  marketplacePath: string;
  cwd: string;
  requiredSkills: string[];
  /**
   * Other plugins of the same marketplace installed beside it, none of them required: the owner's own `crossline-personal` (the weekly
   * drill, moved out of the built-in plugin on 2026-11-27). One that does not install (an older copy of the marketplace) is skipped.
   */
  extraPlugins?: string[];
};

export async function installLocalPlugin(client: CodexRpcBoundary, plugin: LocalPluginContract): Promise<string[]> {
  try {
    await client.request("plugin/install", { marketplacePath: plugin.marketplacePath, pluginName: plugin.name });
  } catch { throw new Error("CODEX_PLUGIN_INSTALL_FAILED"); }
  for (const name of plugin.extraPlugins ?? []) {
    await client.request("plugin/install", { marketplacePath: plugin.marketplacePath, pluginName: name }).catch(() => undefined);
  }
  let listed: unknown;
  try { listed = await client.request("skills/list", { cwds: [plugin.cwd], forceReload: true }); }
  catch { throw new Error("CODEX_SKILL_LIST_FAILED"); }
  const entries = record(listed)?.data;
  if (!Array.isArray(entries)) throw new Error("CODEX_SKILL_LIST_FAILED");
  const names = new Set(entries.flatMap((entry) => {
    const skills = record(entry)?.skills;
    return Array.isArray(skills) ? skills.map((skill) => record(skill)?.name).filter((name): name is string => typeof name === "string") : [];
  }));
  return [...names].sort();
}

export type SourceFolderHandlers = NonNullable<Parameters<typeof startCodexSupervisor>[0]>["sourceFolders"] & object;

/**
 * The authorized-folder routes under `/v1/sources/folders` (docs/onboarding-v3.md 「文件夹授权」), answered for the caller's workspace.
 * Shared by the supervisor and by a linked device's small server (docs/device-mode.md), which keeps folders on the machine they are on.
 * Returns false when the path is not one of these routes.
 */
export async function handleSourceFolderRequest(request: IncomingMessage, response: ServerResponse, pathname: string, callerWorkspaceId: string,
  folders: SourceFolderHandlers): Promise<boolean> {
  const say = (key: string) => tFor(runLocale(undefined, callerWorkspaceId || undefined))(key);
  if (request.headers.origin || (request.method !== "DELETE" && !request.headers["content-type"]?.startsWith("application/json"))) {
    sendJson(response, 403, { blocker: { code: "SYNC_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
    return true;
  }
  const one = /^\/v1\/sources\/folders\/([A-Za-z0-9-]{1,40})(\/lines|\/exclusions|\/purge)?$/.exec(pathname);
  const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length <= 300).slice(0, 500) : [];
  try {
    // A folder picked in the browser, screened by the model before it goes up (any account: it reads names only, nothing on this machine).
    if (request.method === "POST" && pathname === "/v1/sources/folders/screen") {
      const body = await readJsonBody(request).catch(() => undefined) as { folder?: unknown; files?: unknown; limit?: unknown } | undefined;
      const files = Array.isArray(body?.files) ? body.files.filter((file): file is { path: string; size: number; modified: number } => Boolean(file) && typeof file.path === "string"
        && file.path.length <= 500 && typeof file.size === "number" && typeof file.modified === "number").slice(0, 1000) : [];
      if (!folders.screen || !files.length) { sendJson(response, 400, { blocker: { code: "FOLDER_SCREEN_INVALID", message: say("需要文件列表") } }); return true; }
      sendJson(response, 200, await folders.screen(callerWorkspaceId, String(body?.folder ?? "").slice(0, 200), files, Math.min(1000, Math.max(1, Number(body?.limit) || 60))));
      return true;
    }
    if (request.method === "POST" && (pathname === "/v1/sources/folders/preview" || pathname === "/v1/sources/folders")) {
      const body = await readJsonBody(request).catch(() => undefined) as { path?: unknown; exclude?: unknown; include?: unknown; names?: unknown } | undefined;
      if (typeof body?.path !== "string" || !body.path.trim() || body.path.length > 1000) {
        sendJson(response, 400, { blocker: { code: "FOLDER_PATH_REQUIRED", message: say("需要文件夹路径") } });
        return true;
      }
      sendJson(response, 200, await (pathname.endsWith("/preview") ? folders.preview(callerWorkspaceId, body.path, strings(body.names))
        : folders.add(callerWorkspaceId, body.path, { exclude: strings(body.exclude), include: strings(body.include), names: strings(body.names) })));
      return true;
    }
    if (request.method === "DELETE" && one && (!one[2] || one[2] === "/purge")) { sendJson(response, 200, await folders.remove(callerWorkspaceId, one[1]!, one[2] === "/purge")); return true; }
    if (request.method === "POST" && one?.[2] === "/exclusions") {
      const body = await readJsonBody(request).catch(() => undefined) as { exclude?: unknown; include?: unknown; names?: unknown } | undefined;
      if (!Array.isArray(body?.exclude) || !Array.isArray(body?.include)) { sendJson(response, 400, { blocker: { code: "FOLDER_RULES_REQUIRED", message: say("需要 exclude 与 include 数组") } }); return true; }
      sendJson(response, 200, await folders.setRules(callerWorkspaceId, one[1]!, { exclude: strings(body.exclude), include: strings(body.include), names: strings(body.names) }));
      return true;
    }
    if (request.method === "POST" && one?.[2] === "/lines") {
      const body = await readJsonBody(request).catch(() => undefined) as { lines?: unknown } | undefined;
      const lines = Array.isArray(body?.lines) ? body.lines.filter((line): line is string => typeof line === "string" && line.length <= 80) : undefined;
      if (!lines) { sendJson(response, 400, { blocker: { code: "FOLDER_LINES_REQUIRED", message: say("需要 lines 数组") } }); return true; }
      sendJson(response, 200, await folders.setLines(callerWorkspaceId, one[1]!, lines));
      return true;
    }
  } catch { sendJson(response, 502, { blocker: { code: "FOLDER_FAILED", message: say("文件夹操作没有完成") } }); return true; }
  return false;
}

/** Reads a small JSON body. Capped because this listener is reachable by anything on the loopback. */
export async function readJsonBody(request: IncomingMessage, maxBytes = 64_000): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) return undefined;
    chunks.push(chunk as Buffer);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch { return undefined; }
}

export function sendJson(response: ServerResponse, statusCode: number, value: unknown): void {
  response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

/**
 * For a run that can take minutes. The caller's fetch gives up when nothing has arrived for five minutes, and a
 * Skill is allowed ten, so the status line goes out at once and a space follows every twenty seconds to keep the
 * body alive; JSON ignores leading whitespace. Every outcome this route can have is already a typed result in the
 * body (`blocked` carries its code), so the status is 200 either way, and a throw becomes one more blocked result
 * instead of a second set of headers.
 */
async function sendJsonWhenReady(response: ServerResponse, work: () => Promise<unknown>): Promise<void> {
  response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  const beat = setInterval(() => { if (!response.writableEnded) response.write(" "); }, 20_000);
  try { response.end(JSON.stringify(await work())); }
  catch { response.end(JSON.stringify({ state: "blocked", code: "SUPERVISOR_RUN_FAILED", message: tFor(runLocale(undefined, currentUsageWorkspace()))("这次运行没有完成，可以重试。") })); }
  finally { clearInterval(beat); }
}

function runtimeVersion(initializeResult: unknown): string {
  const result = record(initializeResult);
  return typeof result?.userAgent === "string" ? result.userAgent : "unknown";
}

function loginStartResult(value: unknown): { type: "chatgpt"; loginId: string; authUrl: string } {
  const result = record(value);
  if (result?.type !== "chatgpt" || typeof result.loginId !== "string" || typeof result.authUrl !== "string") {
    throw new Error("CODEX_LOGIN_RESPONSE_INVALID");
  }
  return { type: "chatgpt", loginId: result.loginId, authUrl: result.authUrl };
}

function deviceLoginStartResult(value: unknown): { type: "chatgptDeviceCode"; loginId: string; verificationUrl: string; userCode: string } {
  const result = record(value);
  if (typeof result?.loginId !== "string" || typeof result.verificationUrl !== "string" || typeof result.userCode !== "string") {
    throw new Error("CODEX_LOGIN_RESPONSE_INVALID");
  }
  return { type: "chatgptDeviceCode", loginId: result.loginId, verificationUrl: result.verificationUrl, userCode: result.userCode };
}

export async function startCodexSupervisor(options: {
  host?: "127.0.0.1";
  port?: number;
  sidecarFactory?: () => Promise<CodexSidecar>;
  analyzeCapture?: (client: CodexRpcBoundary, id: string, signal: AbortSignal, workspaceId: string) => Promise<unknown>;
  /** The tick's classification of new captures, run now. The web app calls it right after a capture is written. */
  autoAnalyzeCaptures?: (workspaceId: string) => Promise<unknown>;
  /** Works backwards from approved milestones due soon (see `milestonesAwaitingBackplan`); answered at once. */
  autoBackplanGoals?: (workspaceId: string) => Promise<unknown>;
  /** Step planning, replans asked for, and progress reports, run now (the person just asked for one); answered at once. */
  runTaskPass?: (workspaceId: string) => Promise<unknown>;
  /** Splits adopted long-term goals that have no attributes yet (once per goal), run now instead of at the next tick; answered at once. */
  splitGoals?: (workspaceId: string) => Promise<unknown>;
  /**
   * One turn of the one input box (docs/one-input.md): the person's text, the web's snapshot and context pack in; the reply, proposed
   * actions and question back out. Nothing is written but the conversation's thread id.
   */
  conciergeTurn?: (workspaceId: string, request: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
  /** The person withdrew one exchange of 小帮手 (2026-11-30): the conversation's thread is told with `thread/inject_items`; `{told}`. */
  conciergeWithdrawn?: (client: CodexRpcBoundary | undefined, workspaceId: string, request: { conversationId: string; said: string; replied: string }) => Promise<unknown>;
  /** Hands a work order to the assistant. Answers at once: the task runs on, and writes its own outcome to the ledger. */
  dispatchAgentTask?: (workspaceId: string, workOrderId: string, category?: string, stepId?: string) => unknown;
  /** A running assistant task's progress so far (commands, changed files, searches), or undefined once it has ended. */
  agentProgress?: (workspaceId: string, taskId: string) => unknown;
  /** Stops a running assistant task (「中止」). */
  cancelAgentTask?: (workspaceId: string, taskId: string) => { ok: boolean };
  /** Runs an assistant task again with the person's words (and the checks or items to redo), under the pause, quota and busy rules. */
  retryAgentTask?: (workspaceId: string, taskId: string, input: { note?: string; only?: string[] }) => Promise<{ ok: boolean; [key: string]: unknown }>;
  /**
   * A grown workflow, by hand (docs/skills-library.md §6): `login` opens a browser window of its own for the person to log in to a site
   * it reads; `run` starts it now. Both answer at once.
   */
  /** `viewport` is the size of the dialog a login on the server is shown in (`remote-browser.ts`); a login on this machine ignores it. */
  workflowAction?: (workspaceId: string, id: string, action: "login" | "login_done" | "run", service: string, viewport?: { width?: unknown; height?: unknown }) =>
    { ok: boolean; [key: string]: unknown } | Promise<{ ok: boolean; [key: string]: unknown }>;
  /** The person asked for a workflow in words: grow it now rather than at the next tick. Answers at once. */
  growWorkflows?: (workspaceId: string) => void;
  /** Writes plan blocks to the person's Crossline calendar. Only blocks; never touches any other calendar or event. */
  publishCalendar?: (workspaceId: string, blocks: Array<{ id: string; title: string; start: string; end: string; note?: string; reminderMinutes?: number | null;
    recurrence?: { daysOfWeek: string[]; startDate: string; endDate: string; localStart: string; localEnd: string; timeZone: string };
    members?: Array<{ id: string; start: string; end: string }> }>,
    scope: "work" | "fixed") => Promise<unknown>;
  /**
   * Writes the person's calendar items to Google through the Google Calendar connector of this workspace's own runtime (path c of
   * docs/calendar-write-setup.md, 2026-11-10): only events this app made, never one the person changed, deletes only in the future.
   */
  publishGoogleCalendar?: (client: CodexRpcBoundary, workspaceId: string, blocks: Array<{ id: string; title: string; start: string; end: string; reminderMinutes?: number;
    recurrence?: { daysOfWeek: string[]; startDate: string; endDate: string; localStart: string; localEnd: string; timeZone: string; exceptions?: string[] } }>) => Promise<unknown>;
  proposeMilestones?: (client: CodexRpcBoundary, request: string, signal: AbortSignal, workspaceId: string, only?: string[]) => Promise<unknown>;
  continueMilestoneConversation?: (client: CodexRpcBoundary, threadId: string, message: string, signal: AbortSignal, workspaceId: string) => Promise<unknown>;
  /** One turn of the profile interview: the person's message in, the saved turn out. The conversation and
   * everything it learned live in the ledger, so the browser holds only a session id. */
  onboardingTurn?: (client: CodexRpcBoundary, sessionId: string, text: string, signal: AbortSignal,
    workspaceId: string, reread: boolean) => Promise<unknown>;
  /**
   * A message the person sends while a round of the interview runs (D17, 2026-11-22): `queue` waits for the round after it, `steer` goes
   * into the running round (Codex `turn/steer`). Answered at once; the running round's request carries the queued ones on.
   */
  onboardingInsert?: (sessionId: string, text: string, mode: "queue" | "steer", workspaceId: string) => Promise<unknown>;
  /**
   * The person's 「撤回」 of their last interview message (2026-11-29): the round from `fromSeq` on is taken back from the ledger and the
   * dialogue's thread. Refused while a round runs; holds the next round back while it works.
   */
  onboardingWithdraw?: (client: CodexRpcBoundary | undefined, sessionId: string, fromSeq: number, workspaceId: string) => Promise<unknown>;
  /** The person's 「结束并出报告」 (2026-11-12): the interview ends, the extraction finishes and the portrait is written in the background. */
  onboardingFinish?: (client: CodexRpcBoundary, sessionId: string, workspaceId: string) => Promise<unknown>;
  /** The person's answer to, or follow-up in, one of the interview's research threads: goes to that thread alone. */
  onboardingResearch?: (client: CodexRpcBoundary, sessionId: string, threadId: string, text: string, workspaceId: string) => Promise<unknown>;
  /** Researches one line on the web and stores a report of sourced findings. One run at a time per workspace. */
  runDiligence?: (client: CodexRpcBoundary, identityId: string, force: boolean, workspaceId: string) => Promise<unknown>;
  /** Pulls the text out of an uploaded file the web app has already stored and recorded. No model involved,
   * so it needs no Codex runtime and is not subject to the runtime blocker. */
  extractSource?: (documentId: string, workspaceId: string) => Promise<unknown>;
  /** Whether recordings can be turned into text on this machine yet, and if not what is missing. */
  transcriptionStatus?: () => Promise<unknown>;
  /** Starts the one-time model download and answers at once; progress shows in `transcriptionStatus`. */
  startTranscriptionDownload?: () => Promise<unknown>;
  /** Fire-and-forget from the web app's own capture route (`POST /api/commands`) right after a capture
   * is written — never surfaced to the capturing person, so this has no "already running" guard the way
   * onboarding does; concurrent captures compacting at once is the normal case, not a conflict. */
  extractBackgroundFacts?: (client: CodexRpcBoundary, captureTitle: string, captureContext: string,
    signal: AbortSignal, workspaceId: string) => Promise<unknown>;
  backplanGoal?: (client: CodexRpcBoundary, milestoneId: string, signal: AbortSignal, workspaceId: string) => Promise<unknown>;
  // `workspaceId` is the real caller's, taken from its own verified capability token — never the
  // worker's own idea of "the" workspace, which is what let every one of these silently operate on a
  // single hardcoded legacy workspace regardless of who actually asked.
  prepareMaterials?: (workOrderId: string, workspaceId: string) => Promise<unknown>;
  /** Builds (or rebuilds) a committed task's tutorial without moving its state: the step-by-step guide and the analysis of its materials. */
  buildTutorial?: (workOrderId: string, workspaceId: string) => Promise<unknown>;
  /** Writes (or rewrites) the portrait report from the interview; answered at once, the page follows the ledger. */
  writePortrait?: (workspaceId: string, options: { redrawFigure?: boolean }) => Promise<unknown>;
  judgeMilestone?: (workOrderId: string, workspaceId: string) => Promise<unknown>;
  explainPlan?: (today: string, workspaceId: string, ranking?: unknown) => Promise<unknown>;
  runWeeklyInsight?: (workspaceId: string) => Promise<unknown>;
  syncCalendar?: (workspaceId: string) => Promise<unknown>;
  /** The accounts and calendars available, with what is currently ticked. A read. */
  listCalendarSources?: (workspaceId: string) => Promise<unknown>;
  /** Replaces the ticked set with exactly these `<accountId>:<calendarId>` keys. */
  saveCalendarSources?: (workspaceId: string, keys: string[]) => Promise<unknown>;
  /**
   * Folders the person authorized: a preview before anything is read, then added with what the person left out (read in the background),
   * removed (with `purge`, together with what was read from it), given lines, or given new exclusions.
   */
  sourceFolders?: {
    /** `names`: the person's own names (the account's), for spotting records that carry them. */
    preview: (workspaceId: string, path: string, names?: string[]) => Promise<unknown>;
    add: (workspaceId: string, path: string, rules?: { exclude?: unknown; include?: unknown; names?: unknown }) => Promise<unknown>;
    remove: (workspaceId: string, id: string, purge?: boolean) => Promise<unknown>;
    setLines: (workspaceId: string, id: string, lines: string[]) => Promise<unknown>;
    setRules: (workspaceId: string, id: string, rules: { exclude?: unknown; include?: unknown; names?: unknown }) => Promise<unknown>;
    /** Screens a folder picked in the browser by the model (names, sizes and dates only), answering the paths worth uploading. */
    screen?: (workspaceId: string, folder: string, files: Array<{ path: string; size: number; modified: number }>, limit: number) => Promise<unknown>;
  };
  /** Signing in the account that holds the Crossline calendar by device code: the code goes to the page and the person signs in there. */
  calendarWriteLogin?: { start: (workspaceId: string) => Promise<unknown>; status: (workspaceId: string) => unknown };
  /** The same for reading (`/v1/calendar/read-login`), into the workspace's own token cache: only on the hosted site. */
  calendarReadLogin?: { start: (workspaceId: string) => Promise<unknown>; status: (workspaceId: string) => unknown };
  /** Calendars read from a subscription link: added after one read (the link goes to the worker's secret store), and removed. */
  calendarSubscriptions?: {
    add: (workspaceId: string, input: { link: string; label: string }) => Promise<unknown>;
    remove: (workspaceId: string, id: string) => Promise<unknown>;
  };
  plugin?: LocalPluginContract;
  /**
   * When set, every request must carry a valid `x-crossline-capability` token signed with this secret
   * (see `capability.ts`) — closes the loopback port off to anything but the web app's own already-
   * authenticated routes. Left unset in tests that are not exercising this boundary, the same way
   * `plugin` is optional; the real worker always provides it (`apps/worker/src/index.ts`).
   */
  capabilitySecret?: string;
  /**
   * Each account's own Codex (`runtime-registry.ts`). Absent, every workspace is served by the one runtime, as before accounts existed
   * (tests that do not exercise this). The worker always sets it.
   */
  runtimes?: { baseDir: string; ownerWorkspaceId: () => string | undefined; start?: (codexHome: string) => Promise<RuntimeSidecar>;
    maxRunning?: number; idleMs?: number; hasProvider?: (workspaceId: string) => boolean; onConnected?: (workspaceId: string) => void };
  /**
   * The machine owner's runtime ended without `stop()` (killed by the kernel when the container ran out of memory, 2026-10-21). Nothing
   * here restarts it — every caller holds its client — so the worker exits and its supervisor (docker's restart policy, the keeper loop)
   * starts it again; without this the supervisor answered `CODEX_RUNTIME_EXITED` until someone restarted it by hand.
   */
  onRuntimeExit?: () => void;
  /**
   * A workspace's own model provider (R7, providers.ts): its routes under `/v1/model/provider*`, answered for the caller's workspace,
   * and the quota reading that replaces the Codex one while a provider serves that workspace.
   */
  modelProviders?: {
    handle: (method: string, pathname: string, workspaceId: string, body: Record<string, unknown> | undefined) => Promise<{ status: number; body: unknown } | undefined>;
    cost: (workspaceId: string) => CostSignal | undefined;
    /** The account's own ChatGPT reading, which the developer's model may stand in for while it is spent (model-provider.ts). */
    afterChatgptCost?: (workspaceId: string, signal: CostSignal) => CostSignal;
  };
  /** This month's spend and cap for a workspace on a pay-per-use (API key) login, which reports no quota windows of its own. */
  monthSpend?: (workspaceId: string) => { spent: number; cap: number };
  /**
   * Routes a worker service answers itself under its own prefix (the mailbox, automations — docs/personal-agent.md), for the caller's
   * workspace. A write must come from the web app's server (no browser `Origin`), like every other write here.
   */
  services?: Array<{ prefix: string; handle: (method: string, pathname: string, workspaceId: string, body: Record<string, unknown> | undefined) => Promise<{ status: number; body: unknown } | undefined> }>;
  /**
   * The compute nodes connected for an account (docs/compute-node.md; 方案 C: each account's own computers, and only them): with them
   * its model runs are spread over this process's runtime and theirs (`createRuntimePool`, a node with room first). The owner's sign-in
   * and quota read stay on this process's runtime; a guest with no sign-in here is served by its nodes alone.
   */
  nodes?: (workspaceId: string) => PoolMember[];
} = {}): Promise<CodexSupervisor> {
  const host = options.host ?? "127.0.0.1";
  // Regenerated every boot: a token signed before a crash or restart must not still be honoured after
  // recovery, and a fresh id is the cheapest way to guarantee that without tracking process lifetimes.
  const supervisorBootId = randomUUID();
  const sidecar = await (options.sidecarFactory ?? startCodexAppServer)();
  let login: LoginStatus | null = null;
  let accountRevision = 0;
  let runtimeBlocker: SafeCodexBlocker | undefined;
  let pluginState: CodexSupervisorStatus["plugin"] = null;
  if (options.plugin) {
    try {
      const discoveredSkills = await installLocalPlugin(sidecar.client, options.plugin);
      // A required name may carry a mode (`crossline:crossline-portrait:figure`); the Skill listed is its base.
      if (options.plugin.requiredSkills.some((name) => !discoveredSkills.includes(skillBase(name)))) throw Object.assign(new Error("CODEX_PLUGIN_SKILLS_MISSING"), { discoveredSkills });
      pluginState = { name: options.plugin.name, requiredSkills: options.plugin.requiredSkills, discoveredSkills, state: "installed" };
    } catch (error) {
      const code = error instanceof Error && /^CODEX_[A-Z_]+$/.test(error.message) ? error.message : "CODEX_PLUGIN_INSTALL_FAILED";
      runtimeBlocker = { code, message: code === "CODEX_PLUGIN_SKILLS_MISSING"
        ? "Crossline plugin 已安装，但必需 Skill 不完整。" : code === "CODEX_SKILL_LIST_FAILED"
          ? "Crossline plugin 已安装，但无法核验 Skill。" : "Crossline plugin 安装失败。" };
      const discoveredSkills = Array.isArray((error as { discoveredSkills?: unknown }).discoveredSkills)
        ? (error as { discoveredSkills: string[] }).discoveredSkills : [];
      pluginState = { name: options.plugin.name, requiredSkills: options.plugin.requiredSkills, discoveredSkills, state: "blocked" };
    }
  }
  /** The client the owner's model runs take: a pool over this process's runtime and the connected compute nodes, when there can be any. */
  const nodesFor = options.nodes;
  const ownerPool = nodesFor ? createRuntimePool(sidecar.client, () => { const owner = options.runtimes?.ownerWorkspaceId(); return owner ? nodesFor(owner) : []; }) : undefined;
  const ownerClient = (): CodexRpcBoundary => ownerPool ?? sidecar.client;
  const runtimes = options.runtimes ? createRuntimeRegistry({ owner: sidecar, ownerClient, ownerWorkspaceId: options.runtimes.ownerWorkspaceId,
    baseDir: options.runtimes.baseDir, ...(options.runtimes.maxRunning ? { maxRunning: options.runtimes.maxRunning } : {}),
    ...(options.runtimes.idleMs ? { idleMs: options.runtimes.idleMs } : {}),
    ...(options.runtimes.hasProvider ? { hasProvider: options.runtimes.hasProvider } : {}),
    ...(options.runtimes.onConnected ? { onConnected: options.runtimes.onConnected } : {}),
    ...(nodesFor ? { nodes: nodesFor } : {}),
    // A guest's runtime gets the same Crossline plugin the owner's has.
    start: options.runtimes.start ?? (async (home) => {
      const started = await startCodexAppServer(home);
      if (options.plugin) await installLocalPlugin(started.client, options.plugin);
      return started;
    }) }) : undefined;
  const isOwner = (workspaceId: string) => !runtimes || runtimes.isOwner(workspaceId);
  /** The runtime that serves this workspace's model work, or a 503 that says why there is none (and undefined). */
  const modelClient = async (response: ServerResponse, workspaceId: string): Promise<CodexRpcBoundary | undefined> => {
    if (isOwner(workspaceId)) {
      if (runtimeBlocker) { sendJson(response, 503, { blocker: runtimeBlocker }); return undefined; }
      return ownerClient();
    }
    // Not started here: with every runtime busy the start waits its turn, and that wait belongs inside the route's kept-alive answer.
    const runtime = runtimes!.handle(workspaceId);
    if (!runtime.ok) { sendJson(response, 503, { blocker: runtime.blocker }); return undefined; }
    return runtime.client;
  };
  /** `modelClient` without an error answer, for a route that has something to say without the account's Codex. */
  const quietModelClient = async (workspaceId: string): Promise<CodexRpcBoundary | undefined> => {
    if (isOwner(workspaceId)) return runtimeBlocker ? undefined : ownerClient();
    const runtime = runtimes!.handle(workspaceId);
    return runtime.ok ? runtime.client : undefined;
  };
  /**
   * A runtime's quota. A ChatGPT login reports its windows; an API key reports none (the runtime refuses the read), so its month's
   * spend against the person's cap is the reading instead — before this, an API-key login read as "unavailable" and every background
   * pass stopped without a word.
   */
  const costFor = async (client: CodexRpcBoundary, workspaceId: string): Promise<CostSignal> => {
    const provided = options.modelProviders?.cost(workspaceId);
    if (provided) return provided;
    const read = await readCostSignal(client);
    const signal = options.modelProviders?.afterChatgptCost?.(workspaceId, read) ?? read;
    if (signal.available || !options.monthSpend) return signal;
    const account = record(record(await client.request("account/read", { refreshToken: false }).catch(() => undefined))?.account);
    if (account?.type !== "apiKey") return signal;
    const { spent, cap } = options.monthSpend(workspaceId);
    const month = new Date();
    const resetsAt = Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1) / 1000;
    return { available: true, limitReached: spent >= cap, money: { spent, cap },
      long: { usedPercent: cap > 0 ? Math.min(100, (spent / cap) * 100) : 100, windowDurationMins: null, resetsAt } };
  };
  /** A guest's quota, read from its own runtime; an account that has not connected one has none to read. */
  const guestCost = async (workspaceId: string): Promise<CostSignal> => {
    const provided = options.modelProviders?.cost(workspaceId);
    if (provided) return provided;
    if (!runtimes!.connected(workspaceId)) return { available: false, reason: "RUNTIME_UNCONNECTED" };
    const runtime = await runtimes!.client(workspaceId);
    return runtime.ok ? costFor(runtime.client, workspaceId) : { available: false, reason: runtime.blocker.code };
  };
  const analyses = new Map<string, AbortController>();
  // One proposal (or milestone conversation) at a time per account, not per server: a second person's request used to be refused
  // with 「已有一次提议在运行」 while someone else's ran. Across accounts the model gate queues them (model-gate.ts).
  const proposing = new Map<string, AbortController>();
  const conversing = new Map<string, AbortController>();
  // One profile-interview turn at a time per workspace: a second click while one is running would race on the
  // same Codex thread and the same message sequence.
  const profileTurns = new Set<string>();
  const diligenceRuns = new Set<string>();
  // Material preparation also runs on the tick loop; this set is what stops a person's retry click and
  // the tick that lands two seconds later from preparing the same order twice.
  const preparing = new Set<string>();
  const judging = new Set<string>();
  const explaining = new Set<string>();
  const insighting = new Set<string>();
  const syncing = new Set<string>();
  /**
   * Starts a job whose answer the caller is not waiting for, and swallows its failure on purpose.
   *
   * These two routes reply 202 and let the job finish in the background, so nothing is left holding
   * the promise. `void p.finally(...)` looks like it detaches but the derived promise still rejects,
   * and since Node 15 an unhandled rejection terminates the process by default — one 现在判定 click on
   * an order the store then refuses (`GATE_ALREADY_APPLIED`, `EVIDENCE_REVIEW_NOT_READY`) would have
   * taken the whole worker down. The outcome of both jobs is written to the ledger, which is where the
   * UI reads it from, so the throw itself carries no information the person needs.
   */
  const runDetached = (start: () => Promise<unknown>, done: () => void): void => {
    void (async () => {
      try { await start(); }
      catch (error) {
        console.warn(JSON.stringify({ type: "supervisor.detached_job_failed",
          message: error instanceof Error ? error.message : "" }));
      } finally { done(); }
    })();
  };
  const contract: CodexSupervisorStatus["contract"] = {
    runtimeVersion: runtimeVersion(sidecar.initializeResult),
    sourceBaseline: CODEX_BASELINE_COMMIT,
    generatedProtocolSha256: CODEX_GENERATED_PROTOCOL_SHA256,
    contractTestResult: "passed",
    relationStatus: sidecar.forkVerified === true ? "verified" : "unverified"
  };
  const unsubscribe = sidecar.client.onNotification((message) => {
    const params = record(message.params);
    const updatedAt = new Date().toISOString();
    if (message.method === "account/login/completed" && login) {
      const loginId = typeof params?.loginId === "string" ? params.loginId : null;
      if (loginId === null || loginId === login.loginId) {
        login = params?.success === true
          ? { ...login, state: "completed", updatedAt }
          : {
              ...login,
              state: "failed",
              updatedAt,
              blocker: { code: "CODEX_LOGIN_FAILED", message: "ChatGPT 登录没有完成，请重新连接。" }
            };
      }
    }
    if (message.method === "account/updated") accountRevision += 1;
  });
  // `stop()` unsubscribes before it stops the sidecar, so this runs only for an exit nobody asked for.
  const unsubscribeExit = sidecar.onExit(() => {
    runtimeBlocker = { code: "CODEX_RUNTIME_EXITED", message: "Codex app-server exited" };
    options.onRuntimeExit?.();
  });
  const status = (): CodexSupervisorStatus => runtimeBlocker
    ? { state: "blocked", login, accountRevision, blocker: runtimeBlocker, plugin: pluginState, contract, supervisorBootId }
    : { state: "ready", login, accountRevision, plugin: pluginState, contract, supervisorBootId };
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", `http://${host}`).pathname;
    try {
      // The one route every other one depends on being reachable without a capability: a caller needs
      // this to learn `supervisorBootId` before it can sign one at all. Low sensitivity by design (see
      // `CodexSupervisorStatus`'s own fields) — nothing here is an action or an account secret.
      if (request.method === "GET" && pathname === "/v1/codex/status") {
        sendJson(response, 200, status());
        return;
      }
      // Empty when no `capabilitySecret` is configured at all — the pre-stage-four "no enforcement"
      // mode a chunk of this file's own tests still exercise on purpose. Every route below that needs to
      // know *which* workspace asked (prepare-materials, milestone-gate, calendar) uses this rather than
      // any workspace id the worker itself might otherwise have hardcoded — that hardcoding was the bug.
      let callerWorkspaceId = "";
      if (options.capabilitySecret) {
        const verified = verifyCapability(request.headers["x-crossline-capability"] as string | undefined,
          options.capabilitySecret, { operation: `${request.method} ${pathname}`, supervisorBootId });
        if (!verified.ok) {
          sendJson(response, 401, { blocker: { code: verified.code, message: "Use the local Web API" } });
          return;
        }
        callerWorkspaceId = verified.capability.workspaceId;
      }
      // Every Skill run this request starts is attributed to the workspace that asked for it.
      if (callerWorkspaceId) enterUsageWorkspace(callerWorkspaceId);
      // What a route answers the person is in the caller's language (docs/i18n.md).
      const say = (key: string) => tFor(runLocale(undefined, callerWorkspaceId || undefined))(key);
      if (request.method === "POST" && pathname === "/v1/captures/auto-analyze" && options.autoAnalyzeCaptures) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "ANALYSIS_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        runDetached(() => options.autoAnalyzeCaptures!(callerWorkspaceId), () => {});
        sendJson(response, 202, { started: true });
        return;
      }
      if (request.method === "POST" && pathname === "/v1/conversation/turn" && options.conciergeTurn) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "CONVERSATION_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        // The context pack is the person's whole open state, so larger than the other bodies; the caller is already verified above.
        const body = await readJsonBody(request, 2_000_000);
        if (!body || typeof body.text !== "string" || !body.text.trim() || typeof body.conversationId !== "string" || typeof body.pack !== "object") {
          sendJson(response, 400, { blocker: { code: "CONVERSATION_TURN_INVALID", message: say("缺少会话、内容或上下文") } });
          return;
        }
        const controller = new AbortController();
        try { await sendJsonWhenReady(response, () => options.conciergeTurn!(callerWorkspaceId, body, controller.signal)); }
        finally { controller.abort(); }
        return;
      }
      if (request.method === "POST" && pathname === "/v1/conversation/withdrawn" && options.conciergeWithdrawn) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "CONVERSATION_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        // Without the account's Codex the thread cannot be told: the web then lets it go.
        const rt = await quietModelClient(callerWorkspaceId);
        const body = await readJsonBody(request, 20_000);
        if (!body || typeof body.conversationId !== "string" || typeof body.said !== "string") {
          sendJson(response, 400, { blocker: { code: "CONVERSATION_TURN_INVALID", message: say("缺少会话、内容或上下文") } });
          return;
        }
        await sendJsonWhenReady(response, () => options.conciergeWithdrawn!(rt, callerWorkspaceId,
          { conversationId: String(body.conversationId), said: String(body.said), replied: typeof body.replied === "string" ? body.replied : "" }));
        return;
      }
      if (request.method === "POST" && pathname === "/v1/tasks/pass" && options.runTaskPass) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "TASK_PASS_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        runDetached(() => options.runTaskPass!(callerWorkspaceId), () => {});
        sendJson(response, 202, { started: true });
        return;
      }
      if (request.method === "POST" && pathname === "/v1/lines/split-goals" && options.splitGoals) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "GOAL_SPLIT_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        runDetached(() => options.splitGoals!(callerWorkspaceId), () => {});
        sendJson(response, 202, { started: true });
        return;
      }
      if (request.method === "POST" && pathname === "/v1/goals/auto-backplan" && options.autoBackplanGoals) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "BACKPLAN_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        runDetached(() => options.autoBackplanGoals!(callerWorkspaceId), () => {});
        sendJson(response, 202, { started: true });
        return;
      }
      const analysisRoute = /^\/v1\/captures\/([a-zA-Z0-9_-]{1,128})\/analyze$/.exec(pathname);
      if (analysisRoute && options.analyzeCapture) {
        const id = analysisRoute[1]!;
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "ANALYSIS_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        if (request.method === "DELETE") {
          analyses.get(id)?.abort();
          sendJson(response, 200, { canceled: analyses.has(id) });
          return;
        }
        if (request.method === "POST") {
          const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
          // Only the request that started the run owns the entry. A duplicate reuses the signal but must
          // not deregister it, or cancelling the still-running first analysis would silently do nothing.
          const running = analyses.get(id);
          const controller = running ?? new AbortController();
          if (!running) analyses.set(id, controller);
          // Answered as soon as the run is under way, not when it finishes. The analyzer marks the
          // capture `analyzing` before its first await, so that is a true reading of the ledger — and
          // holding a browser request open for the whole five-minute Skill budget would time out in the
          // browser long before the Skill did, which is what made a slow-but-fine analysis look broken.
          // The run is never cancelled here: it keeps going and writes its own outcome to the ledger.
          const run = options.analyzeCapture(rt, id, controller.signal, callerWorkspaceId)
            .finally(() => { if (!running && analyses.get(id) === controller) analyses.delete(id); });
          run.catch(() => {});
          const settled = await Promise.race([
            run.catch(() => null),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 20_000))
          ]);
          sendJson(response, 200, settled ?? { state: "analyzing" });
          return;
        }
      }
      // Retry-now for material preparation. Without it the retry button only wrote an event and the
      // person watched an unchanged screen until the next 15-minute tick — which reads as "the button
      // does nothing", the exact failure the button was added to fix.
      const prepareRoute = /^\/v1\/work-orders\/([a-zA-Z0-9_-]{1,128})\/prepare-materials$/.exec(pathname);
      if (request.method === "POST" && prepareRoute && options.prepareMaterials) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "MATERIALS_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        const id = prepareRoute[1]!;
        if (preparing.has(id)) {
          sendJson(response, 409, { blocker: { code: "MATERIALS_ALREADY_PREPARING", message: say("该作业的材料准备已在运行") } });
          return;
        }
        // Answered immediately, not when the run finishes: preparation takes minutes, and the outcome
        // is written to the ledger either way, so making the browser hold a request open for it would
        // buy nothing and time out. The UI reads the result from the ledger like everything else.
        preparing.add(id);
        runDetached(() => options.prepareMaterials!(id, callerWorkspaceId), () => preparing.delete(id));
        sendJson(response, 202, { started: true });
        return;
      }
      if (request.method === "POST" && pathname === "/v1/portrait" && options.writePortrait) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "PORTRAIT_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        // `{redrawFigure: true}` is the person asking for a new figure only; anything else writes the words (and keeps the figure).
        const body = await readJsonBody(request).catch(() => undefined);
        const redrawFigure = body?.redrawFigure === true;
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        const key = `portrait:${callerWorkspaceId}`;
        if (preparing.has(key)) { sendJson(response, 409, { blocker: { code: "PORTRAIT_ALREADY_WRITING", message: say("画像报告正在生成") } }); return; }
        preparing.add(key);
        runDetached(() => options.writePortrait!(callerWorkspaceId, { redrawFigure }), () => preparing.delete(key));
        sendJson(response, 202, { started: true });
        return;
      }
      const tutorialRoute = /^\/v1\/work-orders\/([a-zA-Z0-9_-]{1,128})\/tutorial$/.exec(pathname);
      if (request.method === "POST" && tutorialRoute && options.buildTutorial) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "MATERIALS_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        const id = tutorialRoute[1]!;
        if (preparing.has(id)) { sendJson(response, 409, { blocker: { code: "MATERIALS_ALREADY_PREPARING", message: say("该任务的教程已在生成") } }); return; }
        preparing.add(id);
        runDetached(() => options.buildTutorial!(id, callerWorkspaceId), () => preparing.delete(id));
        sendJson(response, 202, { started: true });
        return;
      }
      // Same reason as prepare-materials: the tick is fifteen minutes away, and "submit evidence, then
      // watch 「等待里程碑闸门」 for a quarter of an hour" is indistinguishable from nothing happening.
      const gateRoute = /^\/v1\/work-orders\/([a-zA-Z0-9_-]{1,128})\/milestone-gate$/.exec(pathname);
      if (request.method === "POST" && gateRoute && options.judgeMilestone) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "GATE_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        const id = gateRoute[1]!;
        if (judging.has(id)) {
          sendJson(response, 409, { blocker: { code: "GATE_ALREADY_RUNNING", message: say("该作业的闸门判定已在运行") } });
          return;
        }
        judging.add(id);
        runDetached(() => options.judgeMilestone!(id, callerWorkspaceId), () => judging.delete(id));
        sendJson(response, 202, { started: true });
        return;
      }
      // Explains the schedule the deterministic scheduler already produced — one run per workspace, not
      // per work order, so the dedup key is the caller's own workspace rather than a path segment.
      const explainRoute = /^\/v1\/plan\/([0-9]{4}-[0-9]{2}-[0-9]{2})\/explain$/.exec(pathname);
      if (request.method === "POST" && explainRoute && options.explainPlan) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "PLAN_EXPLAIN_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        const today = explainRoute[1]!;
        if (explaining.has(callerWorkspaceId)) {
          sendJson(response, 409, { blocker: { code: "PLAN_EXPLAIN_ALREADY_RUNNING", message: say("计划解释已在运行") } });
          return;
        }
        const body = await readJsonBody(request).catch(() => undefined) as { ranking?: unknown } | undefined;
        explaining.add(callerWorkspaceId);
        runDetached(() => options.explainPlan!(today, callerWorkspaceId, Array.isArray(body?.ranking) ? body.ranking : undefined),
          () => explaining.delete(callerWorkspaceId));
        sendJson(response, 202, { started: true });
        return;
      }
      if (request.method === "POST" && pathname === "/v1/review/weekly-insight" && options.runWeeklyInsight) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "WEEKLY_INSIGHT_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        if (insighting.has(callerWorkspaceId)) {
          sendJson(response, 409, { blocker: { code: "WEEKLY_INSIGHT_ALREADY_RUNNING", message: say("周复盘洞察已在运行") } });
          return;
        }
        insighting.add(callerWorkspaceId);
        runDetached(() => options.runWeeklyInsight!(callerWorkspaceId), () => insighting.delete(callerWorkspaceId));
        sendJson(response, 202, { started: true });
        return;
      }
      // Whether this account's runtime has Google / Outlook calendar connected in ChatGPT, and where to connect it. Two reads that run
      // no model turn: `app/installed` and `app/read` by id. Never `app/list` — its directory call meets a Cloudflare challenge.
      if (request.method === "GET" && pathname === "/v1/apps/calendar") {
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        try {
          const [installed, metadata] = await Promise.all([
            rt.request("app/installed", { forceRefresh: true }),
            rt.request("app/read", { appIds: CALENDAR_APPS.map((item) => item.connectorId) }).catch(() => undefined)
          ]);
          sendJson(response, 200, { apps: calendarAppStatuses(installed, metadata, runLocale(undefined, callerWorkspaceId || undefined)) });
        } catch (error) {
          sendJson(response, 502, { blocker: { code: "APPS_UNAVAILABLE", message: error instanceof Error ? error.message : say("读取连接状态失败") } });
        }
        return;
      }
      // Which calendars exist and which are read. Separate from the sync because listing is cheap and
      // safe to do while looking at a settings page, whereas a sync rewrites the plan's reality lane.
      if (request.method === "GET" && pathname === "/v1/calendar/sources" && options.listCalendarSources) {
        try { sendJson(response, 200, await options.listCalendarSources(callerWorkspaceId)); }
        catch (error) {
          sendJson(response, 502, { blocker: { code: "GRAPH_CALENDARS_UNAVAILABLE",
            message: error instanceof Error ? error.message : say("读取日历列表失败") } });
        }
        return;
      }
      if (request.method === "POST" && pathname === "/v1/calendar/sources" && options.saveCalendarSources) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "SYNC_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const body = await readJsonBody(request).catch(() => undefined) as { keys?: unknown } | undefined;
        const keys = Array.isArray(body?.keys) ? body.keys.filter((key): key is string => typeof key === "string") : undefined;
        if (!keys) {
          sendJson(response, 400, { blocker: { code: "CALENDAR_KEYS_REQUIRED", message: say("需要 keys 数组") } });
          return;
        }
        try { sendJson(response, 200, await options.saveCalendarSources(callerWorkspaceId, keys)); }
        catch (error) {
          sendJson(response, 502, { blocker: { code: "GRAPH_CALENDARS_UNAVAILABLE",
            message: error instanceof Error ? error.message : say("保存日历选择失败") } });
        }
        return;
      }
      // Authorized folders (docs/onboarding-v3.md 「文件夹授权」). The path is the person's own, typed on this machine; the worker checks it
      // (absolute, an existing folder, not a drive, the user folder, a system folder or the app's own data) before walking anything.
      if (pathname.startsWith("/v1/sources/folders") && options.sourceFolders) {
        if (await handleSourceFolderRequest(request, response, pathname, callerWorkspaceId, options.sourceFolders)) return;
      }
      // A subscription link (docs/onboarding-v3.md 「日历接入」): read once here before it is kept, so a link that does not open is refused
      // now rather than failing every tick. The answer is awaited: a read takes a second or two and the person is waiting for it.
      if (request.method === "POST" && pathname === "/v1/calendar/subscriptions" && options.calendarSubscriptions) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "SYNC_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const body = await readJsonBody(request).catch(() => undefined) as { link?: unknown; label?: unknown } | undefined;
        if (typeof body?.link !== "string" || body.link.length > 2000) {
          sendJson(response, 400, { blocker: { code: "ICAL_LINK_INVALID", message: say("需要日历链接") } });
          return;
        }
        try { sendJson(response, 200, await options.calendarSubscriptions.add(callerWorkspaceId, { link: body.link, label: typeof body.label === "string" ? body.label : "" })); }
        catch { sendJson(response, 502, { blocker: { code: "ICAL_ADD_FAILED", message: say("没能接入这个日历") } }); }
        return;
      }
      const subscriptionMatch = /^\/v1\/calendar\/subscriptions\/([A-Za-z0-9-]{1,40})$/.exec(pathname);
      if (request.method === "DELETE" && subscriptionMatch && options.calendarSubscriptions) {
        if (request.headers.origin) {
          sendJson(response, 403, { blocker: { code: "SYNC_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        try { sendJson(response, 200, await options.calendarSubscriptions.remove(callerWorkspaceId, subscriptionMatch[1]!)); }
        catch { sendJson(response, 502, { blocker: { code: "ICAL_REMOVE_FAILED", message: say("没能移除这个日历") } }); }
        return;
      }
      // Pull the calendar now. The tick is fifteen minutes wide, which makes "change your calendar and
      // watch the plan react" untestable in one sitting and, day to day, makes a plan that is already
      // stale look current. This is a read: `GraphReadSource` has no write methods at all.
      if (request.method === "POST" && pathname === "/v1/calendar/sync" && options.syncCalendar) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "SYNC_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        if (syncing.has(callerWorkspaceId)) {
          sendJson(response, 409, { blocker: { code: "SYNC_ALREADY_RUNNING", message: say("日历同步已在运行") } });
          return;
        }
        syncing.add(callerWorkspaceId);
        // Awaited, unlike the two Skill routes: a calendar read takes a second or two, and the person
        // clicked it to find out what changed, so the answer is worth waiting for.
        try { sendJson(response, 200, await options.syncCalendar(callerWorkspaceId)); }
        catch (error) {
          sendJson(response, 502, { blocker: { code: "GRAPH_SYNC_FAILED",
            message: error instanceof Error ? error.message : say("日历同步失败") } });
        } finally { syncing.delete(callerWorkspaceId); }
        return;
      }
      const calendarLogin = pathname === "/v1/calendar/write-login" ? options.calendarWriteLogin
        : pathname === "/v1/calendar/read-login" ? options.calendarReadLogin : undefined;
      if (calendarLogin && (request.method === "GET" || request.method === "POST")) {
        if (request.method === "GET") { sendJson(response, 200, calendarLogin.status(callerWorkspaceId)); return; }
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "CALENDAR_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        sendJson(response, 200, await calendarLogin.start(callerWorkspaceId));
        return;
      }
      if (request.method === "POST" && pathname === "/v1/calendar/publish" && options.publishCalendar) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "CALENDAR_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const body = await readJsonBody(request);
        const raw = Array.isArray(body?.blocks) ? body!.blocks as unknown[] : [];
        const iso = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));
        const blocks = raw.flatMap((entry) => {
          const row = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
          return typeof row.id === "string" && row.id.length <= 200 && typeof row.title === "string" && row.title.length > 0 && iso(row.start) && iso(row.end) && Date.parse(row.end as string) > Date.parse(row.start as string)
            ? [{ id: row.id, title: row.title.slice(0, 200), start: row.start as string, end: row.end as string, ...(typeof row.note === "string" ? { note: row.note.slice(0, 500) } : {}),
              ...(typeof row.reminderMinutes === "number" && Number.isInteger(row.reminderMinutes) && row.reminderMinutes >= 0 && row.reminderMinutes <= 1440 ? { reminderMinutes: row.reminderMinutes } : {}),
              ...(recurrenceOf(row.recurrence) ? { recurrence: recurrenceOf(row.recurrence)! } : {}),
              // A folded sitting's sessions (item 17): what a drag of its one event locks, each shifted the same.
              ...((members) => members.length > 1 ? { members } : {})((Array.isArray(row.members) ? row.members as unknown[] : []).slice(0, 24).flatMap((member) => {
                const part = (typeof member === "object" && member !== null ? member : {}) as Record<string, unknown>;
                return typeof part.id === "string" && part.id.length <= 200 && iso(part.start) && iso(part.end) ? [{ id: part.id, start: part.start as string, end: part.end as string }] : [];
              })) }] : [];
        }).slice(0, 300);
        if (body?.path === "google") {
          if (!options.publishGoogleCalendar) { sendJson(response, 200, { state: "blocked", code: "CALENDAR_GOOGLE_UNAVAILABLE", message: say("Google 日历写入未完成；其他日历未受影响。") }); return; }
          const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
          sendJson(response, 200, await options.publishGoogleCalendar(rt, callerWorkspaceId, blocks));
          return;
        }
        // `fixed`: the person's own fixed events, managed apart from the plan's work blocks, so publishing one never removes the other.
        sendJson(response, 200, await options.publishCalendar(callerWorkspaceId, blocks, body?.scope === "fixed" ? "fixed" : "work"));
        return;
      }
      const agentTaskRoute = /^\/v1\/agent\/tasks\/([a-zA-Z0-9_-]{1,128})\/(progress|cancel|retry)$/.exec(pathname);
      if (agentTaskRoute && request.method === "GET" && agentTaskRoute[2] === "progress" && options.agentProgress) {
        sendJson(response, 200, { progress: options.agentProgress(callerWorkspaceId, agentTaskRoute[1]!) ?? null });
        return;
      }
      if (agentTaskRoute && request.method === "POST" && agentTaskRoute[2] === "cancel" && options.cancelAgentTask) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "AGENT_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const result = options.cancelAgentTask(callerWorkspaceId, agentTaskRoute[1]!);
        sendJson(response, result.ok ? 200 : 409, result);
        return;
      }
      if (agentTaskRoute && request.method === "POST" && agentTaskRoute[2] === "retry" && options.retryAgentTask) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "AGENT_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const body = await readJsonBody(request).catch(() => undefined);
        const note = typeof body?.note === "string" ? body.note.slice(0, 4000) : "";
        const only = Array.isArray(body?.only) ? body.only.filter((item): item is string => typeof item === "string").slice(0, 20) : [];
        const result = await options.retryAgentTask(callerWorkspaceId, agentTaskRoute[1]!, { ...(note ? { note } : {}), ...(only.length ? { only } : {}) });
        sendJson(response, result.ok ? 200 : 409, result);
        return;
      }
      if (request.method === "POST" && pathname === "/v1/workflows/grow" && options.growWorkflows) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "AGENT_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        options.growWorkflows(callerWorkspaceId);
        sendJson(response, 202, { ok: true });
        return;
      }
      const workflowRoute = /^\/v1\/workflows\/([a-zA-Z0-9_-]{1,128})\/(login|login_done|run)$/.exec(pathname);
      if (workflowRoute && request.method === "POST" && options.workflowAction) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "AGENT_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        if (workflowRoute[2] === "run") { const rt = await modelClient(response, callerWorkspaceId); if (!rt) return; }
        const body = await readJsonBody(request);
        const result = await options.workflowAction(callerWorkspaceId, workflowRoute[1]!, workflowRoute[2] as "login" | "login_done" | "run",
          typeof body?.service === "string" ? body.service.slice(0, 40) : "", { width: body?.width, height: body?.height });
        // Refusals are answers ({ok:false, code, message}), so the page can say why.
        sendJson(response, 200, result);
        return;
      }
      if (request.method === "POST" && pathname === "/v1/agent/dispatch" && options.dispatchAgentTask) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "AGENT_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        const body = await readJsonBody(request);
        const workOrderId = typeof body?.workOrderId === "string" ? body.workOrderId : "";
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(workOrderId)) { sendJson(response, 400, { blocker: { code: "AGENT_ORDER_INVALID", message: say("缺少任务编号。") } }); return; }
        sendJson(response, 200, options.dispatchAgentTask(callerWorkspaceId, workOrderId, typeof body?.category === "string" ? body.category : undefined,
          typeof body?.stepId === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(body.stepId) ? body.stepId : undefined));
        return;
      }
      if (request.method === "POST" && pathname === "/v1/milestones/propose" && options.proposeMilestones) {
        // Same origin and content-type guard the analyze route uses: this boundary is for the local
        // Web API only, never for a browser that wandered onto the loopback port.
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "PROPOSAL_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        // One proposal run at a time: this Skill is premium-budget and a second concurrent run would
        // spend the window twice to answer the same question.
        if (proposing.has(callerWorkspaceId)) {
          sendJson(response, 409, { blocker: { code: "PROPOSAL_ALREADY_RUNNING", message: say("已有一次里程碑提议在运行") } });
          return;
        }
        const body = await readJsonBody(request);
        const controller = new AbortController();
        proposing.set(callerWorkspaceId, controller);
        try { await sendJsonWhenReady(response, () => options.proposeMilestones!(rt, String(body?.request ?? ""), controller.signal, callerWorkspaceId,
          Array.isArray(body?.only) ? (body!.only as unknown[]).filter((item): item is string => typeof item === "string").slice(0, 8) : undefined)); }
        finally { if (proposing.get(callerWorkspaceId) === controller) proposing.delete(callerWorkspaceId); }
        return;
      }
      if (request.method === "POST" && pathname === "/v1/milestones/propose/continue" && options.continueMilestoneConversation) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "PROPOSAL_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        if (conversing.has(callerWorkspaceId)) {
          sendJson(response, 409, { blocker: { code: "PROPOSAL_ALREADY_RUNNING", message: say("已有一次对话在运行") } });
          return;
        }
        const body = await readJsonBody(request);
        const threadId = String(body?.threadId ?? "");
        const message = String(body?.message ?? "");
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(threadId) || !message.trim()) {
          sendJson(response, 400, { blocker: { code: "PROPOSAL_CONVERSATION_INVALID", message: say("缺少 threadId 或消息内容") } });
          return;
        }
        const controller = new AbortController();
        conversing.set(callerWorkspaceId, controller);
        try { await sendJsonWhenReady(response, () => options.continueMilestoneConversation!(rt, threadId, message, controller.signal, callerWorkspaceId)); }
        finally { if (conversing.get(callerWorkspaceId) === controller) conversing.delete(callerWorkspaceId); }
        return;
      }
      if (request.method === "POST" && (pathname === "/v1/onboarding/finish" || pathname === "/v1/onboarding/research")
        && (pathname === "/v1/onboarding/finish" ? options.onboardingFinish : options.onboardingResearch)) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "ONBOARDING_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        const body = await readJsonBody(request);
        const sessionId = String(body?.sessionId ?? "");
        const threadId = String(body?.threadId ?? "");
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId) || (pathname === "/v1/onboarding/research" && !/^[a-zA-Z0-9_-]{1,64}$/.test(threadId))) {
          sendJson(response, 400, { blocker: { code: "ONBOARDING_TURN_INVALID", message: say("缺少会话 id") } });
          return;
        }
        await sendJsonWhenReady(response, () => pathname === "/v1/onboarding/finish"
          ? options.onboardingFinish!(rt, sessionId, callerWorkspaceId)
          : options.onboardingResearch!(rt, sessionId, threadId, String(body?.text ?? "").slice(0, 12_000), callerWorkspaceId));
        return;
      }
      if (request.method === "POST" && pathname === "/v1/onboarding/withdraw" && options.onboardingWithdraw) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "ONBOARDING_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        // Without the account's Codex the ledger is still taken back; the thread is then rebuilt by the next round.
        const rt = await quietModelClient(callerWorkspaceId);
        const body = await readJsonBody(request);
        const sessionId = String(body?.sessionId ?? "");
        const fromSeq = Number(body?.fromSeq);
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId) || !Number.isInteger(fromSeq) || fromSeq < 1) {
          sendJson(response, 400, { blocker: { code: "ONBOARDING_TURN_INVALID", message: say("缺少会话 id") } });
          return;
        }
        if (profileTurns.has(callerWorkspaceId)) {
          sendJson(response, 409, { blocker: { code: "ONBOARDING_ALREADY_RUNNING", message: say("上一轮还在处理，请稍等。") } });
          return;
        }
        profileTurns.add(callerWorkspaceId);
        try { await sendJsonWhenReady(response, () => options.onboardingWithdraw!(rt, sessionId, fromSeq, callerWorkspaceId)); }
        finally { profileTurns.delete(callerWorkspaceId); }
        return;
      }
      if (request.method === "POST" && pathname === "/v1/onboarding/turn" && options.onboardingTurn) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "ONBOARDING_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        const body = await readJsonBody(request);
        const sessionId = String(body?.sessionId ?? "");
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) {
          sendJson(response, 400, { blocker: { code: "ONBOARDING_TURN_INVALID", message: say("缺少会话 id") } });
          return;
        }
        const mode = body?.mode === "queue" ? "queue" as const : body?.mode === "steer" ? "steer" as const : undefined;
        if (profileTurns.has(callerWorkspaceId) && mode && options.onboardingInsert && String(body?.text ?? "").trim()) {
          await sendJsonWhenReady(response, () => options.onboardingInsert!(sessionId, String(body?.text ?? "").slice(0, 16_000), mode, callerWorkspaceId));
          return;
        }
        if (profileTurns.has(callerWorkspaceId)) {
          sendJson(response, 409, { blocker: { code: "ONBOARDING_ALREADY_RUNNING", message: say("上一轮还在处理，请稍等。") } });
          return;
        }
        profileTurns.add(callerWorkspaceId);
        const controller = new AbortController();
        try { await sendJsonWhenReady(response, () => options.onboardingTurn!(rt, sessionId, String(body?.text ?? "").slice(0, 16_000), controller.signal, callerWorkspaceId, body?.reread === true)); }
        finally { profileTurns.delete(callerWorkspaceId); }
        return;
      }
      if (request.method === "POST" && pathname === "/v1/diligence/run" && options.runDiligence) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "DILIGENCE_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        const body = await readJsonBody(request).catch(() => undefined);
        const identityId = String(body?.identityId ?? "");
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(identityId)) {
          sendJson(response, 400, { blocker: { code: "DILIGENCE_REQUEST_INVALID", message: say("缺少主线 id") } });
          return;
        }
        if (diligenceRuns.has(callerWorkspaceId)) {
          sendJson(response, 409, { blocker: { code: "DILIGENCE_ALREADY_RUNNING", message: say("正在做尽调，请稍等。") } });
          return;
        }
        diligenceRuns.add(callerWorkspaceId);
        try { await sendJsonWhenReady(response, () => options.runDiligence!(rt, identityId, body?.force === true, callerWorkspaceId)); }
        finally { diligenceRuns.delete(callerWorkspaceId); }
        return;
      }
      if (request.method === "POST" && pathname === "/v1/sources/extract" && options.extractSource) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "SOURCE_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const body = await readJsonBody(request);
        const documentId = String(body?.documentId ?? "");
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(documentId)) {
          sendJson(response, 400, { blocker: { code: "SOURCE_EXTRACT_INVALID", message: say("缺少文档 id") } });
          return;
        }
        sendJson(response, 200, await options.extractSource(documentId, callerWorkspaceId));
        return;
      }
      if (request.method === "POST" && pathname === "/v1/background-facts/extract" && options.extractBackgroundFacts) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "BACKGROUND_FACTS_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        const body = await readJsonBody(request);
        const captureTitle = String(body?.captureTitle ?? "");
        const captureContext = String(body?.captureContext ?? "");
        const controller = new AbortController();
        await sendJsonWhenReady(response, () => options.extractBackgroundFacts!(rt, captureTitle, captureContext, controller.signal, callerWorkspaceId));
        return;
      }
      if (request.method === "POST" && pathname === "/v1/goals/backplan" && options.backplanGoal) {
        if (request.headers.origin || !request.headers["content-type"]?.startsWith("application/json")) {
          sendJson(response, 403, { blocker: { code: "BACKPLAN_REQUEST_FORBIDDEN", message: "Use the local Web API" } });
          return;
        }
        const rt = await modelClient(response, callerWorkspaceId); if (!rt) return;
        if (proposing.has(callerWorkspaceId)) { sendJson(response, 409, { blocker: { code: "PROPOSAL_ALREADY_RUNNING", message: say("已有一次提议在运行") } }); return; }
        const body = await readJsonBody(request);
        const controller = new AbortController();
        proposing.set(callerWorkspaceId, controller);
        // Kept alive: queued behind other people's runs this can take longer than the caller's five-minute limit on a silent answer.
        try { await sendJsonWhenReady(response, () => options.backplanGoal!(rt, String(body?.milestoneId ?? ""), controller.signal, callerWorkspaceId)); }
        finally { if (proposing.get(callerWorkspaceId) === controller) proposing.delete(callerWorkspaceId); }
        return;
      }
      for (const service of options.services ?? []) {
        if (!pathname.startsWith(service.prefix)) continue;
        const method = request.method ?? "GET";
        if (method !== "GET" && request.headers.origin) { sendJson(response, 403, { blocker: { code: "SYNC_REQUEST_FORBIDDEN", message: "Use the local Web API" } }); return; }
        const answer = await service.handle(method, pathname, callerWorkspaceId, method === "GET" ? undefined : await readJsonBody(request).catch(() => undefined))
          .catch(() => ({ status: 502, body: { blocker: { code: "SERVICE_FAILED", message: tFor(runLocale(undefined, callerWorkspaceId || undefined))("后台没有完成这次操作") } } }));
        if (answer) { sendJson(response, answer.status, answer.body); return; }
      }
      if (options.modelProviders && pathname.startsWith("/v1/model/provider")) {
        const answer = await options.modelProviders.handle(request.method ?? "GET", pathname, callerWorkspaceId,
          request.method === "GET" ? undefined : await readJsonBody(request));
        if (answer) { sendJson(response, answer.status, answer.body); return; }
      }
      // Discretionary spending needs a reading it can refuse on, so this stays available even while
      // the runtime is blocked: an unreachable runtime is itself an "unavailable" cost signal.
      if (request.method === "GET" && pathname === "/v1/codex/cost") {
        if (!isOwner(callerWorkspaceId)) { sendJson(response, 200, await guestCost(callerWorkspaceId)); return; }
        if (runtimeBlocker) {
          sendJson(response, 200, { available: false, reason: runtimeBlocker.code });
          return;
        }
        sendJson(response, 200, await costFor(sidecar.client, callerWorkspaceId));
        return;
      }
      // The models the caller's own Codex offers (`model/list`, D19's picker), each with the efforts it takes. A workspace served by a
      // provider says so: a choice made here moves only runs on the account's own Codex.
      // An account that can also use the developer's sponsored model gets it as its own entry, with why it is held back if it is.
      if (request.method === "GET" && pathname === "/v1/codex/models") {
        const routing = providerRoutingFor(callerWorkspaceId);
        const sponsor = routing?.provider.id === "sponsor" && routing.provider.model
          ? { model: routing.provider.model, ...(routing.blocked ? { blocked: routing.blocked.message } : {}) } : undefined;
        // With the sponsored model on offer, a Codex that cannot be reached leaves the ChatGPT list empty rather than failing the answer.
        const rt = sponsor ? await quietModelClient(callerWorkspaceId) : await modelClient(response, callerWorkspaceId);
        if (!rt && !sponsor) return;
        const models = rt ? await accountModels(rt, callerWorkspaceId).catch(() => undefined) : undefined;
        sendJson(response, 200, { models: models ?? [], provider: Boolean(options.modelProviders?.cost(callerWorkspaceId)), ...(sponsor ? { sponsor } : {}) });
        return;
      }
      // A guest's own Codex: connect (ChatGPT in the browser, a device code, or an API key), see it, cancel, sign out.
      if (!isOwner(callerWorkspaceId) && pathname.startsWith("/v1/codex/")) {
        const workspace = callerWorkspaceId;
        if (request.method === "GET" && pathname === "/v1/codex/account") {
          // A runtime already up answers itself; one that is not is never started just to say who is signed in — that cold start
          // outlasted the red bar's 2.5 s and showed 「后台服务没有运行」 on every page while the worker was fine (2026-10-21).
          const live = runtimes!.current(workspace);
          const saved = live ? undefined : runtimes!.savedAccount(workspace);
          // A failed read still answers with the login in progress: a 503 here hid the device code the person was about to type.
          const fromHome = () => { const known = runtimes!.savedAccount(workspace); return { account: known, requiresOpenaiAuth: !known }; };
          const account = live ? await live.request("account/read", { refreshToken: false }).catch(fromHome) : { account: saved, requiresOpenaiAuth: !saved };
          // `guest`: this account runs on its own Codex, which it can sign out of here (the owner's is the machine's own).
          sendJson(response, 200, { ...(record(account) ?? {}), login: runtimes!.loginStatus(workspace), guest: true,
            // A guest served by its own computer alone (a node, no sign-in here) is connected too: its runs go there.
            connected: runtimes!.connected(workspace) });
          return;
        }
        if (request.method === "POST" && pathname === "/v1/codex/login") {
          const body = record(await readJsonBody(request));
          const method = body?.type === "apiKey" && typeof body.apiKey === "string" && body.apiKey.trim() ? { type: "apiKey" as const, apiKey: body.apiKey.trim() }
            : body?.type === "chatgpt" ? { type: "chatgpt" as const } : { type: "chatgptDeviceCode" as const };
          // A guest signs its own ChatGPT in on the hosted server too (2026-11-06, docs/hosted-hardening.md §3: the 11-05 refusal was
          // reversed once Crossline became free and open source); its own computer as a node and an API key stay the other two ways.
          try { sendJson(response, 200, await runtimes!.login(workspace, method)); }
          catch (error) { sendJson(response, 503, { blocker: { code: error instanceof Error && /^RUNTIME_/.test(error.message) ? error.message : "RUNTIME_LOGIN_FAILED", message: say("登录没有开始") } }); }
          return;
        }
        if (request.method === "POST" && pathname === "/v1/codex/login/cancel") { await runtimes!.cancelLogin(workspace); sendJson(response, 200, { ok: true }); return; }
        if (request.method === "POST" && pathname === "/v1/codex/logout") { await runtimes!.logout(workspace); sendJson(response, 200, { ok: true }); return; }
      }
      if (runtimeBlocker) {
        sendJson(response, 503, { blocker: runtimeBlocker });
        return;
      }
      if (request.method === "GET" && pathname === "/v1/codex/account") {
        sendJson(response, 200, await sidecar.client.request("account/read", { refreshToken: false }));
        return;
      }
      if (request.method === "POST" && pathname === "/v1/codex/login") {
        const now = new Date().toISOString();
        // The browser sign-in calls back to localhost:1455 on the machine that opened the page, so on a hosted server the owner
        // connects with a device code, the same way a guest does.
        if (record(await readJsonBody(request))?.type === "chatgptDeviceCode") {
          const result = deviceLoginStartResult(await sidecar.client.request("account/login/start", { type: "chatgptDeviceCode" }));
          login = { loginId: result.loginId, state: "pending", startedAt: now, updatedAt: now, type: "chatgptDeviceCode",
            userCode: result.userCode, verificationUrl: result.verificationUrl };
          sendJson(response, 200, result);
          return;
        }
        const result = loginStartResult(await sidecar.client.request("account/login/start", {
          type: "chatgpt",
          appBrand: "codex",
          codexStreamlinedLogin: true,
          useHostedLoginSuccessPage: true
        }));
        login = { loginId: result.loginId, state: "pending", startedAt: now, updatedAt: now, type: "chatgpt" };
        sendJson(response, 200, result);
        return;
      }
      if (request.method === "POST" && pathname === "/v1/codex/login/cancel") {
        if (!login || login.state !== "pending") {
          sendJson(response, 409, {
            blocker: { code: "CODEX_LOGIN_NOT_PENDING", message: "No Codex login is pending" }
          });
          return;
        }
        const result = await sidecar.client.request("account/login/cancel", { loginId: login.loginId });
        login = { ...login, state: "canceled", updatedAt: new Date().toISOString() };
        sendJson(response, 200, result);
        return;
      }
      // 「换一个 ChatGPT 账号」 on an installed copy's sign-in page (docs/local-installer.md, 登录): only the pre-session bootstrap, which
      // signs for the empty workspace (`bootstrapSupervisor`), may sign the machine's own Codex out; a signed-in owner's request cannot.
      if (request.method === "POST" && pathname === "/v1/codex/logout" && !callerWorkspaceId) {
        await sidecar.client.request("account/logout", {});
        login = null;
        sendJson(response, 200, { ok: true });
        return;
      }
      sendJson(response, 404, { blocker: { code: "CODEX_SUPERVISOR_ROUTE_NOT_FOUND", message: "Route not found" } });
    } catch {
      sendJson(response, 503, {
        blocker: runtimeBlocker ?? { code: "CODEX_APP_SERVER_REQUEST_FAILED", message: "Codex app-server request failed" }
      });
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? 3211, host, resolve);
    });
  } catch (error) {
    unsubscribe();
    unsubscribeExit();
    sidecar.stop();
    throw error;
  }
  const address = server.address() as AddressInfo;
  return {
    url: `http://${host}:${address.port}`,
    client: sidecar.client,
    ...(runtimes ? { runtimes } : {}),
    clientFor: (workspaceId: string) => isOwner(workspaceId) ? ownerClient() : runtimes!.current(workspaceId),
    runtimeVersion: runtimeVersion(sidecar.initializeResult),
    ...(ownerPool ? { ownerPool } : {}),
    loadFor: (workspaceId: string) => isOwner(workspaceId) ? ownerPool?.load() ?? {} : runtimes?.poolLoad(workspaceId) ?? {},
    readCostSignal: async (workspaceId = "") => !isOwner(workspaceId) ? guestCost(workspaceId) : runtimeBlocker
      ? { available: false, reason: runtimeBlocker.code }
      : costFor(sidecar.client, workspaceId),
    stop: async () => {
      for (const controller of analyses.values()) controller.abort();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      unsubscribe();
      unsubscribeExit();
      runtimes?.stopAll();
      sidecar.stop();
    }
  };
}

/** A weekly series as the web sent it, shape-checked: weekday names, two days and two clock times in order, and a zone name. */
function recurrenceOf(value: unknown): { daysOfWeek: string[]; startDate: string; endDate: string; localStart: string; localEnd: string; timeZone: string; exceptions?: string[] } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  const days = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  const day = (text: unknown) => typeof text === "string" && /^\d{4}-\d{2}-\d{2}$/.test(text);
  const time = (text: unknown) => typeof text === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(text);
  const weekdays = Array.isArray(row.daysOfWeek) ? row.daysOfWeek.filter((item): item is string => typeof item === "string" && days.includes(item)) : [];
  if (!weekdays.length || !day(row.startDate) || !day(row.endDate) || !time(row.localStart) || !time(row.localEnd) || String(row.localEnd) <= String(row.localStart)
    || typeof row.timeZone !== "string" || !/^[A-Za-z_/+\- ]{1,64}$/.test(row.timeZone)) return undefined;
  const exceptions = Array.isArray(row.exceptions) ? row.exceptions.filter((item): item is string => day(item)).slice(0, 200) : [];
  return { daysOfWeek: weekdays, startDate: row.startDate as string, endDate: row.endDate as string, localStart: row.localStart as string, localEnd: row.localEnd as string, timeZone: row.timeZone,
    ...(exceptions.length ? { exceptions } : {}) };
}
