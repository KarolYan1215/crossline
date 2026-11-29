import { afterEach, expect, test, vi } from "vitest";
import { onPlanInputsChanged, perWorkspaceDebounce, planInputsChanged } from "./plan-inputs";

afterEach(() => { vi.useRealTimers(); });

test("every listener hears a change, one that throws does not stop the others, and a removed one hears nothing", () => {
  const heard: string[] = [];
  const stopBad = onPlanInputsChanged(() => { throw new Error("boom"); });
  const stop = onPlanInputsChanged((workspaceId) => heard.push(workspaceId));
  planInputsChanged("ws-a");
  stop(); stopBad();
  planInputsChanged("ws-b");
  expect(heard).toEqual(["ws-a"]);
});

test("a week painted stroke by stroke is one publish per account, after the last stroke", () => {
  vi.useFakeTimers();
  const run = vi.fn();
  const soon = perWorkspaceDebounce(run, 5_000);
  soon("ws-a"); vi.advanceTimersByTime(3_000);
  soon("ws-a"); soon("ws-b"); vi.advanceTimersByTime(3_000);
  expect(run).not.toHaveBeenCalled();
  vi.advanceTimersByTime(2_000);
  expect(run.mock.calls).toEqual([["ws-a"], ["ws-b"]]);
});
