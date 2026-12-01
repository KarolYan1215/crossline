import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CrosslineStore } from "@crossline/db";
import type { AccessContext } from "@crossline/core";
vi.mock("server-only", () => ({}));
const linked: { url?: string | undefined } = {};
vi.mock("./device-mode", () => ({ devicePrimaryUrl: () => linked.url }));
const supervisor = vi.hoisted(() => ({ calls: [] as Array<{ path: string; body: Record<string, unknown> }>, answer: undefined as unknown }));
vi.mock("./codex-runtime", () => ({
  CodexSupervisorRequestError: class extends Error { constructor(readonly status: number, readonly blocker: { code: string; message: string }) { super(blocker.message); } },
  requestCodexSupervisor: vi.fn(async (_ctx: AccessContext, pathname: string, init: RequestInit) => {
    supervisor.calls.push({ path: pathname, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    return supervisor.answer;
  })
}));
import { issueDeviceToken } from "./energy";
import { TEST_CTX } from "./test-support";
import { forwardsToPrimary, forwardToPrimary, REPLICA_FORWARDED_READS, REPLICA_LOCAL_ROUTES, REPLICA_REFUSED_ROUTES, replicaAccess } from "./replica";

const API = path.resolve(__dirname, "../app/api");
const routeFiles = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const full = path.join(dir, name);
  return statSync(full).isDirectory() ? routeFiles(full) : name === "route.ts" ? [full] : [];
});
const routeOf = (file: string) => path.relative(API, path.dirname(file)).split(path.sep).join("/");

let store: CrosslineStore;
let ctx: AccessContext;
beforeEach(() => {
  store = globalThis.crosslineStore = new CrosslineStore(":memory:");
  const { workspace } = store.createPrincipalWithWorkspace("owner", "个人");
  ctx = { ...TEST_CTX, workspaceId: workspace.id, principalId: store.getWorkspaceOwnerId(workspace.id)! };
  supervisor.calls.length = 0;
});
afterEach(() => { store.close(); globalThis.crosslineStore = undefined; linked.url = undefined; vi.unstubAllEnvs(); });

test("every listed route exists, and a route that reads its body before the session stays local", () => {
  for (const prefix of [...REPLICA_LOCAL_ROUTES, ...REPLICA_FORWARDED_READS, ...REPLICA_REFUSED_ROUTES])
    expect(existsSync(path.join(API, prefix)), prefix).toBe(true);
  // Forwarding reads the body itself; a route that read it first would forward nothing.
  for (const file of routeFiles(API)) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/export (?:async )?function (POST|PUT|PATCH|DELETE)[^{]*\{([\s\S]*?)resolveAccessContext/g))
      if (/request\.(?:json|text|formData|arrayBuffer)\(/.test(match[2]!)) expect(forwardsToPrimary(match[1]!, routeOf(file)), routeOf(file)).toBe(false);
  }
});

test("writes go to the site, this computer's own routes and ordinary reads stay here", () => {
  expect(forwardsToPrimary("POST", "work-orders/abc/execution")).toBe(true);
  expect(forwardsToPrimary("DELETE", "milestones/abc")).toBe(true);
  expect(forwardsToPrimary("POST", "settings/local-activity")).toBe(false);
  expect(forwardsToPrimary("POST", "sources/folders")).toBe(false);
  expect(forwardsToPrimary("POST", "device/link")).toBe(false);
  // The 代填隐私卡 is the site's (2026-12-01): its items and files are kept there and mirrored here; website logins stay here.
  expect(forwardsToPrimary("POST", "apply-profile/name_zh")).toBe(true);
  expect(forwardsToPrimary("POST", "apply-kit")).toBe(true);
  expect(forwardsToPrimary("POST", "apply-logins")).toBe(false);
  expect(forwardsToPrimary("GET", "work-orders")).toBe(false);
  expect(forwardsToPrimary("GET", "mail/accounts")).toBe(true);
  // Microsoft Graph runs on the hosted site per account (2026-11-29): both calendar sign-ins, and their status, are the site's.
  for (const route of ["calendar/write-login", "calendar/read-login"]) {
    expect(forwardsToPrimary("POST", route), route).toBe(true);
    expect(forwardsToPrimary("GET", route), route).toBe(true);
  }
  // A prefix is a whole path segment: `forms` does not swallow `formsx`, `forms/browser-use` stays here.
  expect(forwardsToPrimary("GET", "forms/browser-use")).toBe(false);
  expect(forwardsToPrimary("GET", "formsx")).toBe(false);
  // P3: the quota is the site's worker's; a folder picked in the browser is screened by the site's model (names only, as on the site).
  expect(forwardsToPrimary("GET", "runtime/quota")).toBe(true);
  expect(forwardsToPrimary("GET", "onboarding/quota")).toBe(true);
  expect(forwardsToPrimary("POST", "onboarding/sources/screen")).toBe(true);
  // The offline outbox replays through the same route: it is the site's.
  expect(forwardsToPrimary("POST", "commands")).toBe(true);
});

test("the site takes a forwarded request as the person's, only with the device token, never on the routes kept to the browser", () => {
  const token = issueDeviceToken(ctx, "device");
  const request = (route: string, headers: Record<string, string>) => new Request(`https://app.crossline.lol/api/${route}`, { method: "POST", headers });
  const replica = { authorization: `Bearer ${token}`, "x-crossline-replica": "1" };
  // Not the hosted beta: an installed copy never takes the header.
  expect(replicaAccess(request("work-orders/a/execution", replica))).toBeUndefined();
  vi.stubEnv("CROSSLINE_PUBLIC_BETA", "1");
  expect(replicaAccess(request("work-orders/a/execution", { authorization: `Bearer ${token}` }))).toBeUndefined();
  const taken = replicaAccess(request("work-orders/a/execution", replica));
  expect(taken && "ctx" in taken ? taken.ctx : undefined).toMatchObject({ workspaceId: ctx.workspaceId, principalId: ctx.principalId, authMethod: "replica" });
  for (const route of ["account/delete", "device/token", "mcp/tokens", "health/token", "auth/password"]) {
    const refused = replicaAccess(request(route, replica));
    expect(refused && "response" in refused ? refused.response.status : 0, route).toBe(403);
  }
  const wrong = replicaAccess(request("work-orders/a/execution", { ...replica, authorization: `Bearer ${"x".repeat(32)}` }));
  expect(wrong && "response" in wrong ? wrong.response.status : 0).toBe(401);
});

test("on a linked computer a write goes through the worker and its answer is the route's; an unlinked one keeps it", async () => {
  const post = () => new Request("http://127.0.0.1:14892/api/work-orders/a/execution?x=1", { method: "POST",
    headers: { "content-type": "application/json", origin: "http://127.0.0.1:14892", cookie: "session=secret" }, body: JSON.stringify({ action: "start" }) });
  expect(await forwardToPrimary(post(), ctx)).toBeUndefined();
  linked.url = "https://app.crossline.lol";
  supervisor.answer = { status: 409, contentType: "application/json", body: Buffer.from(JSON.stringify({ ok: false, code: "PROPOSAL_VERSION_CHANGED" })).toString("base64") };
  const answer = await forwardToPrimary(post(), ctx);
  expect(answer?.status).toBe(409);
  expect(await answer?.json()).toEqual({ ok: false, code: "PROPOSAL_VERSION_CHANGED" });
  expect(supervisor.calls[0]!.path).toBe("/v1/device/forward");
  const sent = supervisor.calls[0]!.body as { method: string; path: string; headers: Record<string, string>; body: string };
  expect(sent).toMatchObject({ method: "POST", path: "/api/work-orders/a/execution?x=1" });
  expect(JSON.parse(Buffer.from(sent.body, "base64").toString("utf8"))).toEqual({ action: "start" });
  // Never the cookie or the origin: the site's own checks see the worker's request.
  expect(Object.keys(sent.headers)).toEqual(["content-type"]);
  // This computer's own switch is not forwarded.
  expect(await forwardToPrimary(new Request("http://127.0.0.1:14892/api/settings/local-activity", { method: "POST", body: "{}" }), ctx)).toBeUndefined();
  // A body read before is refused rather than forwarded empty.
  const read = post();
  await read.text();
  expect((await forwardToPrimary(read, ctx))?.status).toBe(500);
});

test("a linked computer reads the quota from the site, not from its device server", async () => {
  const { readQuota } = await import("./quota");
  linked.url = "https://app.crossline.lol";
  supervisor.answer = { status: 200, contentType: "application/json", body: Buffer.from(JSON.stringify({ available: true, short: { usedPercent: 40 } })).toString("base64") };
  expect(await readQuota(ctx)).toEqual({ available: true, short: { usedPercent: 40 } });
  const sent = supervisor.calls.at(-1)!;
  expect(sent.path).toBe("/v1/device/forward");
  expect(sent.body).toMatchObject({ method: "GET", path: "/api/runtime/quota" });
});