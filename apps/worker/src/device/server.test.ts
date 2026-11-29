import { afterEach, expect, test } from "vitest";
import { signCapability } from "@crossline/codex/capability";
import type { AppServerLines } from "../node/agent";
import { createDeviceCodexAccount } from "./codex-account";
import { startDeviceServer, type DeviceServerOptions } from "./server";

const servers: Array<{ stop: () => Promise<void> }> = [];
afterEach(async () => { for (const server of servers.splice(0)) await server.stop(); });

const base = { folders: {} as never, transcription: { status: async () => ({}), download: async () => ({}) },
  link: { handle: async () => undefined } } satisfies Partial<DeviceServerOptions>;

/** A stand-in for this computer's `codex app-server`: one per spawn, answering the sign-in methods. */
function fakeCodex() {
  const state = { account: null as Record<string, unknown> | null, spawned: 0, running: 0, methods: [] as string[] };
  let complete: (() => void) | undefined;
  const spawn = (): AppServerLines => {
    state.spawned += 1; state.running += 1;
    let handler: (line: string) => void = () => {};
    const send = (message: unknown) => queueMicrotask(() => handler(JSON.stringify(message)));
    return {
      onLine: (next) => { handler = next; },
      onExit: () => {},
      stop: () => { state.running -= 1; },
      write: (line) => {
        const message = JSON.parse(line) as { id?: number; method: string; params?: { loginId?: string } };
        if (message.id === undefined) return;
        state.methods.push(message.method);
        const answer = (result: unknown) => send({ id: message.id, result });
        if (message.method === "initialize") answer({});
        else if (message.method === "account/read") answer({ account: state.account, requiresOpenaiAuth: !state.account });
        else if (message.method === "account/login/start") {
          answer({ type: "chatgpt", loginId: "login-1", authUrl: "https://auth.example.test/oauth" });
          complete = () => {
            state.account = { type: "chatgpt", email: "person@example.test", planType: "plus" };
            send({ method: "account/login/completed", params: { loginId: "login-1", success: true } });
          };
        } else if (message.method === "account/login/cancel") answer({ status: "canceled" });
        else if (message.method === "account/logout") { state.account = null; answer({}); }
        else send({ id: message.id, error: { message: `unexpected ${message.method}` } });
      }
    };
  };
  return { state, spawn, complete: () => complete?.() };
}

const until = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5)); };

test("the device server hands remote control to the link service, as it does the link and the node switch", async () => {
  const handled: string[] = [];
  const server = await startDeviceServer({ ...base, port: 0, capabilitySecret: undefined,
    link: { handle: async (method, pathname) => { handled.push(`${method} ${pathname}`); return { status: 200, body: { ok: true } }; } } });
  servers.push(server);
  for (const route of ["/v1/device/link", "/v1/device/node", "/v1/device/remote"])
    expect((await fetch(`${server.url}${route}`)).status, route).toBe(200);
  expect(handled).toEqual(["GET /v1/device/link", "GET /v1/device/node", "GET /v1/device/remote"]);
  // Anything that would run a model still answers DEVICE_MODE.
  const other = await fetch(`${server.url}/v1/codex/models`);
  expect(other.status).toBe(404);
  expect(((await other.json()) as { blocker: { code: string } }).blocker.code).toBe("DEVICE_MODE");
});

test("the installed copy's sign-in works on a linked computer: the bootstrap reads, starts and finishes a ChatGPT login here", async () => {
  const SECRET = "device-secret";
  const codex = fakeCodex();
  const accounts: unknown[] = [];
  const server = await startDeviceServer({ ...base, port: 0, capabilitySecret: SECRET,
    codex: createDeviceCodexAccount({ spawn: codex.spawn, onAccount: (account) => accounts.push(account) }) });
  servers.push(server);
  const { supervisorBootId } = await (await fetch(`${server.url}/v1/codex/status`)).json() as { supervisorBootId: string };
  // Signed as `bootstrapSupervisor` signs: the empty workspace, before anyone has a session.
  const call = (method: "GET" | "POST", pathname: string, body?: unknown, workspaceId = "") => fetch(`${server.url}${pathname}`, { method,
    headers: { "content-type": "application/json", "x-crossline-capability": signCapability({ principalId: "installer-bootstrap", workspaceId, role: "owner",
      operation: `${method} ${pathname}`, requestId: "r", supervisorBootId }, SECRET) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  expect((await fetch(`${server.url}/v1/codex/account`)).status).toBe(401);
  expect(await (await call("GET", "/v1/codex/account")).json()).toEqual({ account: null, requiresOpenaiAuth: true });
  // A second read inside the cache window starts no second runtime.
  await call("GET", "/v1/codex/account");
  expect(codex.state.spawned).toBe(1);

  const started = await call("POST", "/v1/codex/login", { type: "chatgpt" });
  expect(started.status).toBe(200);
  expect(await started.json()).toEqual({ type: "chatgpt", loginId: "login-1", authUrl: "https://auth.example.test/oauth" });
  // 「重新打开 ChatGPT 登录页」 gets the same page back, from the runtime already waiting for it.
  expect(await (await call("POST", "/v1/codex/login", { type: "chatgpt" })).json()).toMatchObject({ loginId: "login-1" });
  expect(codex.state.methods.filter((method) => method === "account/login/start")).toHaveLength(1);
  // Only a ChatGPT sign-in starts here; an API key or a device code is not this server's.
  expect((await call("POST", "/v1/codex/login", { type: "apiKey", apiKey: "sk-x" })).status).toBe(404);

  codex.complete();
  await until(() => codex.state.running === 0);
  expect(await (await call("GET", "/v1/codex/account")).json()).toEqual({
    account: { type: "chatgpt", email: "person@example.test", planType: "plus" }, requiresOpenaiAuth: false });
  expect(accounts.at(-1)).toEqual({ type: "chatgpt", email: "person@example.test", planType: "plus" });
  expect((await call("POST", "/v1/codex/login/cancel")).status).toBe(409);

  // Sign-out is the bootstrap's alone: a signed-in workspace's request is not answered.
  expect((await call("POST", "/v1/codex/logout", undefined, "ws-1")).status).toBe(404);
  const out = await call("POST", "/v1/codex/logout");
  expect(await out.json()).toEqual({ ok: true });
  expect(await (await call("GET", "/v1/codex/account")).json()).toEqual({ account: null, requiresOpenaiAuth: true });
  expect(accounts.at(-1)).toBeNull();
  expect(codex.state.running).toBe(0);
});

test("a pending ChatGPT sign-in is cancelled on its own runtime, which then stops", async () => {
  const codex = fakeCodex();
  const server = await startDeviceServer({ ...base, port: 0, capabilitySecret: undefined, codex: createDeviceCodexAccount({ spawn: codex.spawn }) });
  servers.push(server);
  await fetch(`${server.url}/v1/codex/login`, { method: "POST" });
  expect(codex.state.running).toBe(1);
  const cancel = await fetch(`${server.url}/v1/codex/login/cancel`, { method: "POST" });
  expect(cancel.status).toBe(200);
  expect(await cancel.json()).toEqual({ status: "canceled" });
  await until(() => codex.state.running === 0);
  expect(codex.state.running).toBe(0);
  // A browser page cannot drive it.
  expect((await fetch(`${server.url}/v1/codex/login`, { method: "POST", headers: { origin: "https://evil.example" } })).status).toBe(403);
});

test("a Codex that cannot start fails the read instead of leaving the sign-in page waiting on it", async () => {
  const spawn = (): AppServerLines => {
    let exited: () => void = () => {};
    queueMicrotask(() => exited());
    return { onLine: () => {}, onExit: (handler) => { exited = handler; }, stop: () => {}, write: () => {} };
  };
  const server = await startDeviceServer({ ...base, port: 0, capabilitySecret: undefined, codex: createDeviceCodexAccount({ spawn }) });
  servers.push(server);
  expect((await fetch(`${server.url}/v1/codex/account`)).status).toBe(500);
});
