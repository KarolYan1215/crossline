import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CrosslineStore } from "@crossline/db";
import { PROFILE_FRAMEWORK, type ResearchThread } from "@crossline/core";
import { createResearchRunner, newResearchQuestions, profileBrief, readResearch, RESEARCH_SKILL, researchFindings, researchForDialogue } from "./onboarding-research";
import { fakeRuntime } from "./testing/fake-runtime";

let store: CrosslineStore;
let workspaceId: string;
beforeEach(() => {
  store = new CrosslineStore(":memory:");
  workspaceId = store.createPrincipalWithWorkspace("user-1", "个人 workspace").workspace.id;
});
afterEach(() => store.close());

const turn = (over: object = {}) => JSON.stringify({ message: "查了 10 份咨询分析师实习 JD。", ask: "", conclusion: "", sources: [], ...over });
const source = { title: "某咨询公司 2026 暑期实习", url: "https://example.com/jd/1" };
const asked = { question: "管理咨询实习 JD 最常要求什么？", why: "职业候选：咨询", dimension: "D0" as const };
const thread = (over: Partial<ResearchThread>): ResearchThread => ({ id: "r1", question: "q", why: "", dimension: "D2", status: "running", messages: [],
  createdAt: "2026-11-12T00:00:00.000Z", updatedAt: "2026-11-12T00:00:00.000Z", ...over });
const threadsNow = () => readResearch(store, workspaceId, "s");

test("a new question opens a thread whenever its words are new, however many are open (2026-11-22: research is not rationed)", () => {
  const open = Array.from({ length: 6 }, (_, index) => thread({ id: `r${index}`, question: `问题 ${index}` }));
  const fresh = newResearchQuestions(open, [{ ...asked, question: "问题 0？" }, asked, { ...asked, question: "另一个问题" }]);
  expect(fresh.map((item) => item.question)).toEqual([asked.question, "另一个问题"]);
});

test("a thread that asks waits for the person; their answer goes to that thread alone and a sourced conclusion closes it", async () => {
  const { rpc, prompts } = fakeRuntime([turn({ ask: "你说的咨询是战略咨询还是 IT 咨询？" }),
    turn({ message: "按战略咨询收窄。", conclusion: "Excel/PPT 9/10，案例面试 8/10。", sources: [source] })], RESEARCH_SKILL);
  const runner = createResearchRunner(store, workspaceId, "C:\\repo", () => rpc);
  expect(runner.start("s", [asked])).toHaveLength(1);
  await vi.waitFor(() => expect(threadsNow()[0]?.status).toBe("asking"));
  expect(threadsNow()[0]?.ask).toBe("你说的咨询是战略咨询还是 IT 咨询？");
  expect(runner.answer("s", threadsNow()[0]!.id, "战略咨询")).toEqual({ ok: true });
  await vi.waitFor(() => expect(threadsNow()[0]?.status).toBe("done"));
  const done = threadsNow()[0]!;
  expect(done.conclusion).toBe("Excel/PPT 9/10，案例面试 8/10。");
  expect(done.sources).toEqual([source]);
  expect(done.messages.map((message) => message.role)).toEqual(["agent", "person", "agent"]);
  // The continued run is shown the person's answer, and not again what the thread already holds (2026-11-29): its own first message.
  expect(prompts().at(-1)).toContain("战略咨询");
  expect(prompts().at(-1)).not.toContain("查了 10 份咨询分析师实习 JD。");
  expect(done.sent).toBe(2);
  expect(researchForDialogue(threadsNow())).toEqual([{ id: done.id, question: asked.question, status: "done", conclusion: done.conclusion }]);
});

test("a thread the runtime lost is started again with every message so far (2026-11-29)", async () => {
  const { rpc, prompts } = fakeRuntime([turn({ message: "接着查。", conclusion: "结论。", sources: [source] })], RESEARCH_SKILL, { lostThreads: ["gone"] });
  const at = "2026-11-12T00:00:00.000Z";
  store.setSetting(workspaceId, "onboarding.research:s", JSON.stringify([thread({ id: "r1", question: asked.question, status: "asking", threadId: "gone", sent: 1,
    messages: [{ role: "agent", text: "先查过的旧发现。", at }] })]));
  expect(createResearchRunner(store, workspaceId, "C:\\repo", () => rpc).answer("s", "r1", "战略咨询")).toEqual({ ok: true });
  await vi.waitFor(() => expect(threadsNow()[0]?.status).toBe("done"));
  expect(prompts().at(-1)).toContain("先查过的旧发现。");
  expect(prompts().at(-1)).toContain("战略咨询");
});

test("a thread with neither a conclusion nor a question runs again while it finds something new, then closes with what it found", async () => {
  const found = (n: number) => turn({ message: "公开 JD 太少，查不到比例。", sources: [{ title: `JD ${n}`, url: `https://example.com/jd/${n}` }] });
  // Five runs that each bring a new source (more than the old fixed four), one that brings none, and the closing run.
  const { rpc, prompts, threadStarts } = fakeRuntime([found(1), found(2), found(3), found(4), found(5), turn({ message: "公开 JD 太少，查不到比例。" })], RESEARCH_SKILL);
  createResearchRunner(store, workspaceId, "C:\\repo", () => rpc).start("s", [asked]);
  await vi.waitFor(() => expect(threadsNow()[0]?.status).toBe("done"));
  expect(threadsNow()[0]!.messages).toHaveLength(7);
  expect(threadsNow()[0]!.sources).toHaveLength(5);
  // Only the run after the one that found nothing is told it is the last (C25); the run carries the portrait framework.
  expect(prompts().map((prompt) => prompt.includes('"lastRun":true'))).toEqual([false, false, false, false, false, false, true]);
  expect(String(threadStarts()[0]?.developerInstructions)).toContain(PROFILE_FRAMEWORK);
  expect(researchForDialogue(threadsNow())[0]).toMatchObject({ status: "done", found: "公开 JD 太少，查不到比例。" });
  expect(researchForDialogue(threadsNow())[0]).not.toHaveProperty("conclusion");
});

test("the portrait brief puts the question's dimension first and names the career options", () => {
  const brief = profileBrief({
    dimensions: [{ id: "D2", summary: "成就动机强", evidenced: true }],
    hypotheses: [{ id: "h1", dimension: "D4", statement: "看重自由", basis: [], falsifier: "x", alternative: "", status: "open" },
      { id: "h2", dimension: "D2", statement: "被人等着才开工", basis: [], falsifier: "y", alternative: "", status: "supported" }],
    careers: [{ role: "管理咨询分析师", why: "", hypothesisIds: [], requirements: [], sources: [], trial: { weeks: 2, task: "做一个案例", supportsIf: "", refutesIf: "" }, lineId: "" }]
  } as never, "D2");
  expect(brief[0]).toContain("成就动机强");
  expect(brief.findIndex((line) => line.includes("h2"))).toBeLessThan(brief.findIndex((line) => line.includes("h1")));
  expect(brief.at(-1)).toBe("职业候选：管理咨询分析师");
});

test("the extraction and the portrait get only finished threads with a sourced conclusion", () => {
  const findings = researchFindings([thread({ id: "a", status: "done", conclusion: "Excel 9/10", sources: [source] }),
    thread({ id: "b", status: "done", messages: [{ role: "agent", text: "查不到", at: "2026-11-12T00:00:00.000Z" }] }),
    thread({ id: "c", status: "running", conclusion: "未完", sources: [source] })]);
  expect(findings).toEqual([{ question: "q", conclusion: "Excel 9/10", sources: [source] }]);
});
