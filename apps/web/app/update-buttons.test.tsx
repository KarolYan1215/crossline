import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { PlanExplainButton, requestExplanation } from "./plan/plan-explain-button";
import { OUTDATED_REPLAN_FEEDBACK, requestStepUpdate, StepsOutdated } from "./task/task-dialog";
import { rewritePortrait } from "./portrait/portrait-view";

/**
 * The 「更新」 offers of 2026-11-29: output a model writes is not rewritten on its own when what it was made from changes, so the page
 * where it is shown says so, names the cost, and its button starts the existing run.
 */
afterEach(() => { vi.unstubAllGlobals(); });

const capture = () => {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }));
  return calls;
};

test("the plan's written account says when the plan moved since, with the cost, and 更新 runs the explainer", async () => {
  expect(renderToStaticMarkup(<PlanExplainButton hasExplanation stale={false} />)).not.toContain("可能已过时");
  const stale = renderToStaticMarkup(<PlanExplainButton hasExplanation stale />);
  expect(stale).toContain("可能已过时");
  expect(stale).toContain("模型额度");
  expect(stale).toContain("更新文字说明");
  const calls = capture();
  await requestExplanation();
  expect(calls).toEqual([{ url: "/api/plan/explain", method: "POST", body: {} }]);
});

test("steps planned before the due day or estimate moved offer 更新步骤, which is the steps editor's replan", async () => {
  const html = renderToStaticMarkup(<StepsOutdated id="t-1" />);
  expect(html).toContain("更新步骤");
  expect(html).toContain("模型额度");
  const calls = capture();
  expect(await requestStepUpdate("t 1")).toBe(true);
  expect(calls).toEqual([{ url: "/api/work-orders/t%201/steps", method: "POST", body: { action: "replan", feedback: OUTDATED_REPLAN_FEEDBACK } }]);
});

test("更新画像 asks the portrait writer, the same run as 重新生成", async () => {
  const calls = capture();
  await rewritePortrait();
  expect(calls).toEqual([{ url: "/api/portrait", method: "POST", body: undefined }]);
});
