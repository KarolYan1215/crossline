import { afterEach, expect, test, vi } from "vitest";
import { CrosslineStore } from "@crossline/db";

vi.mock("server-only", () => ({}));
import { loadPlanExplanation } from "./crossline";
import { stepsOutdated } from "./task-detail";
import { loadPortrait } from "./portrait";
import { TEST_CTX } from "./test-support";

/**
 * What a model wrote is not rewritten on its own when its inputs change (2026-11-29); these are the cheap signals that let the page say
 * so beside a 「更新」 button. Each compares times already in the ledger and writes nothing.
 */
afterEach(() => { globalThis.crosslineStore?.close(); globalThis.crosslineStore = undefined; vi.useRealTimers(); });

const at = (iso: string) => vi.setSystemTime(new Date(iso));
const ws = TEST_CTX.workspaceId, owner = TEST_CTX.principalId;

test("the plan's written account is out of date once the person changed something or the calendar moved after it", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const store = globalThis.crosslineStore = new CrosslineStore(":memory:");
  at("2026-09-18T13:00:00Z");
  store.appendEvent({ ownerId: owner, workspaceId: ws, idempotencyKey: "explained:1", type: "plan.changed", entityId: "2026-09-18",
    payload: { change: "explained", summary: "s", nextActionReason: "r", alternatives: [] } });
  expect(loadPlanExplanation(TEST_CTX, "2026-09-18")?.stale).toBe(false);
  at("2026-09-18T13:05:00Z");
  store.appendEvent({ ownerId: owner, workspaceId: ws, idempotencyKey: "op:1", type: "op.applied", entityId: "op-1", payload: { label: "修改可用时段" } });
  expect(loadPlanExplanation(TEST_CTX, "2026-09-18")?.stale).toBe(true);
});

test("steps are out of date after the due day or the whole estimate moved, until a replan is asked for", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const store = globalThis.crosslineStore = new CrosslineStore(":memory:");
  const plannedAt = "2026-09-18T12:00:00.000Z";
  at("2026-09-18T11:00:00Z");
  store.appendEvent({ ownerId: owner, workspaceId: ws, idempotencyKey: "due:0", type: "work_order.changed", entityId: "t1", payload: { change: "due_changed", after: "2026-09-20" } });
  expect(stepsOutdated(store, ws, "t1", plannedAt)).toBe(false);
  at("2026-09-18T13:00:00Z");
  // A step's own estimate is the step plan's own edit: it does not make the plan stale.
  store.appendEvent({ ownerId: owner, workspaceId: ws, idempotencyKey: "est:step", type: "person.decided", entityId: "t1", payload: { subject: "estimate", decision: "adjusted", stepId: "s1" } });
  expect(stepsOutdated(store, ws, "t1", plannedAt)).toBe(false);
  store.appendEvent({ ownerId: owner, workspaceId: ws, idempotencyKey: "est:task", type: "person.decided", entityId: "t1", payload: { subject: "estimate", decision: "adjusted", stepId: null } });
  expect(stepsOutdated(store, ws, "t1", plannedAt)).toBe(true);
  expect(stepsOutdated(store, ws, "t2", plannedAt)).toBe(false);
  at("2026-09-18T13:10:00Z");
  store.appendEvent({ ownerId: owner, workspaceId: ws, idempotencyKey: "replan:1", type: "task.changed", entityId: "t1", payload: { change: "steps_replan_requested", feedback: "" } });
  expect(stepsOutdated(store, ws, "t1", plannedAt)).toBe(false);
});

test("the portrait counts the facts recorded after its report was written", () => {
  const store = globalThis.crosslineStore = new CrosslineStore(":memory:");
  const fact = (slot: string, updatedAt: string) => store.upsertProfileFact({ workspaceId: ws, identityId: "research", projectId: "", slot, value: "v",
    status: "confirmed", sourceRef: "", sourceQuote: "", updatedAt });
  fact("before", "2026-09-17T10:00:00.000Z");
  expect(loadPortrait(TEST_CTX).factsSince).toBe(0);
  store.setSetting(ws, "portrait.report", JSON.stringify({ version: 1, at: "2026-09-18T00:00:00.000Z", report: {} }));
  expect(loadPortrait(TEST_CTX).factsSince).toBe(0);
  fact("after", "2026-09-19T10:00:00.000Z");
  expect(loadPortrait(TEST_CTX).factsSince).toBe(1);
});
