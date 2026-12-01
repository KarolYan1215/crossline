import { expect, test } from "vitest";
import { ONE_TIER_BELOW, strictSchemaModel } from "./model-routing";

test("schemas are enforced where the provider documents it: every model of a host, or the listed ones", () => {
  expect(strictSchemaModel("https://api.siliconflow.cn/v1", "deepseek-ai/DeepSeek-V4.1-Flash")).toBe(true);
  expect(strictSchemaModel("https://api.siliconflow.cn/v1", "deepseek-ai/DeepSeek-V4.1-Flash@think:off")).toBe(true);
  expect(strictSchemaModel("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen3.7-flash")).toBe(true);
  expect(strictSchemaModel("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-plus")).toBe(false);
  expect(strictSchemaModel("https://api.anthropic.com/v1", "claude-sonnet-5-5")).toBe(true);
  // JSON mode only, or no response_format at all.
  for (const base of ["https://api.deepseek.com/v1", "https://open.bigmodel.cn/api/paas/v4", "https://api.minimaxi.com/v1", "https://ark.cn-beijing.volces.com/api/v3"]) {
    expect(strictSchemaModel(base, "any")).toBe(false);
  }
  expect(strictSchemaModel("not a url", "m")).toBe(false);
});

test("the input box is set one tier below the interview", () => {
  expect(ONE_TIER_BELOW).toEqual({ "crossline-concierge": "crossline-onboarding" });
});
