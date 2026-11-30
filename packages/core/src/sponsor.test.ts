import { expect, test } from "vitest";
import { conformanceCases, SKILL_NEEDS, summarizeConformance } from "./provider-conformance";
import { chooseSponsorModel, skillYuanPerRun, dominatedCandidates, evaluationYuanPerRun, parseSponsorModels, hoursToOffPeakEnd, sponsorFallbacks, sponsorModelForSkill, sponsorMonth, sponsorOffPeak, sponsorSpend, SPONSOR_PLANNING_SKILLS, SPONSOR_SIMPLE_SKILLS } from "./sponsor";

const record = (model: string, failCase?: string) => summarizeConformance({ providerId: "sponsor", model, runtimeVersion: "r", ranAt: "2026-10-18T00:00:00Z" },
  conformanceCases().flatMap((item) => Array.from({ length: item.runs }, () => ({ caseId: item.id, ok: item.id !== failCase, repairs: 0, ms: 1000 }))));

test("the list parses prices and context, and skips an entry without prices", () => {
  expect(parseSponsorModels("deepseek-ai/DeepSeek-V4.1=4:16:1024, zai-org/GLM-5.2=4:16, broken, x=0:1")).toEqual([
    { model: "deepseek-ai/DeepSeek-V4.1", priceIn: 4, priceOut: 16, contextK: 1024 }, { model: "zai-org/GLM-5.2", priceIn: 4, priceOut: 16 }]);
});

test("spend counts only the sponsor's models, cached input at its own price and reasoning inside output; the month is the calendar month", () => {
  expect(parseSponsorModels("a=2:8:1024:0.04")).toEqual([{ model: "a", priceIn: 2, priceOut: 8, contextK: 1024, priceCached: 0.04 }]);
  const models = parseSponsorModels("a=2:8:1024:0.5,b=2:8");
  expect(sponsorSpend([{ model: "a", inputTokens: 1_000_000, cachedInputTokens: 600_000, outputTokens: 1_000_000 },
    { model: "b", inputTokens: 1_000_000, cachedInputTokens: 600_000, outputTokens: 0 },
    { model: "gpt-5.6-terra", inputTokens: 9_000_000, outputTokens: 0 }], models)).toBeCloseTo(0.8 + 0.3 + 8 + 2);
  expect(sponsorMonth(new Date("2026-10-18T12:00:00Z"))).toEqual({ start: "2026-10-01T00:00:00.000Z", next: new Date("2026-11-01T00:00:00.000Z") });
});

test("the cheapest model that serves the interview and both critical Skills is chosen; a failing or short-context one never is", () => {
  const models = parseSponsorModels("deepseek-ai/DeepSeek-V4.1=4:16:1024,zai-org/GLM-5.2=4:16:1024,small=0.5:1:32");
  const onboardingCase = "ONBOARDING_EXTRACT_SCHEMA";
  expect(chooseSponsorModel(models, [
    { model: "deepseek-ai/DeepSeek-V4.1", record: record("deepseek-ai/DeepSeek-V4.1"), yuanPerRun: 0.05 },
    { model: "zai-org/GLM-5.2", record: record("zai-org/GLM-5.2"), yuanPerRun: 0.03 },
    { model: "small", record: record("small"), yuanPerRun: 0.001 }
  ])?.model).toBe("zai-org/GLM-5.2");
  // Equal cost: the earlier one in the list.
  expect(chooseSponsorModel(models, [
    { model: "zai-org/GLM-5.2", record: record("zai-org/GLM-5.2"), yuanPerRun: 0.03 },
    { model: "deepseek-ai/DeepSeek-V4.1", record: record("deepseek-ai/DeepSeek-V4.1"), yuanPerRun: 0.03 }
  ])?.model).toBe("deepseek-ai/DeepSeek-V4.1");
  expect(chooseSponsorModel(models, [{ model: "zai-org/GLM-5.2", record: record("zai-org/GLM-5.2", onboardingCase), yuanPerRun: 0.01 }])).toBeUndefined();
});

test("a measurement with token totals is priced at the current prices, so new prices change the choice without a new test", () => {
  const tokens = { input: 10_000_000, cached: 8_000_000, output: 1_000_000, runs: 10 };
  const cheapOutput = parseSponsorModels("x=2:8:1024:0.04,y=8:28:1024:2");
  const evaluations = [{ model: "x", record: record("x"), yuanPerRun: 9, tokens }, { model: "y", record: record("y"), yuanPerRun: 0.01, tokens }];
  // x: (2M×2 + 8M×0.04 + 1M×8)/1e6/10 = 1.232; y: (2M×8 + 8M×2 + 1M×28)/1e6/10 = 6.
  expect(evaluationYuanPerRun(evaluations[0]!, cheapOutput)).toBe(1.232);
  expect(chooseSponsorModel(cheapOutput, evaluations)).toMatchObject({ model: "x", yuanPerRun: 1.232 });
});

test("a thinking variant is priced as its base model, and only off or a token count is a variant", async () => {
  const { sponsorSpend, thinkingVariant } = await import("./sponsor");
  expect(thinkingVariant("deepseek-ai/DeepSeek-V4.1-Flash@think:off")).toEqual({ base: "deepseek-ai/DeepSeek-V4.1-Flash", thinking: { enable: false } });
  expect(thinkingVariant("m@think:99999")).toEqual({ base: "m", thinking: { enable: true, budget: 32768 } });
  expect(thinkingVariant("qwen3:8b")).toEqual({ base: "qwen3:8b" });
  expect(sponsorSpend([{ model: "m@think:2048", inputTokens: 1_000_000, outputTokens: 0 }], [{ model: "m", priceIn: 2, priceOut: 8 }])).toBe(2);
});

test("a simple background Skill runs on the cheapest candidate that passed it; the rest stay on the chosen model; fallbacks exclude the model", () => {
  const models = parseSponsorModels("main=2:8:1024,flash=0.5:2:1024,mid=1:4:1024,short=0.1:0.1:32");
  const classifierCase = SKILL_NEEDS["crossline-line-filer:calendar"]!.schemas[0]!;
  const evaluations = [
    { model: "main", record: record("main"), yuanPerRun: 0.05 },
    { model: "flash", record: record("flash"), yuanPerRun: 0.01 },
    { model: "mid", record: record("mid"), yuanPerRun: 0.02 },
    { model: "short", record: record("short"), yuanPerRun: 0.001 }
  ];
  expect(SPONSOR_SIMPLE_SKILLS).toContain("crossline-inbox-triage:mail");
  expect(sponsorModelForSkill("crossline-line-filer:calendar", "main", models, evaluations)).toBe("flash");
  expect(sponsorModelForSkill("crossline-task-planner:steps", "main", models, evaluations)).toBe("main");
  // A candidate that failed the Skill's own case is not used for it.
  const failing = evaluations.map((item) => item.model === "flash" ? { ...item, record: record("flash", classifierCase) } : item);
  expect(sponsorModelForSkill("crossline-line-filer:calendar", "main", models, failing)).toBe("mid");
  // Next models for a person's turn refused for load: cheapest first, never the one refused (a thinking variant counts as its base).
  expect(sponsorFallbacks("crossline-onboarding", "main@think:off", models, evaluations)).toEqual(["flash", "mid"]);
});

test("a planning Skill runs on the owner's planning model only when that model passed it, never on the cheapest that did", () => {
  const models = parseSponsorModels("main=2:8:1024,glm=0.8:2.8:1024,flash=0.5:2:1024");
  const stepCase = SKILL_NEEDS["crossline-task-planner:steps"]!.schemas[0]!;
  const evaluations = [
    { model: "main", record: record("main"), yuanPerRun: 0.05 },
    { model: "glm", record: record("glm"), yuanPerRun: 0.02 },
    { model: "flash", record: record("flash"), yuanPerRun: 0.01 }
  ];
  expect(SPONSOR_PLANNING_SKILLS).toEqual(["crossline-task-planner:steps", "crossline-goal-backplanner:backplan"]);
  expect(sponsorModelForSkill("crossline-task-planner:steps", "main", models, evaluations)).toBe("main");
  expect(sponsorModelForSkill("crossline-task-planner:steps", "main", models, evaluations, undefined, "glm")).toBe("glm");
  expect(sponsorModelForSkill("crossline-goal-backplanner:backplan", "main", models, evaluations, undefined, "glm")).toBe("glm");
  // A planning model that failed the Skill's own case, or one nobody measured, leaves it on the chosen model.
  const failing = evaluations.map((item) => item.model === "glm" ? { ...item, record: record("glm", stepCase) } : item);
  expect(sponsorModelForSkill("crossline-task-planner:steps", "main", models, failing, undefined, "glm")).toBe("main");
  expect(sponsorModelForSkill("crossline-task-planner:steps", "main", models, evaluations, undefined, "unmeasured")).toBe("main");
  // The planning model does not reach any other Skill.
  expect(sponsorModelForSkill("crossline-automation-stripper", "main", models, evaluations, undefined, "glm")).toBe("main");
});

test("a Skill with a schema moves to a model that enforces it when that costs at most twice as much per run (2026-11-30)", () => {
  const models = parseSponsorModels("main=2:8:1024,strict=3:12:1024,dear=8:32:1024");
  const evaluations = [
    { model: "main", record: record("main"), yuanPerRun: 0.02 },
    { model: "strict", record: record("strict"), yuanPerRun: 0.03 },
    { model: "dear", record: record("dear"), yuanPerRun: 0.05 }
  ];
  const onlyStrict = (model: string) => model === "strict";
  // 0.03 ≤ 2 × 0.02: planning and the interview move to it.
  for (const skill of ["crossline-task-planner:steps", "crossline-goal-backplanner:backplan", "crossline-onboarding", "crossline-onboarding-extract"]) {
    expect(sponsorModelForSkill(skill, "main", models, evaluations, undefined, undefined, onlyStrict)).toBe("strict");
  }
  // Without the predicate, nothing moves.
  expect(sponsorModelForSkill("crossline-onboarding", "main", models, evaluations)).toBe("main");
  // Free text has no schema to enforce.
  expect(sponsorModelForSkill("crossline-portrait:narrative", "main", models, evaluations, undefined, undefined, onlyStrict)).toBe("main");
  // More than twice as much: the cheaper JSON-mode model is kept.
  const onlyDear = (model: string) => model === "dear";
  expect(sponsorModelForSkill("crossline-onboarding", "main", models, evaluations, undefined, undefined, onlyDear)).toBe("main");
  // A strict model that failed the Skill's own case is not used for it.
  const failing = evaluations.map((item) => item.model === "strict" ? { ...item, record: record("strict", SKILL_NEEDS["crossline-task-planner:steps"]!.schemas[0]!) } : item);
  expect(sponsorModelForSkill("crossline-task-planner:steps", "main", models, failing, undefined, undefined, onlyStrict)).toBe("main");
  // When the model it would use already enforces it, it stays.
  expect(sponsorModelForSkill("crossline-onboarding", "main", models, evaluations, undefined, undefined, () => true)).toBe("main");
});

test("the input box runs one candidate below the interview's model: the next cheaper one that passed it (2026-11-30)", () => {
  const models = parseSponsorModels("main=2:8:1024,glm=0.8:2.8:1024,qwen=0.4:3.2:1024,tiny=0.1:0.2:1024");
  const evaluations = [
    { model: "main", record: record("main"), yuanPerRun: 0.02 },
    { model: "glm", record: record("glm"), yuanPerRun: 0.015 },
    { model: "qwen", record: record("qwen"), yuanPerRun: 0.01 },
    { model: "tiny", record: record("tiny"), yuanPerRun: 0.001 }
  ];
  expect(sponsorModelForSkill("crossline-concierge", "main", models, evaluations)).toBe("glm");
  // The interview moved (to a model that enforces schemas): the box follows it, one below.
  expect(sponsorModelForSkill("crossline-concierge", "main", models, evaluations, undefined, undefined, (model) => model === "glm")).toBe("qwen");
  // A candidate that failed the box's own case is skipped.
  const failing = evaluations.map((item) => item.model === "glm" ? { ...item, record: record("glm", SKILL_NEEDS["crossline-concierge"]!.schemas[0]!) } : item);
  expect(sponsorModelForSkill("crossline-concierge", "main", models, failing)).toBe("qwen");
  // Nothing cheaper than the interview's model: the same model.
  expect(sponsorModelForSkill("crossline-concierge", "tiny", models, evaluations.filter((item) => item.model === "tiny"))).toBe("tiny");
});

test("the off-peak hours are 02:00–08:00 Beijing time, and the time to their end counts to this window or the next", () => {
  // 18:00 UTC is 02:00 in Beijing; 23:59 UTC is 07:59; 00:00 UTC is 08:00.
  expect(sponsorOffPeak(new Date("2026-10-19T18:00:00Z"))).toBe(true);
  expect(sponsorOffPeak(new Date("2026-10-19T23:59:00Z"))).toBe(true);
  expect(sponsorOffPeak(new Date("2026-10-20T00:00:00Z"))).toBe(false);
  expect(sponsorOffPeak(new Date("2026-10-19T17:59:00Z"))).toBe(false);
  expect(hoursToOffPeakEnd(new Date("2026-10-19T20:00:00Z"))).toBe(4);
  // 09:00 Beijing (01:00 UTC): the next window ends tomorrow at 08:00 Beijing, 23 hours on.
  expect(hoursToOffPeakEnd(new Date("2026-10-20T01:00:00Z"))).toBe(23);
  // 01:00 Beijing (17:00 UTC): this night's window, 7 hours on.
  expect(hoursToOffPeakEnd(new Date("2026-10-19T17:00:00Z"))).toBe(7);
});

test("a candidate another beats on pass rate, cost and slowest run is off the frontier; a trade-off keeps both", () => {
  const models = parseSponsorModels("a=2:8:1024,b=8:28:1024,c=0.8:2.8:1024,d=1:4:1024");
  const tokens = { input: 1_000_000, cached: 0, output: 100_000, runs: 10 };
  const record = (passRate: number, p95Ms: number) => ({ providerId: "sponsor", model: "", runtimeVersion: "r", ranAt: "", passRate, repairRate: 0, p95Ms, runs: [], failures: [] });
  const evaluations = [
    { model: "a", record: record(1, 38_000), yuanPerRun: 0, tokens, version: 7 },
    // Dearer and slower at the same pass rate.
    { model: "b", record: record(1, 56_000), yuanPerRun: 0, tokens, version: 7 },
    // Cheaper but fails more and is slower: a trade-off, on the frontier.
    { model: "c", record: record(0.976, 145_000), yuanPerRun: 0, tokens, version: 7 },
    // Would be beaten by "a", but was measured another way.
    { model: "d", record: record(0.9, 90_000), yuanPerRun: 0, tokens, version: 6 },
    // Never reached a model (a spent key): compares with nothing.
    { model: "x", record: record(0, 0), yuanPerRun: 0, tokens: { ...tokens, input: 0 }, version: 7 }
  ];
  expect([...dominatedCandidates(evaluations, models)]).toEqual([["b", "a"]]);
});

test("a share of repaired runs is the fourth thing compared: cheaper and faster with more repairs beats nobody", () => {
  const models = parseSponsorModels("main=2:8:1024,glm=0.8:2.8:1024,cheap=0.8:6.4:262");
  const tokens = { input: 1_000_000, cached: 0, output: 100_000, runs: 10 };
  const record = (p95Ms: number, repairRate: number) => ({ providerId: "sponsor", model: "", runtimeVersion: "r", ranAt: "", passRate: 1, repairRate, p95Ms, runs: [], failures: [] });
  // As measured on 2026-10-21: no repairs at V4.1's cost and speed, a few at GLM's, more at Qwen3.5-122B's lower cost and speed.
  const evaluations = [
    { model: "main", record: record(85_000, 0), yuanPerRun: 0, tokens, version: 7 },
    { model: "glm", record: record(300_000, 0.106), yuanPerRun: 0, tokens: { ...tokens, output: 300_000 }, version: 7 },
    { model: "cheap", record: record(24_000, 0.149), yuanPerRun: 0, tokens, version: 7 }
  ];
  expect([...dominatedCandidates(evaluations, models)]).toEqual([]);
  // With its repairs no higher, the cheaper and faster one does beat them.
  const fewer = evaluations.map((item) => item.model === "cheap" ? { ...item, record: record(24_000, 0) } : item);
  expect(new Map(dominatedCandidates(fewer, models))).toEqual(new Map([["main", "cheap"], ["glm", "cheap"]]));
});

test("a simple Skill goes to the candidate whose run of it costs least: cached input at its price, and that Skill's own repairs counted", () => {
  // Same tokens on both: `cache` lists a cache-hit price, `nocache` (like Qwen on SiliconFlow) bills cached input as input.
  const models = parseSponsorModels("main=2:8:1024,cache=1:4:1024:0.1,nocache=0.8:4:1024");
  const tokens = { input: 100_000, cached: 80_000, output: 10_000, runs: 10 };
  const triage = SKILL_NEEDS["crossline-inbox-triage:mail"]!.schemas[0]!;
  const plain = (model: string) => summarizeConformance({ providerId: "sponsor", model, runtimeVersion: "r", ranAt: "2026-10-18T00:00:00Z" },
    conformanceCases().flatMap((item) => Array.from({ length: item.runs }, () => ({ caseId: item.id, ok: true, repairs: 0, ms: 1000 }))));
  const evaluations = [
    { model: "main", record: plain("main"), yuanPerRun: 0.05, tokens },
    { model: "cache", record: plain("cache"), yuanPerRun: 0.05, tokens },
    { model: "nocache", record: plain("nocache"), yuanPerRun: 0.05, tokens }
  ];
  // cache: (20k×1 + 80k×0.1 + 10k×4)/1M/10 = 0.0068; nocache: (100k×0.8 + 10k×4)/1M/10 = 0.012.
  expect(evaluationYuanPerRun(evaluations[1]!, models)).toBe(0.0068);
  expect(evaluationYuanPerRun(evaluations[2]!, models)).toBe(0.012);
  expect(sponsorModelForSkill("crossline-inbox-triage:mail", "main", models, evaluations)).toBe("cache");
  // A record whose mail sorting needed a repair every run costs about twice per run of it;
  // a Skill none of whose cases was repaired costs a little under the average.
  const repaired = summarizeConformance({ providerId: "sponsor", model: "cache", runtimeVersion: "r", ranAt: "2026-10-18T00:00:00Z" },
    conformanceCases().flatMap((item) => Array.from({ length: item.runs }, () => ({ caseId: item.id, ok: true,
      repairs: item.id === triage ? 1 : 0, ms: 1000 }))));
  const costly = { ...evaluations[1]!, record: repaired };
  const overall = repaired.repairRate;
  expect(overall).toBeGreaterThan(0);
  expect(skillYuanPerRun(costly, "crossline-inbox-triage:mail", models)).toBeCloseTo(0.0068 / (1 + overall) * 2, 4);
  expect(skillYuanPerRun(costly, "crossline-goal-backplanner:title", models)).toBeCloseTo(0.0068 / (1 + overall), 4);
  expect(sponsorModelForSkill("crossline-inbox-triage:mail", "main", models, [evaluations[0]!, costly, evaluations[2]!])).toBe("nocache");
  expect(sponsorModelForSkill("crossline-goal-backplanner:title", "main", models, [evaluations[0]!, costly, evaluations[2]!])).toBe("cache");
});
