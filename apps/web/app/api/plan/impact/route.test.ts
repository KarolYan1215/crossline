import { afterEach, expect, test, vi } from "vitest";
import { CrosslineStore } from "@crossline/db";

vi.mock("server-only", () => ({}));
vi.mock("../../../../lib/access-guard", async () => {
  const { TEST_CTX } = await import("../../../../lib/test-support");
  return { resolveAccessContext: async () => ({ ctx: TEST_CTX }) };
});
import { POST } from "./route";
import { AVAILABILITY_SETTING, loadCurrentPlan, readAvailability, saveSchedulePreferences } from "../../../../lib/crossline";
import { onPlanInputsChanged } from "../../../../lib/plan-inputs";
import { TEST_CTX } from "../../../../lib/test-support";
import { undoOp } from "../../../../lib/undo";

afterEach(() => { globalThis.crosslineStore?.close(); globalThis.crosslineStore = undefined; vi.unstubAllEnvs(); });

const post = (body: unknown) => POST(new Request("http://localhost/api/plan/impact", { method: "POST",
  headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost" }, body: JSON.stringify(body) }));
/** The scheduled blocks outside weekdays 14:00–20:00 (the person's zone). */
const outsideWeekdays = (blocks: Array<{ id: string; day?: string; start: string; end: string }>) =>
  blocks.filter((block) => block.id.startsWith("scheduled:") && block.day).filter((block) => {
    const weekday = new Date(`${block.day}T12:00:00Z`).getUTCDay();
    return !(weekday >= 1 && weekday <= 5 && block.start >= "14:00" && block.end <= "20:00");
  });

test("a painted week is saved at once, re-plans the next read, tells the calendars, reports what it did and can be undone (2026-11-29)", async () => {
  vi.stubEnv("CROSSLINE_FIXED_NOW", "2026-09-18T13:00:00.000Z");
  const store = globalThis.crosslineStore = new CrosslineStore(":memory:");
  saveSchedulePreferences(TEST_CTX, { timeZone: "America/Chicago", mode: "buffered",
    windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: "08:00", end: "20:00", energy: "high" }], importance: {} });
  const before = await loadCurrentPlan(TEST_CTX);
  expect(outsideWeekdays(before.blocks).length).toBeGreaterThan(0);
  const savedBefore = store.getSetting(TEST_CTX.workspaceId, AVAILABILITY_SETTING) ?? null;
  const told: string[] = [];
  const stop = onPlanInputsChanged((workspaceId) => told.push(workspaceId));

  const weekdays = [{ days: [1, 2, 3, 4, 5], start: "14:00", end: "20:00", energy: "high" as const }];
  const response = await post({ change: { kind: "availability", windows: weekdays, timeZone: "America/Chicago" }, apply: true, report: true });
  stop();
  const body = await response.json() as { ok: boolean; impact?: { week: { availableBefore: number; availableAfter: number } }; op?: { id: string } };
  expect(body.ok).toBe(true);
  // Saved, not previewed: the setting and the person's decision are in the ledger.
  expect(readAvailability(TEST_CTX)).toEqual(weekdays);
  expect(store.listEvents(TEST_CTX.workspaceId, { type: "person.decided", subject: "availability" })).toHaveLength(1);
  // What it did, measured against the plan just before.
  expect(body.impact!.week.availableAfter).toBeLessThan(body.impact!.week.availableBefore);
  // The calendars are told now (instrumentation publishes on this), not at the ten-minute pass.
  expect(told).toEqual([TEST_CTX.workspaceId]);
  // The very next read is the new plan (not the one remembered from before): a new planner input, nothing outside the new hours.
  const after = await loadCurrentPlan(TEST_CTX);
  expect(after.schedule.inputHash).not.toBe(before.schedule.inputHash);
  expect(outsideWeekdays(after.blocks)).toEqual([]);
  // And it is one undoable operation.
  expect(undoOp(TEST_CTX, body.op!.id).ok).toBe(true);
  expect(store.getSetting(TEST_CTX.workspaceId, AVAILABILITY_SETTING) ?? null).toBe(savedBefore);
});

test("without `report` an applied change returns no impact, and a preview still writes nothing", async () => {
  vi.stubEnv("CROSSLINE_FIXED_NOW", "2026-09-18T13:00:00.000Z");
  globalThis.crosslineStore = new CrosslineStore(":memory:");
  saveSchedulePreferences(TEST_CTX, { timeZone: "America/Chicago", mode: "buffered",
    windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: "08:00", end: "20:00", energy: "high" }], importance: {} });
  await loadCurrentPlan(TEST_CTX);
  const narrower = [{ days: [1], start: "09:00", end: "10:00", energy: "low" as const }];
  const preview = await (await post({ change: { kind: "availability", windows: narrower } })).json() as { ok: boolean; impact?: unknown };
  expect(preview.ok && preview.impact).toBeTruthy();
  expect(readAvailability(TEST_CTX)).not.toEqual(narrower);
  const applied = await (await post({ change: { kind: "availability", windows: narrower }, apply: true })).json() as { ok: boolean; impact?: unknown };
  expect(applied.ok).toBe(true);
  expect(applied.impact).toBeUndefined();
  expect(readAvailability(TEST_CTX)).toEqual(narrower);
});
