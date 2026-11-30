import { afterEach, beforeEach, expect, test } from "vitest";
import { interviewWithdrawFloor } from "@crossline/core";
import { CrosslineStore, readExtractState } from "@crossline/db";
import { createOnboardingSessionRunner, ONBOARDING_SKILL } from "./onboarding-session";
import { ONBOARDING_EXTRACT_SKILL, requestExtraction, type ExtractOutcome } from "./onboarding-extract";
import { withdrawRound } from "./onboarding-withdraw";
import { fakeRuntime } from "./testing/fake-runtime";

const EXTRACT = "crossline.onboarding.extract.v1";
let store: CrosslineStore;
let workspaceId: string;

beforeEach(() => {
  store = new CrosslineStore(":memory:");
  workspaceId = store.createPrincipalWithWorkspace("user-1", "个人 workspace").workspace.id;
});
afterEach(() => store.close());

const QUESTION = { id: "q1", text: "项目 A 的图表清单在哪？", kind: "single", allowOther: true, identityId: "research", projectId: "westlake", followUp: true,
  options: [{ id: "a", label: "师兄给的文档", detail: "" }, { id: "b", label: "只在聊天记录里", detail: "" }] };
const turn = (over: Record<string, unknown> = {}) => JSON.stringify({ reply: "收到。", questions: [QUESTION], slotUpdates: [], projectsDetected: [],
  flywheelCandidates: [], coverage: [], nextAction: "ask", next: "", ...over });
// Round 1 opens the project and its deadline (sentence 1); round 2's reply (sentence 2) names who has the chart list.
const answers = [
  turn({ projectsDetected: [{ id: "westlake", identityId: "research", name: "西湖合作", summary: "" }],
    slotUpdates: [{ identityId: "research", projectId: "westlake", slot: "deadline", value: "10/31 前投出", status: "confirmed", refs: [1] }] }),
  turn({ slotUpdates: [{ identityId: "research", projectId: "westlake", slot: "chart_owner", value: "师兄", status: "confirmed", refs: [2] }] }),
  turn()
];
const SECOND = "【项目 A 的图表清单在哪？】选择：师兄给的文档";

async function twoRounds(options: Parameters<typeof fakeRuntime>[2] = {}) {
  const runtime = fakeRuntime(answers, [ONBOARDING_SKILL, ONBOARDING_EXTRACT_SKILL], { routes: [{ match: EXTRACT, answers }], ...options });
  const run = createOnboardingSessionRunner(store, workspaceId, "C:\\repo", () => runtime.rpc, { extract: "await", lanes: false });
  await run({ sessionId: "s1", text: "西湖那篇 10/31 前要投出，数据下周到。" });
  await run({ sessionId: "s1", text: SECOND });
  return { ...runtime, run };
}
const dialogue = (prompts: string[]) => prompts.filter((prompt) => !prompt.includes(EXTRACT) && !prompt.includes("search_evidence"));

test("撤回 takes the last round back from the ledger and reverts the thread to before that round's first turn", async () => {
  const { rpc, reverts, prompts, run, threadStarts } = await twoRounds();
  const thread = store.getOnboardingSession(workspaceId, "s1")!.codexThreadId!;
  const round = store.listOnboardingMessages(workspaceId, "s1").at(-1)!.content as { codexTurn?: { threadId: string; turnId: string } };
  expect(round.codexTurn).toEqual({ threadId: thread, turnId: expect.stringMatching(/^turn-\d+$/) });
  // The first round started the thread: its turn is kept too, marked as the thread's first.
  expect((store.listOnboardingMessages(workspaceId, "s1")[1]!.content as { codexTurn?: unknown }).codexTurn)
    .toEqual({ threadId: thread, turnId: expect.stringMatching(/^turn-\d+$/), first: true });
  // The thread compacts itself at the interview's own line (Codex `model_auto_compact_token_limit`), beside the app's compaction between rounds.
  const configs = threadStarts().map((start) => start.config as Record<string, unknown>);
  expect(configs.find((config) => config.compact_prompt)?.model_auto_compact_token_limit).toBe(120_000);
  // A run that keeps no thread (the extraction) is left to the runtime's own default.
  expect(configs.find((config) => !config.compact_prompt)?.model_auto_compact_token_limit).toBeUndefined();
  expect(store.questionByKey(workspaceId, "iq:s1:2:q1")).toMatchObject({ status: "answered" });
  expect(store.listProfileFacts(workspaceId).map((fact) => fact.slot)).toContain("chart_owner");

  const outcome = await withdrawRound(store, workspaceId, "s1", 3, rpc);
  expect(outcome).toMatchObject({ state: "withdrawn", fromSeq: 3, toSeq: 4, text: SECOND, facts: 1, thread: "reverted" });
  expect(reverts()).toEqual([{ threadId: thread, beforeTurnId: round.codexTurn!.turnId }]);
  expect(store.listOnboardingMessages(workspaceId, "s1").map((message) => message.seq)).toEqual([1, 2]);
  // The fact the withdrawn reply gave is gone, the one before it stays; the question it answered is open again, the one it asked dropped.
  expect(store.listProfileFacts(workspaceId).map((fact) => fact.slot)).not.toContain("chart_owner");
  expect(store.listProfileFacts(workspaceId).map((fact) => fact.slot)).toContain("deadline");
  expect(store.questionByKey(workspaceId, "iq:s1:2:q1")).toMatchObject({ status: "open", answer: "" });
  expect(store.questionByKey(workspaceId, "iq:s1:4:q1")).toMatchObject({ status: "dropped" });
  expect(readExtractState(store, workspaceId, "s1").upTo).toBe(2);
  expect(store.listEvents(workspaceId, { type: "onboarding.changed", change: "withdrawn" }).at(-1)?.payload).toEqual({ change: "withdrawn", fromSeq: 3, toSeq: 4, facts: 1, points: 0 });

  // The next round goes on the same thread with the next number, never a withdrawn one.
  await run({ sessionId: "s1", text: "图表在聊天记录里" });
  expect(store.listOnboardingMessages(workspaceId, "s1").map((message) => message.seq)).toEqual([1, 2, 5, 6]);
  expect(store.getOnboardingSession(workspaceId, "s1")?.codexThreadId).toBe(thread);
  expect(dialogue(prompts()).at(-1)).toContain("reply-5");
  expect(dialogue(prompts()).some((prompt) => prompt.includes("history"))).toBe(false);
});

test("when the runtime refuses the revert, the next round rebuilds the thread from what is left, never a fresh one without history", async () => {
  const { rpc, reverts, threadStarts, prompts, run } = await twoRounds({ revertFails: true });
  const thread = store.getOnboardingSession(workspaceId, "s1")!.codexThreadId!;
  const outcome = await withdrawRound(store, workspaceId, "s1", 3, rpc);
  expect(outcome).toMatchObject({ state: "withdrawn", thread: "rebuild" });
  expect(reverts()).toHaveLength(2);
  expect(store.getOnboardingSession(workspaceId, "s1")?.coverage).toMatchObject({ rebuildFrom: thread });
  const starts = threadStarts().length;
  await run({ sessionId: "s1", text: "图表在聊天记录里" });
  expect(threadStarts().length).toBeGreaterThan(starts);
  const rebuilt = dialogue(prompts()).find((prompt) => prompt.includes("history")) ?? "";
  expect(rebuilt).toContain("西湖那篇 10/31 前要投出");
  expect(rebuilt).not.toContain("师兄给的文档】");
  expect(store.getOnboardingSession(workspaceId, "s1")?.codexThreadId).not.toBe(thread);
});

test("回退到这里 on a middle message takes it and every later round back, and reverts the thread before that round's first turn", async () => {
  const { rpc, reverts, run, threadStarts } = await twoRounds();
  await run({ sessionId: "s1", text: "第三句：数据下周三到" });
  const thread = store.getOnboardingSession(workspaceId, "s1")!.codexThreadId!;
  const messages = store.listOnboardingMessages(workspaceId, "s1");
  expect(messages.map((message) => message.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(interviewWithdrawFloor(messages, thread)).toBe(1);
  const middle = (messages[3]!.content as { codexTurn: { turnId: string } }).codexTurn;
  const starts = threadStarts().length;

  const outcome = await withdrawRound(store, workspaceId, "s1", 3, rpc);
  // The words of the message chosen go back into the box; the later answer is gone with its round.
  expect(outcome).toMatchObject({ state: "withdrawn", fromSeq: 3, toSeq: 6, text: SECOND, facts: 1, thread: "reverted" });
  expect(reverts()).toEqual([{ threadId: thread, beforeTurnId: middle.turnId }]);
  expect(store.listOnboardingMessages(workspaceId, "s1").map((message) => message.seq)).toEqual([1, 2]);
  expect(store.listProfileFacts(workspaceId).map((fact) => fact.slot)).not.toContain("chart_owner");
  expect(store.listProfileFacts(workspaceId).map((fact) => fact.slot)).toContain("deadline");
  expect(store.questionByKey(workspaceId, "iq:s1:4:q1")).toMatchObject({ status: "dropped" });
  expect(store.questionByKey(workspaceId, "iq:s1:6:q1")).toMatchObject({ status: "dropped" });
  expect(readExtractState(store, workspaceId, "s1").upTo).toBe(2);
  // The interview goes on in the same thread.
  await run({ sessionId: "s1", text: "图表在聊天记录里" });
  expect(store.getOnboardingSession(workspaceId, "s1")?.codexThreadId).toBe(thread);
  expect(threadStarts().filter((start) => (start.config as Record<string, unknown>).compact_prompt)).toHaveLength(
    threadStarts().slice(0, starts).filter((start) => (start.config as Record<string, unknown>).compact_prompt).length);
});

test("withdrawing the round that started the thread rebuilds it: there is nothing before its first turn to go back to", async () => {
  const { rpc, reverts } = await twoRounds();
  const thread = store.getOnboardingSession(workspaceId, "s1")!.codexThreadId!;
  expect(await withdrawRound(store, workspaceId, "s1", 2, rpc)).toMatchObject({ state: "blocked", code: "WITHDRAW_NOT_FOUND" });
  expect(await withdrawRound(store, workspaceId, "s1", 1, rpc)).toMatchObject({ state: "withdrawn", fromSeq: 1, toSeq: 4, thread: "rebuild" });
  expect(reverts()).toEqual([]);
  expect(store.listOnboardingMessages(workspaceId, "s1")).toEqual([]);
  expect(store.getOnboardingSession(workspaceId, "s1")?.coverage).toMatchObject({ rebuildFrom: thread });
});

test("a reply tried again after a failure keeps the turn its first attempt began with", async () => {
  // The second reply's first attempt ends with two empty answers (a failure); the retry answers.
  const runtime = fakeRuntime([answers[0]!, "", "", answers[1]!, turn()], [ONBOARDING_SKILL, ONBOARDING_EXTRACT_SKILL], { routes: [{ match: EXTRACT, answers }] });
  const run = createOnboardingSessionRunner(store, workspaceId, "C:\\repo", () => runtime.rpc, { extract: "await", lanes: false });
  await run({ sessionId: "s1", text: "西湖那篇 10/31 前要投出，数据下周到。" });
  expect(await run({ sessionId: "s1", text: SECOND })).toMatchObject({ state: "blocked" });
  const pending = (store.getOnboardingSession(workspaceId, "s1")!.coverage as { pendingTurn?: { seq: number; turnId: string } }).pendingTurn;
  expect(pending).toMatchObject({ seq: 3, turnId: expect.stringMatching(/^turn-\d+$/) });
  expect(await run({ sessionId: "s1", text: "" })).toMatchObject({ state: "asked" });
  const round = store.listOnboardingMessages(workspaceId, "s1").at(-1)!.content as { codexTurn?: { turnId: string; first?: boolean } };
  expect(round.codexTurn).toMatchObject({ turnId: pending!.turnId });
  expect(round.codexTurn?.first).toBeUndefined();
  expect((store.getOnboardingSession(workspaceId, "s1")!.coverage as { pendingTurn?: unknown }).pendingTurn).toBeUndefined();
  // Withdrawn, the thread goes back to before the first attempt, so neither attempt stays on it.
  expect(await withdrawRound(store, workspaceId, "s1", 3, runtime.rpc)).toMatchObject({ state: "withdrawn", thread: "reverted" });
  expect(runtime.reverts().at(-1)).toEqual({ threadId: store.getOnboardingSession(workspaceId, "s1")!.codexThreadId, beforeTurnId: pending!.turnId });
});

test("a message from before the thread was rebuilt cannot be gone back to", async () => {
  const { rpc, run } = await twoRounds({ revertFails: true });
  expect(await withdrawRound(store, workspaceId, "s1", 3, rpc)).toMatchObject({ state: "withdrawn", thread: "rebuild" });
  await run({ sessionId: "s1", text: "图表在聊天记录里" });
  const session = store.getOnboardingSession(workspaceId, "s1")!;
  expect(interviewWithdrawFloor(store.listOnboardingMessages(workspaceId, "s1"), session.codexThreadId)).toBe(5);
  expect(await withdrawRound(store, workspaceId, "s1", 1, rpc)).toMatchObject({ state: "blocked", code: "WITHDRAW_TOO_EARLY" });
  expect(store.listOnboardingMessages(workspaceId, "s1").map((message) => message.seq)).toEqual([1, 2, 5, 6]);
});

test("an extraction reading the withdrawn words is let finish before the cleanup", async () => {
  const { rpc } = await twoRounds();
  const sentences = store.sentencesOf(workspaceId, "reply", "s1#3").map((sentence) => sentence.id);
  let release = () => {};
  const extraction = requestExtraction(workspaceId, async (): Promise<ExtractOutcome> => {
    await new Promise<void>((resolve) => { release = resolve; });
    store.upsertProfileFact({ workspaceId, identityId: "research", projectId: "westlake", slot: "late", value: "师兄", status: "confirmed", sourceRef: "reply-3",
      sourceQuote: "", sourceSentences: sentences, updatedAt: new Date().toISOString() });
    return { state: "done", sessionId: "s1", replies: 1, files: 0, facts: 1, more: false };
  });
  const withdrawing = withdrawRound(store, workspaceId, "s1", 3, rpc);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(store.listOnboardingMessages(workspaceId, "s1")).toHaveLength(4);
  release();
  await extraction;
  expect(await withdrawing).toMatchObject({ state: "withdrawn" });
  expect(store.listProfileFacts(workspaceId).map((fact) => fact.slot)).not.toContain("late");
});
