import { afterEach, expect, test, vi } from "vitest";
import { createLiveSync, listenForPlanChanges, PLAN_CHANGED } from "./plan-refresh";

afterEach(() => { vi.useRealTimers(); });

test("a burst of plan-changed events redraws the page once, and nothing after clean-up (W-142)", () => {
  vi.useFakeTimers();
  const target = new EventTarget();
  const refresh = vi.fn();
  const stop = listenForPlanChanges(target, refresh);
  target.dispatchEvent(new Event(PLAN_CHANGED));
  target.dispatchEvent(new Event(PLAN_CHANGED));
  vi.advanceTimersByTime(200);
  expect(refresh).toHaveBeenCalledTimes(1);
  stop();
  target.dispatchEvent(new Event(PLAN_CHANGED));
  vi.advanceTimersByTime(200);
  expect(refresh).toHaveBeenCalledTimes(1);
});

test("an open page draws its data again when the account's data moved elsewhere, once per change (2026-11-29)", async () => {
  // The ledger as the page's token sees it; a redraw writes once itself (the schedule's note), as a real one can.
  let token = 1;
  const read = vi.fn(async () => `t${token}`);
  const refresh = vi.fn(async () => { token += 1; });
  const sync = createLiveSync(read, refresh);
  await sync.check();
  await sync.check();
  expect(refresh).not.toHaveBeenCalled();
  token = 5; // the worker, another device or the mirror wrote
  await sync.check();
  expect(refresh).toHaveBeenCalledTimes(1);
  // The redraw's own write was taken as the new baseline: no second redraw for it.
  await sync.check();
  expect(refresh).toHaveBeenCalledTimes(1);
  // A change made on this page redraws at once and re-takes the baseline too.
  await sync.redraw();
  await sync.check();
  expect(refresh).toHaveBeenCalledTimes(2);
  // No answer (offline, signed out) is not a change.
  read.mockResolvedValueOnce(undefined as unknown as string);
  await sync.check();
  expect(refresh).toHaveBeenCalledTimes(2);
});
