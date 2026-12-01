// i18n-exempt: the compute node's own words, shown by the standalone node program (bundled alone, without the catalogues; Chinese only)
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { hostname, release as osRelease, type as osType } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { startNodeAgent, type AppServerLines, type NodeAgentStatus } from "./agent";
import { API_KEY_SHAPE, loginNodeWithApiKey, withControl } from "./control";
import { NODE_RUNTIME_FLAGS, TOKEN_GONE } from "./protocol";
import { createNodeBrowsers, type NodeVault } from "./browser";
import { levelOf, remoteLocalAction, remoteLocalView, type RemoteLocalAction } from "./remote";
import type { RemoteLevel } from "@crossline/core/remote-control";
import { listenForBrowser } from "../browser-port";
// The launcher's updater and its signature check, bundled in as they are (scripts/package-node.ts allows exactly these two files).
import { checkForUpdate, downloadInstaller, type UpdateManifest } from "../../../launcher/src/update";

/**
 * 「Crossline 节点」, the standalone compute node (docs/compute-node.md): what the installer ships beside `node.exe` and a release build of
 * Codex, bundled into one minified file by `scripts/package-node.ts`. It pairs with the person's account by a code typed on the hosted
 * 「这台电脑」 card, signs in to the person's own ChatGPT in its own Codex home, and then relays the account's model runs (agent.ts). It
 * keeps no ledger, plans nothing and holds no Crossline logic beyond the relay: the Skills come from the server when it connects.
 *
 * Its one window is a page on this computer (127.0.0.1) that says what is missing and has the buttons; the program itself runs hidden.
 */
const appDir = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => { const at = args.indexOf(`--${name}`); return at >= 0 ? args[at + 1] : undefined; };
const home = process.env.CROSSLINE_NODE_HOME ?? path.join(process.env.LOCALAPPDATA ?? appDir, "Crossline Node");
const codexExe = process.env.CROSSLINE_NODE_CODEX ?? path.join(appDir, "codex", process.platform === "win32" ? "codex.exe" : "codex");
const codexHome = path.join(home, "codex-home");
// The installer's ffmpeg (scripts/package-node.ts) first on PATH: the Codex this program starts, and every command it runs, find it there.
const ffmpegDir = path.join(appDir, "ffmpeg");
if (existsSync(ffmpegDir)) process.env.PATH = `${ffmpegDir}${path.delimiter}${process.env.PATH ?? ""}`;
const stateFile = path.join(home, "node.json");
const tokenFile = path.join(home, "token.bin");
const lockFile = path.join(home, "node.lock");
const logFile = path.join(home, "logs", "node.log");
const PREFERRED_PORT = 47391;
/** Run by the tray (`--tray`): events go to stdout as JSON lines, commands come from stdin. */
const tray = flag("tray");
const emit = (event: Record<string, unknown>) => { if (tray) process.stdout.write(`${JSON.stringify(event)}\n`); };
/** What this build is and where it updates from: written by scripts/package-node.ts. */
const release = (() => {
  try { return JSON.parse(readFileSync(path.join(appDir, "release.json"), "utf8")) as { version?: string; updateFeed?: string }; } catch { return {}; }
})();
mkdirSync(path.dirname(logFile), { recursive: true });
mkdirSync(codexHome, { recursive: true });

function log(event: Record<string, unknown>): void {
  try {
    if (existsSync(logFile) && statSync(logFile).size > 5 * 1_048_576) renameSync(logFile, `${logFile}.1`);
    appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
  } catch { /* a log that cannot be written is no reason to stop */ }
}

/** `shell`: 「允许在这台电脑上执行命令（shell 助手）」, the person's own switch here, off unless turned on (docs/compute-node.md P3). */
type State = { site: string; paired?: { at: string; host: string }; shell?: boolean;
  /** The three-way level that replaced `shell` (docs/plans/remote-control-1122.md §7.1); a kept `shell: true` reads as 「无人值守」. */
  level?: RemoteLevel };
const readState = (): State => { try { return JSON.parse(readFileSync(stateFile, "utf8")) as State; } catch { return { site: "https://app.crossline.lol" }; } };
const writeState = (state: State) => writeFileSync(stateFile, JSON.stringify(state, null, 2));
let state = readState();
if (option("site")) { state = { ...state, site: new URL(option("site")!).origin }; writeState(state); }

// ── The token, kept with Windows' own data protection (only this Windows user can read it) ─────────────────────────────────────────
const DPAPI = (verb: "Protect" | "Unprotect") => `Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd());`
  + `[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${verb}($b,$null,'CurrentUser')))`;
function dpapi(verb: "Protect" | "Unprotect", data: Buffer): Buffer {
  if (process.platform !== "win32") return data;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", DPAPI(verb)], { input: data.toString("base64"), encoding: "utf8", windowsHide: true });
  if (result.status !== 0) throw new Error(`DPAPI_${verb.toUpperCase()}_FAILED`);
  return Buffer.from(result.stdout.trim(), "base64");
}
/** Read once at start and kept in memory: unprotecting starts PowerShell, and the page asks for the state every few seconds. */
let token: string | undefined = (() => { try { return dpapi("Unprotect", readFileSync(tokenFile)).toString("utf8") || undefined; } catch { return undefined; } })();
const readToken = () => token;
const saveToken = (value: string) => { writeFileSync(tokenFile, dpapi("Protect", Buffer.from(value, "utf8")), { mode: 0o600 }); token = value; };
const forgetToken = () => { rmSync(tokenFile, { force: true }); token = undefined; };
/**
 * The account's sensitive profile items (docs/plans/harness-1125.md §9.3): one DPAPI file each under `vault/`, only on Windows — off it
 * there is no data protection and nothing is written in plain text, so the node offers no vault.
 */
const vaultDir = path.join(home, "vault");
const vaultFile = (name: string) => path.join(vaultDir, `${name.replace(/[^a-z0-9_-]/gi, "_")}.bin`);
const vault: NodeVault | undefined = process.platform === "win32" ? {
  read: async (name) => { const file = vaultFile(name); if (!existsSync(file)) return undefined; return dpapi("Unprotect", readFileSync(file)).toString("utf8"); },
  write: async (name, value) => { mkdirSync(vaultDir, { recursive: true }); writeFileSync(vaultFile(name), dpapi("Protect", Buffer.from(value, "utf8")), { mode: 0o600 }); },
  remove: (name) => { rmSync(vaultFile(name), { force: true }); }
} : undefined;

// ── Codex, in this program's own home ───────────────────────────────────────────────────────────────────────────────────────────
function appServer(): AppServerLines {
  // Its sign-in is kept in Windows' credential store (an encrypted file whose key is there), not a plain auth.json a command could print.
  const store = process.platform === "win32" ? ["-c", 'cli_auth_credentials_store="keyring"'] : [];
  const child = spawn(codexExe, [...NODE_RUNTIME_FLAGS, ...store, "app-server", "--listen", "stdio://", "--strict-config"], {
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { ...process.env, CODEX_HOME: codexHome } });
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
const codexVersion = (() => {
  const result = spawnSync(codexExe, ["--version"], { encoding: "utf8", windowsHide: true });
  return result.status === 0 ? result.stdout.trim() : "";
})();

/** A short-lived runtime for reading and starting the sign-in (the relay's runtime starts only once signed in and paired). */
const control = <T>(work: Parameters<typeof withControl<T>>[1]) => withControl(appServer, work);

let account: { email?: string; type?: string } | null | undefined;
let login: { state: "pending" | "failed"; authUrl?: string; message?: string } | undefined;
async function readAccount(): Promise<void> {
  account = await control(async (request) => (await request("account/read", { refreshToken: false })).account as typeof account ?? null)
    .catch((error: unknown) => { log({ type: "node.account_read_failed", message: error instanceof Error ? error.message : String(error) }); return account ?? null; });
}
/**
 * An OpenAI API key instead of a ChatGPT sign-in (the owner, 2026-10-23: 「节点也要支持 api key」): handed to this program's own Codex,
 * which keeps it in its own home (`auth.json` under `codex-home`, this Windows user's folder). It never leaves this computer, is never
 * written to the log and never echoed back; runs on it are billed to that key.
 */
async function loginWithApiKey(apiKey: string): Promise<{ ok: boolean; message?: string }> {
  const signed = await loginNodeWithApiKey(appServer, apiKey);
  if (!signed.ok) return signed;
  login = undefined;
  account = signed.account;
  log({ type: "node.signed_in", with: "api_key" });
  reconcile();
  return { ok: true };
}
async function logout(): Promise<void> {
  agent?.stop(); agent = undefined;
  await control((request) => request("account/logout", {})).catch(() => undefined);
  account = null;
  log({ type: "node.signed_out" });
}

function startLogin(): Promise<string | undefined> {
  return new Promise((resolveUrl) => {
    login = { state: "pending" };
    void control(async (request, notified) => {
      const done = notified("account/login/completed");
      const started = await request("account/login/start", { type: "chatgpt", appBrand: "codex", codexStreamlinedLogin: true, useHostedLoginSuccessPage: true });
      const authUrl = typeof started.authUrl === "string" ? started.authUrl : undefined;
      login = { state: "pending", ...(authUrl ? { authUrl } : {}) };
      resolveUrl(authUrl);
      if (authUrl) openInBrowser(authUrl);
      const finished = await Promise.race([done, new Promise<Record<string, unknown>>((resolve) => setTimeout(() => resolve({ success: false, error: "timeout" }), 15 * 60_000))]);
      if (finished.success !== true) throw new Error(String(finished.error ?? "登录没有完成"));
    }).then(async () => { login = undefined; await readAccount(); log({ type: "node.signed_in" }); reconcile(); })
      .catch((error: unknown) => { login = { state: "failed", message: error instanceof Error ? error.message.slice(0, 120) : "登录没有完成" }; resolveUrl(undefined); });
  });
}

function openInBrowser(url: string): void {
  // CROSSLINE_NODE_NO_BROWSER: the smoke check (scripts/node-standalone-check.ts) runs it without opening windows.
  if (!/^https?:\/\//.test(url) || process.env.CROSSLINE_NODE_NO_BROWSER === "1") return;
  if (process.platform === "win32") spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  else spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
}

// ── Pairing ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
let pairing: { code: string; expiresAt: string } | undefined;
let pairingError: string | undefined;
let pairingLoop = false;
async function pair(): Promise<void> {
  if (pairingLoop) return;
  pairingLoop = true;
  try {
    while (!readToken()) {
      const started = await fetch(new URL("/api/node/pair", state.site), { method: "POST", headers: { "content-type": "application/json" },
        // What the person sees before binding this computer: its name, system, this program's version and whether the shell is on.
        body: JSON.stringify({ host: hostname(), os: `${osType()} ${osRelease()}`, version: release.version ?? "", shell: levelOf(state) === "unattended" }), signal: AbortSignal.timeout(20_000) }).then((response) => response.json() as Promise<{ ok?: boolean; id?: string; code?: string; expiresAt?: string }>)
        .catch(() => undefined);
      if (!started?.ok || !started.id || !started.code) { pairingError = "连不上网页版，稍后自动重试"; pairing = undefined; await sleep(30_000); continue; }
      pairingError = undefined;
      pairing = { code: started.code, expiresAt: started.expiresAt ?? "" };
      log({ type: "node.pair_code" });
      for (;;) {
        await sleep(3_000);
        const answer = await fetch(new URL(`/api/node/pair?id=${encodeURIComponent(started.id)}`, state.site), { signal: AbortSignal.timeout(20_000) })
          .then((response) => response.json() as Promise<{ state?: string; token?: string }>).catch(() => undefined);
        if (answer?.state === "approved" && answer.token) {
          saveToken(answer.token);
          state = { ...state, paired: { at: new Date().toISOString(), host: hostname() } };
          writeState(state);
          pairing = undefined;
          log({ type: "node.paired" });
          break;
        }
        if (answer?.state === "expired") break;
      }
    }
  } finally { pairingLoop = false; }
  reconcile();
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ── The relay, once paired and signed in ──────────────────────────────────────────────────────────────────────────────────────
let agent: ReturnType<typeof startNodeAgent> | undefined;
/**
 * 「暂停算力」 from the tray: the relay stops (the site's runs go back to the server, as when the computer is off) until 继续 or the next
 * start. Pairing and the sign-in are kept.
 */
let paused = false;
function reconcile(): void {
  const current = readToken();
  if (!current) { agent?.stop(); agent = undefined; void pair(); return; }
  if (!account) return;
  if (paused) { if (agent) { agent.stop(); agent = undefined; log({ type: "node.paused" }); } return; }
  if (!agent) {
    agent = startNodeAgent({ url: state.site, token: current, dir: path.join(home, "relay"), spawn: appServer, host: hostname(), role: "standalone", level: levelOf(state), remoteDir: home,
      browsers: createNodeBrowsers({ profilesDir: path.join(home, "browser-profiles"), ...(vault ? { vault } : {}) }),
      log: (event) => log(event) });
    log({ type: "node.relay_started" });
  }
}
// A token the site no longer accepts (解除配对 there) sends the program back to pairing.
setInterval(() => {
  const status = agent?.status();
  if (status?.state === "refused" && TOKEN_GONE.has(status.code ?? "")) {
    log({ type: "node.token_revoked" });
    agent?.stop(); agent = undefined;
    forgetToken();
    state = { site: state.site }; writeState(state);
    reconcile();
  }
}, 10_000).unref();

// ── The page ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────
function view() {
  return { site: state.site, host: hostname(), codex: codexVersion, paired: Boolean(readToken()), pairedAt: state.paired?.at ?? null,
    code: pairing?.code ?? null, codeExpires: pairing?.expiresAt ?? null, pairingError: pairingError ?? null,
    account: account ? { email: account.email ?? "", type: account.type ?? "" } : null, accountKnown: account !== undefined,
    login: login ?? null, node: agent?.status() ?? null, paused, shell: levelOf(state) === "unattended", level: levelOf(state),
    remote: { ...remoteLocalView(home), session: agent?.remote()?.status().session ?? null } };
}

const PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Crossline 节点</title><style>
:root{color-scheme:light dark;--ink:#1c1b19;--muted:#55524d;--paper:#fbfaf7;--line:#d9d5cc;--accent:#2f5d50}
@media (prefers-color-scheme:dark){:root{--ink:#ecebe7;--muted:#b8b4ab;--paper:#171614;--line:#3a3833;--accent:#7fb8a6}}
body{margin:0;background:var(--paper);color:var(--ink);font:14px/1.6 Arial,"Microsoft YaHei",sans-serif}
main{max-width:560px;margin:32px auto;padding:0 16px}h1{font-size:20px;margin:0 0 4px}p{margin:4px 0}small,.muted{color:var(--muted);font-size:13px}
section{border:1px solid var(--line);border-radius:8px;padding:14px 16px;margin:14px 0}h2{font-size:15px;margin:0 0 6px}
.code{font:600 32px/1.2 Consolas,monospace;letter-spacing:4px;margin:8px 0}.ok{color:var(--accent);font-weight:600}
button{font:inherit;padding:6px 14px;border-radius:6px;border:1px solid var(--line);background:transparent;color:var(--ink);cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--paper)}</style></head><body><main>
<h1>Crossline 节点</h1><p class="muted">这台电脑用本人自己的 ChatGPT，替网页版跑本账号的模型工作。账本和计划都在网页版，这里不保存。</p>
<section><h2>1. 配对</h2><div id="pair"></div></section>
<section><h2>2. 登录</h2><div id="login"></div>
<div id="keyform" style="display:none;margin-top:10px"><p class="muted">或者用 OpenAI 的 API key（按用量计费，花在这个 key 上；key 只存在这台电脑的 Codex 里，不发到网页版）：</p>
<p><input id="apikey" type="password" autocomplete="off" spellcheck="false" placeholder="sk-…" style="font:inherit;padding:5px 8px;width:22em;max-width:100%">
<button id="usekey">用 API key 登录</button></p><p class="muted" id="keynote"></p></div></section>
<section><h2>3. 运行状态</h2><div id="node"></div></section>
<section><h2>4. 执行命令（可选）</h2><p class="muted">「只从手机遥控」：只有本人在已配对的手机上签名的会话能在这台电脑上执行命令。「无人值守」：网页版的助手也可以在节点自己的任务文件夹里执行命令（剪辑、转码、跑脚本、生长工作流），每条命令先经过同一套检查。发送、报名和付款的最后一步始终留给本人。命令以这台电脑当前用户的身份运行。</p>
<p><label><input type="radio" name="level" value="off"> 关</label> <label><input type="radio" name="level" value="remote"> 只从手机遥控</label> <label><input type="radio" name="level" value="unattended"> 无人值守</label></p></section>
<section id="remotebox"><h2>5. 从手机遥控</h2><div id="remote"></div></section>
<p><small id="meta"></small></p><p><button id="quit">退出节点</button></p></main>
<script>
const post=(p)=>fetch(p,{method:"POST",headers:{"x-crossline-node":"1"}}).then(r=>r.json());
const esc=(t)=>String(t??"").replace(/[&<>"']/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const $=(id)=>document.getElementById(id);
const words={ready:"已接入：网页版把本账号的模型工作交给这台电脑",connecting:"正在连接网页版",waiting:"连接断开，稍后自动重连",refused:"网页版没有接受",off:"未运行"};
async function load(){const v=await fetch("/status",{cache:"no-store"}).then(r=>r.json()).catch(()=>null);if(!v)return;
$("pair").innerHTML=v.paired?'<p class="ok">已配对</p><p class="muted">在网页版「这台电脑」可以解除。</p><button id="unpair">在这台电脑上解除配对</button>'
:v.code?'<p>在网页版 设置 → 账户与设备 →「这台电脑」的「独立节点」填入：</p><div class="code">'+esc(v.code)+'</div><p class="muted">十分钟内有效，过期自动换新。</p>'
:'<p class="muted">'+esc(v.pairingError||"正在向网页版要配对码……")+'</p>';
$("keyform").style.display=v.account||!v.accountKnown||(v.login&&v.login.state==="pending")?"none":"block";
$("login").innerHTML=v.account?'<p class="ok">已登录'+(v.account.type==="apiKey"?"（API key）":" "+esc(v.account.email))+'</p><button id="signout">退出登录 / 换账号</button>':!v.accountKnown?'<p class="muted">正在读取……</p>'
:v.login&&v.login.state==="pending"?'<p>浏览器已打开 ChatGPT 登录页，登录后这里自动更新。</p>'+((v.login.authUrl||"").startsWith("https://")?'<p><a href="'+esc(v.login.authUrl)+'" target="_blank" rel="noreferrer">没打开就点这里</a></p>':'')
:'<p>用本人的 ChatGPT 账号登录，模型工作花的是这个账号的额度。</p>'+(v.login&&v.login.message?'<p class="muted">上次没有完成：'+esc(v.login.message)+'</p>':'')+'<button class="primary" id="signin">登录 ChatGPT</button>';
const n=v.node;$("node").innerHTML=!v.paired||!v.account?'<p class="muted">配对并登录后自动开始。</p>':v.paused?'<p>已暂停：模型工作暂时回到服务器。托盘菜单的「继续提供算力」可以恢复。</p>':'<p>'+(n?words[n.state]||n.state:"正在启动")+(n&&n.message?"（"+esc(n.message)+"）":"")+'</p><p class="muted">电脑关机或断网时，模型工作自动回到服务器。</p>';
for(const r of document.querySelectorAll('input[name=level]'))r.checked=r.value===v.level;
const R=v.remote;$("remotebox").style.display=v.level==="off"?"none":"block";
$("remote").innerHTML=(R.session?'<p class="ok">进行中的会话：'+esc(R.session.folder)+'</p><button id="rdisc">断开遥控</button>':'')
+(R.phones.length?'<p>已配对的手机：</p>'+R.phones.map(p=>'<p>'+esc(p.label)+' · <code>'+esc(p.groups)+'</code> <button data-rm="'+esc(p.id)+'">移除</button></p>').join(""):'<p class="muted">还没有配对的手机。</p>')
+(R.pairing?(R.pairing.candidate?'<p>手机上显示的指纹应为：</p><div class="code" style="font-size:20px">'+esc(R.pairing.candidate.groups)+'</div><p>一致才点确认。</p><button class="primary" id="rconfirm" data-id="'+esc(R.pairing.candidate.id)+'">确认添加「'+esc(R.pairing.candidate.label)+'」</button> <button id="rcancel">取消</button>'
:'<p>在手机上打开网页版 设置 →「这台电脑」→「用这部手机遥控」，输入：</p><div class="code">'+esc(R.pairing.code)+'</div><button id="rcancel">取消</button>'):'<p><button id="radd">添加手机</button></p>')
+'<p class="muted">遥控可用的文件夹（每行一个完整路径；不填时会话只在自己的临时文件夹里工作）：</p><p><textarea id="rfolders" rows="3" style="width:100%;font:inherit">'+esc(R.folders.join("
"))+'</textarea></p><p><button id="rsave">保存文件夹</button> <span class="muted" id="rnote"></span></p>'
+'<p class="muted">审计日志：'+R.chain.lines+' 条，'+(R.chain.ok?'哈希链完整':'第 '+R.chain.brokenAt+' 条之后对不上')+'</p>';
const rp=(b)=>fetch("/remote",{method:"POST",headers:{"x-crossline-node":"1","content-type":"application/json"},body:JSON.stringify(b)}).then(r=>r.json()).then(a=>{if(a&&a.message)$("rnote").textContent=a.message;load();});
const q=(id,f)=>{const e=$(id);if(e)e.onclick=f;};q("radd",()=>rp({pair:"start"}));q("rcancel",()=>rp({pair:"cancel"}));q("rdisc",()=>rp({disconnect:true}));
q("rconfirm",(e)=>rp({confirm:e.target.dataset.id}));q("rsave",()=>rp({folders:$("rfolders").value.split("
")}));
for(const b of document.querySelectorAll("[data-rm]"))b.onclick=()=>rp({remove:b.dataset.rm});
$("meta").textContent=v.host+" · "+(v.codex||"Codex 未找到")+" · "+v.site;
const s=$("signin");if(s)s.onclick=()=>post("/login").then(load);const o=$("signout");if(o)o.onclick=()=>post("/logout").then(load);const u=$("unpair");if(u)u.onclick=()=>post("/unpair").then(load);}
for(const r of document.querySelectorAll('input[name=level]'))r.onchange=(e)=>fetch("/shell",{method:"POST",headers:{"x-crossline-node":"1","content-type":"application/json"},body:JSON.stringify({level:e.target.value})}).then(load);
$("usekey").onclick=()=>{const k=$("apikey").value;$("keynote").textContent="正在验证……";
fetch("/login-key",{method:"POST",headers:{"x-crossline-node":"1","content-type":"application/json"},body:JSON.stringify({apiKey:k})}).then(r=>r.json())
.then(a=>{$("apikey").value="";$("keynote").textContent=a.ok?"":a.message||"没有登录";load();});};
$("quit").onclick=()=>post("/quit").then(()=>{document.body.innerHTML='<main><p>节点已退出。从开始菜单的「Crossline 节点」可以再次启动。</p></main>'});
load();setInterval(load,3000);</script></body></html>`;

let port = 0;
const server = createServer((request, response) => void handle(request, response).catch(() => { if (!response.headersSent) response.writeHead(500).end(); }));
async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  // Only this computer's own browser at this exact address: another site cannot drive it, and a rebinding host name is refused.
  if (request.headers.host !== `127.0.0.1:${port}`) { response.writeHead(421).end(); return; }
  const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
  const json = (status: number, body: unknown) => { response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); response.end(JSON.stringify(body)); };
  if (request.method === "GET" && url.pathname === "/") { response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); response.end(PAGE); return; }
  if (request.method === "GET" && url.pathname === "/status") { json(200, view()); return; }
  if (request.method !== "POST" || request.headers["x-crossline-node"] !== "1") { json(404, {}); return; }
  if (url.pathname === "/login") { json(200, { authUrl: await startLogin() ?? null }); return; }
  if (url.pathname === "/login-key") {
    const body = await readBody(request);
    const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    if (!API_KEY_SHAPE.test(apiKey)) { json(400, { ok: false, message: "这不像 OpenAI 的 API key（以 sk- 开头）" }); return; }
    json(200, await loginWithApiKey(apiKey));
    return;
  }
  if (url.pathname === "/logout") { await logout(); json(200, view()); return; }
  if (url.pathname === "/shell") {
    const body = await readBody(request);
    const level: RemoteLevel = body.level === "remote" || body.level === "unattended" ? body.level : body.level === undefined && body.on === true ? "unattended" : "off";
    if (level !== levelOf(state)) {
      const { shell: _old, ...rest } = state;
      state = { ...rest, level }; writeState(state);
      // The hub hears the level in the next `hello`: the relay (and every session from the phone) starts again with it.
      agent?.stop(); agent = undefined; reconcile();
      log({ type: "node.level", level });
    }
    json(200, view()); return;
  }
  // Remote control, set only here (docs/plans/remote-control-1122.md §5.1, §7.2): phones, session folders, 「断开遥控」.
  if (url.pathname === "/remote") {
    const body = await readBody(request);
    if (body.disconnect === true) { agent?.remote()?.stopAll("computer"); json(200, view()); return; }
    const action = body.pair === "start" || body.pair === "cancel" ? { pair: body.pair } : typeof body.confirm === "string" ? { confirm: body.confirm }
      : typeof body.remove === "string" ? { remove: body.remove } : Array.isArray(body.folders) ? { folders: body.folders } : undefined;
    if (!action) { json(400, { ok: false }); return; }
    if ("pair" in action && action.pair === "start" && levelOf(state) === "off") { json(400, { ok: false, message: "先选「只从手机遥控」或「无人值守」" }); return; }
    const done = remoteLocalAction(home, action as RemoteLocalAction);
    if ("remove" in action) agent?.remote()?.stopAll("phone_removed");
    json(done.ok ? 200 : 400, done.ok ? view() : { ok: false, message: done.message }); return;
  }
  if (url.pathname === "/refresh") { await readAccount(); reconcile(); json(200, view()); return; }
  if (url.pathname === "/unpair") {
    agent?.stop(); agent = undefined; forgetToken(); state = { site: state.site }; writeState(state); reconcile();
    json(200, view()); return;
  }
  if (url.pathname === "/quit") { json(200, {}); shutdown(); return; }
  json(404, {});
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) { size += (chunk as Buffer).length; if (size > 4096) return {}; chunks.push(chunk as Buffer); }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch { return {}; }
}

function shutdown(): void {
  agent?.stop();
  try { if ((JSON.parse(readFileSync(lockFile, "utf8")) as { pid?: number }).pid === process.pid) rmSync(lockFile, { force: true }); } catch { /* gone */ }
  setTimeout(() => process.exit(0), 300);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// One copy at a time: a second start (the shortcut clicked again) only opens the running copy's page.
function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } }
try {
  const held = JSON.parse(readFileSync(lockFile, "utf8")) as { pid?: number; port?: number };
  if (held.pid && held.pid !== process.pid && alive(held.pid)) {
    if (!flag("autostart") && held.port) openInBrowser(`http://127.0.0.1:${held.port}/`);
    process.exit(0);
  }
} catch { /* no lock: this is the one */ }

await new Promise<void>((resolve) => {
  // Taken: any free port a browser will open (port 0 alone can draw one it refuses, such as 6665).
  server.once("error", () => { void listenForBrowser(server).then(() => resolve()); });
  server.listen(PREFERRED_PORT, "127.0.0.1", resolve);
});
port = (server.address() as { port: number }).port;
writeFileSync(lockFile, JSON.stringify({ pid: process.pid, port }));
log({ type: "node.started", port, codex: codexVersion, site: state.site });

// ── The tray (installer/node-tray/CrosslineNode.cs) ─────────────────────────────────────────────────────────────────────────────
// Started by the tray with `--tray`: commands come in on stdin, one JSON event per line goes out on stdout — the launcher's protocol
// (docs/local-installer.md). The tray closing stdin, or being killed, ends the program.
if (tray) {
  const pageUrl = `http://127.0.0.1:${port}/`;
  emit({ type: "ready", page: pageUrl, site: state.site, helper: new URL("/helper?pet=1", state.site).toString(), version: release.version ?? "" });
  let said = "";
  const sayStatus = () => {
    const status = agent?.status();
    const now = { type: "status", paired: Boolean(readToken()), signedIn: Boolean(account), paused, state: status?.state ?? "off", site: state.site };
    const text = JSON.stringify(now);
    if (text !== said) { said = text; process.stdout.write(`${text}\n`); }
  };
  sayStatus();
  setInterval(sayStatus, 3_000).unref();
  setTimeout(() => void checkUpdate(false), 60_000).unref();
  setInterval(() => void checkUpdate(false), 6 * 3600_000).unref();
  const commands = createInterface({ input: process.stdin });
  commands.on("line", (line) => {
    const command = line.trim();
    if (command === "open") openInBrowser(pageUrl);
    else if (command === "pause") { paused = true; reconcile(); sayStatus(); }
    else if (command === "resume") { paused = false; log({ type: "node.resumed" }); reconcile(); sayStatus(); }
    else if (command === "check-update") void checkUpdate(true);
    else if (command === "install-update") void installUpdate();
    else if (command === "quit") shutdown();
  });
  commands.on("close", shutdown);
}

// Told to the tray first (above), so its menu and the 小帮手 window do not wait for Codex to answer.
await readAccount();
reconcile();
// Started by the person (not at sign-in), or with something still to do: the page opens.
if (!flag("autostart") || !readToken() || !account) openInBrowser(`http://127.0.0.1:${port}/`);

// ── Updates: the same signed manifests as the launcher's (apps/launcher/src/update.ts, product `crossline-node`) ──────────────────
// The node never runs an installer itself: once the download matches the signed manifest, the tray is told where it is, stops this
// program and runs it silently.
let offered: UpdateManifest | undefined;
let updating = false;
async function checkUpdate(asked: boolean): Promise<void> {
  if (!release.updateFeed || !release.version) { if (asked) emit({ type: "update-failed", code: "UPDATE_FEED_NOT_CONFIGURED" }); return; }
  try {
    const found = await checkForUpdate(release.updateFeed, release.version, { product: "crossline-node" });
    offered = found.kind === "update" ? found.manifest : undefined;
    if (found.kind === "update") emit({ type: "update-available", version: found.manifest.version });
    else if (found.kind === "discontinued") emit({ type: "update-discontinued", notice: found.notice, ...(found.link ? { link: found.link } : {}) });
    else if (asked) emit({ type: "update-none" });
  } catch (error) {
    log({ type: "node.update_check_failed", code: error instanceof Error ? error.message : "UPDATE_FAILED" });
    if (asked) emit({ type: "update-failed", code: error instanceof Error ? error.message : "UPDATE_FAILED" });
  }
}
async function installUpdate(): Promise<void> {
  if (updating) return;
  if (!offered) { await checkUpdate(true); if (!offered) return; }
  updating = true;
  try {
    const installer = await downloadInstaller(offered, home, { fileName: "Crossline-Node-Setup" });
    log({ type: "node.update_ready", version: offered.version });
    emit({ type: "update-ready", path: installer, version: offered.version });
  } catch (error) {
    updating = false;
    emit({ type: "update-failed", code: error instanceof Error ? error.message : "UPDATE_FAILED" });
  }
}
