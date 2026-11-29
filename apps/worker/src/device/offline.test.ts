import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import type { ForwardRequest } from "./forward";
import { createOfflineQueue, createReachability, OFFLINE_AFTER_MS, offlineCommand, offlinePayload } from "./offline";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => { const dir = mkdtempSync(path.join(tmpdir(), "crossline-offline-")); dirs.push(dir); return dir; };

const post = (route: string, body: unknown, contentType = "application/json"): ForwardRequest => ({ method: "POST", path: route,
  headers: { "content-type": contentType }, body: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)).toString("base64") });
const decode = (request: ForwardRequest) => JSON.parse(Buffer.from(request.body ?? "", "base64").toString("utf8")) as Record<string, unknown>;
const siteAnswer = (status: number, body: unknown) => ({ status: 200, body: { status, contentType: "application/json", body: Buffer.from(JSON.stringify(body)).toString("base64"), synced: true } });
const UNREACHABLE = { status: 502, body: { blocker: { code: "REPLICA_PRIMARY_UNREACHABLE", message: "fetch failed" } } };

test("the owner's list maps to command envelopes; everything else is not queued", async () => {
  expect(await offlinePayload(post("/api/work-orders/w1/execution", { action: "start", stepId: "s1" })))
    .toEqual({ type: "work_order.start", payload: { stepId: "s1", workOrderId: "w1" } });
  expect((await offlinePayload(post("/api/work-orders/w1/execution", { action: "complete", evidence: [] })))?.type).toBe("work_order.complete");
  expect((await offlinePayload(post("/api/asks/snooze", { askId: "a1", choice: "tomorrow" })))?.type).toBe("ask.snooze");
  expect((await offlinePayload(post("/api/conversation/turn", { text: " 明天找导师 ", files: [] })))).toEqual({ type: "conversation.note", payload: { text: "明天找导师" } });
  expect((await offlinePayload(post("/api/commands", { type: "task.capture", payload: { title: "买咖啡" } })))?.type).toBe("task.capture");
  const form = new FormData(); form.set("kind", "as_planned"); form.set("minutes", "30");
  // The body and its boundary from the same encoding.

  const one = new Response(form);
  const confirmRequest: ForwardRequest = { method: "POST", path: "/api/confirm/m1", headers: { "content-type": one.headers.get("content-type")! },
    body: Buffer.from(await one.arrayBuffer()).toString("base64") };
  expect(await offlinePayload(confirmRequest)).toEqual({ type: "block.confirm", payload: { messageId: "m1", kind: "as_planned", minutes: 30 } });

  // Refused: not on the list, an upload, a file in the box, an envelope type /api/commands does not run, a read.
  expect(await offlinePayload(post("/api/work-orders/w1/approve", {}))).toBeUndefined();
  expect(await offlinePayload(post("/api/work-orders/w1/execution", { action: "archive" }))).toBeUndefined();
  expect(await offlinePayload(post("/api/settings/schedule", { dailyMinutes: 60 }))).toBeUndefined();
  expect(await offlinePayload(post("/api/onboarding/turn", { text: "hi" }))).toBeUndefined();
  expect(await offlinePayload(post("/api/conversation/turn", { text: "看这个", files: ["f1"] }))).toBeUndefined();
  expect(await offlinePayload(post("/api/commands", { type: "task.complete", payload: {} }))).toBeUndefined();
  expect(await offlinePayload({ method: "GET", path: "/api/asks" })).toBeUndefined();
  const withFile = new FormData(); withFile.set("kind", "as_planned"); withFile.set("file", new Blob(["x"]), "proof.png");
  const filed = new Response(withFile);
  expect(await offlinePayload({ method: "POST", path: "/api/confirm/m1", headers: { "content-type": filed.headers.get("content-type")! },
    body: Buffer.from(await filed.arrayBuffer()).toString("base64") })).toBeUndefined();
});

test("an envelope carries the device's time, the copy's feed number and a page's own clientCommandId", async () => {
  const now = new Date("2026-11-28T15:00:00Z");
  const command = await offlineCommand(post("/api/work-orders/w1/execution", { action: "pause", reason: "下课" }), { ownerId: "o", workspaceId: "ws", sequence: 1, basis: 42, now });
  expect(command).toMatchObject({ ownerId: "o", workspaceId: "ws", type: "work_order.pause", payload: { reason: "下课", workOrderId: "w1" }, createdAt: now.toISOString(), basis: 42 });
  const given = await offlineCommand(post("/api/commands", { type: "task.capture", clientCommandId: "page-cmd-0001", createdAt: "2026-11-28T14:00:00.000Z", payload: { title: "x" } }),
    { ownerId: "o", workspaceId: "ws", sequence: 2, basis: undefined, now });
  expect(given).toMatchObject({ clientCommandId: "page-cmd-0001", createdAt: "2026-11-28T14:00:00.000Z" });
});

test("offline only after 30 s of failures with no success between", () => {
  let now = 0;
  const reach = createReachability(() => now);
  reach.fail();
  expect(reach.offline()).toBe(false);
  now = OFFLINE_AFTER_MS;
  expect(reach.offline()).toBe(true);
  expect(reach.ok()).toBe(true);
  expect(reach.offline()).toBe(false);
});

function harness() {
  const dir = tempDir();
  let now = new Date("2026-11-28T15:00:00Z").getTime();
  const reach = createReachability(() => now);
  const sent: Array<Record<string, unknown>> = [];
  let site: (body: Record<string, unknown>) => { status: number; body: unknown } = () => UNREACHABLE;
  const queue = createOfflineQueue({ dir, reach, now: () => new Date(now),
    send: async (request) => { const body = decode(request); const answer = site(body); if (answer !== UNREACHABLE) sent.push(body); return answer; },
    ids: () => ({ ownerId: "local-owner", workspaceId: "local-ws" }), basis: () => 7, refusal: () => "离线，联网后再改" });
  return { dir, queue, reach, sent, tick: (ms: number) => { now += ms; }, answer: (fn: typeof site) => { site = fn; } };
}

test("offline: listed writes queue (202), others are refused, nothing is lost while the site stays away", async () => {
  const h = harness();
  const queued = await h.queue.queue(post("/api/work-orders/w1/execution", { action: "start" }));
  expect(queued.status).toBe(200);
  expect((queued.body as { status: number }).status).toBe(202);
  const refused = await h.queue.queue(post("/api/work-orders/w1/approve", {}));
  expect(refused).toEqual({ status: 503, body: { blocker: { code: "REPLICA_OFFLINE", message: "离线，联网后再改" } } });
  await h.queue.queue(post("/api/commands", { type: "task.capture", payload: { title: "买咖啡" } }));
  expect(h.queue.stats().pending).toBe(2);
  await h.queue.replay();
  expect(h.queue.stats().pending).toBe(2);
  expect(h.sent).toHaveLength(0);
});

test("reconnected: replayed in the order made; a duplicate counts as done; a 409 leaves for 待确认; a bad one goes to dead", async () => {
  const h = harness();
  await h.queue.queue(post("/api/work-orders/w1/execution", { action: "start" }));
  h.tick(10);
  await h.queue.queue(post("/api/work-orders/w2/execution", { action: "complete", evidence: [] }));
  h.tick(10);
  await h.queue.queue(post("/api/asks/snooze", { askId: "a1", choice: "week" }));
  h.tick(10);
  await h.queue.queue(post("/api/commands", { type: "task.capture", payload: { title: "" } }));
  h.answer((body) => body.type === "work_order.start" ? siteAnswer(200, { accepted: true, duplicate: true })
    : body.type === "work_order.complete" ? siteAnswer(409, { code: "EXECUTION_NOT_ACTIVE", conflict: true })
    : body.type === "task.capture" ? siteAnswer(400, { code: "INVALID_TASK_INPUT" }) : siteAnswer(200, { accepted: true }));
  const stats = await h.queue.replay();
  expect(h.sent.map((body) => body.type)).toEqual(["work_order.start", "work_order.complete", "ask.snooze", "task.capture"]);
  expect(h.sent.every((body) => body.workspaceId === "local-ws" && body.basis === 7)).toBe(true);
  expect(stats).toMatchObject({ pending: 0, dead: 1 });
  expect(h.reach.offline()).toBe(false);
  expect(readdirSync(path.join(h.dir, "dead")).filter((name) => name.endsWith(".json"))).toHaveLength(1);
});

test("the site going away mid-replay stops it; what is left goes out next time, in order", async () => {
  const h = harness();
  for (const id of ["w1", "w2", "w3"]) { await h.queue.queue(post(`/api/work-orders/${id}/execution`, { action: "start" })); h.tick(10); }
  let calls = 0;
  h.answer(() => (++calls === 2 ? UNREACHABLE : siteAnswer(200, { accepted: true })));
  await h.queue.replay();
  expect(h.sent.map((body) => (body.payload as { workOrderId: string }).workOrderId)).toEqual(["w1"]);
  expect(h.queue.stats().pending).toBe(2);
  h.answer(() => siteAnswer(200, { accepted: true }));
  await h.queue.replay();
  expect(h.sent.map((body) => (body.payload as { workOrderId: string }).workOrderId)).toEqual(["w1", "w2", "w3"]);
  expect(h.queue.stats().pending).toBe(0);
});
