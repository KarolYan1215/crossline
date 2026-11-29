import { afterEach, expect, test, vi } from "vitest";
import { continueSkillTurn, createRuntimePool, runCodexSkill, THREAD_KEEP_MS, threadKeepMs } from "@crossline/codex";
import { fakeRuntime } from "./testing/fake-runtime";

const SKILL = "crossline:crossline-concierge";
const options = { skillName: SKILL, cwd: "C:\\repo", developerInstructions: "x", outputSchema: {}, prepareInput: (input: unknown) => input,
  validateOutput: (output: unknown) => output, onAudit: () => {}, timeoutMs: 5_000 };
const turnOptions = { skillName: SKILL, cwd: "C:\\repo", outputSchema: {}, validateOutput: (output: unknown) => output, onAudit: () => {}, timeoutMs: 5_000 };
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const logged = (spy: ReturnType<typeof vi.spyOn>, type: string) => spy.mock.calls.map((call: unknown[]) => { try { return JSON.parse(String(call[0])); } catch { return undefined; } })
  
  .filter((line: Record<string, unknown> | undefined): line is Record<string, unknown> => line?.type === type);

afterEach(() => { vi.restoreAllMocks(); });

test("a conversation whose context passed 60% of the window is compacted between turns, and the next turn waits for it", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const runtime = fakeRuntime(["{}", "{\"next\":true}"], SKILL, { usage: { input: 70_000, output: 2_000 }, contextWindow: 100_000 });
  const first = await runCodexSkill(runtime.rpc, {}, { ...options, keepThread: true });
  expect(first.ok).toBe(true);
  const next = await continueSkillTurn(runtime.rpc, first.audit.threadId!, "下一句", turnOptions);
  expect(next).toMatchObject({ ok: true, output: { next: true } });
  // The compaction sits between the two turns: nothing was sent on the thread while it ran.
  const order = runtime.calls().filter((method) => method === "turn/start" || method === "thread/compact/start");
  expect(order.slice(0, 3)).toEqual(["turn/start", "thread/compact/start", "turn/start"]);
  await settle();
  const compacted = logged(info, "skill.compacted");
  expect(compacted[0]).toMatchObject({ skill: SKILL, threadId: first.audit.threadId, ok: true, beforeTokens: 72_000, window: 100_000 });
});

test("through a runtime pool the next turn still waits for the compaction (hosted beta, 2026-11-28)", async () => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  // The pool hands each run its member's client; the turn's line and the compaction's were keyed by different client objects, so a
  // turn sent during the compaction was refused: `ActiveTurnNotSteerable { turn_kind: Compact }`.
  const runtime = fakeRuntime(["{}", "{\"next\":true}"], SKILL, { usage: { input: 70_000, output: 2_000 }, contextWindow: 100_000, delayMs: 30 });
  const pool = createRuntimePool(runtime.rpc, () => []);
  const first = await runCodexSkill(pool, {}, { ...options, keepThread: true });
  expect(first.ok).toBe(true);
  const next = await continueSkillTurn(pool, first.audit.threadId!, "下一句", turnOptions);
  expect(next).toMatchObject({ ok: true, output: { next: true } });
  expect(runtime.calls().filter((method) => method === "turn/start" || method === "thread/compact/start").slice(0, 3))
    .toEqual(["turn/start", "thread/compact/start", "turn/start"]);
});

test("a context well inside the window is left alone, and a one-off run is never compacted", async () => {
  const small = fakeRuntime(["{}", "{}"], SKILL, { usage: { input: 20_000, output: 1_000 }, contextWindow: 100_000 });
  const first = await runCodexSkill(small.rpc, {}, { ...options, keepThread: true });
  await continueSkillTurn(small.rpc, first.audit.threadId!, "下一句", turnOptions);
  await settle();
  expect(small.calls()).not.toContain("thread/compact/start");

  const oneOff = fakeRuntime(["{}"], SKILL, { usage: { input: 90_000, output: 1_000 }, contextWindow: 100_000 });
  await runCodexSkill(oneOff.rpc, {}, options);
  await settle();
  expect(oneOff.calls()).not.toContain("thread/compact/start");
});

test("the interview's thread is compacted past 75% of the window or 120k tokens, whichever comes first, and is kept an hour", async () => {
  const interview = "crossline:crossline-onboarding";
  expect(threadKeepMs(interview)).toBe(60 * 60_000);
  expect(threadKeepMs(SKILL)).toBe(THREAD_KEEP_MS);
  const at72 = fakeRuntime(["{}", "{}"], interview, { usage: { input: 70_000, output: 2_000 }, contextWindow: 100_000 });
  const first = await runCodexSkill(at72.rpc, {}, { ...options, skillName: interview, keepThread: true });
  await continueSkillTurn(at72.rpc, first.audit.threadId!, "下一句", { ...turnOptions, skillName: interview });
  await settle();
  expect(at72.calls()).not.toContain("thread/compact/start");

  const at78 = fakeRuntime(["{}", "{}"], interview, { usage: { input: 76_000, output: 2_000 }, contextWindow: 100_000 });
  const again = await runCodexSkill(at78.rpc, {}, { ...options, skillName: interview, keepThread: true });
  await continueSkillTurn(at78.rpc, again.audit.threadId!, "下一句", { ...turnOptions, skillName: interview });
  await settle();
  expect(at78.calls()).toContain("thread/compact/start");

  // A large window (2026-11-27): 122k of 400k is far from 75%, but past the interview's 120k.
  const large = fakeRuntime(["{}", "{}"], interview, { usage: { input: 120_000, output: 2_000 }, contextWindow: 400_000 });
  const third = await runCodexSkill(large.rpc, {}, { ...options, skillName: interview, keepThread: true });
  await continueSkillTurn(large.rpc, third.audit.threadId!, "下一句", { ...turnOptions, skillName: interview });
  await settle();
  expect(large.calls()).toContain("thread/compact/start");
});

test("a window the runtime did not report is no reason to compact (its own automatic compaction still holds)", async () => {
  const runtime = fakeRuntime(["{}", "{}"], SKILL, { usage: { input: 900_000, output: 1_000 } });
  const first = await runCodexSkill(runtime.rpc, {}, { ...options, keepThread: true });
  await continueSkillTurn(runtime.rpc, first.audit.threadId!, "下一句", turnOptions);
  await settle();
  expect(runtime.calls()).not.toContain("thread/compact/start");
});

test("a run told to go on in a thread resumes it with the settings a new one would get, and starts none", async () => {
  const runtime = fakeRuntime(["{}", "{\"again\":true}"], SKILL);
  const first = await runCodexSkill(runtime.rpc, {}, options);
  await settle();
  const second = await runCodexSkill(runtime.rpc, {}, { ...options, resumeThreadId: first.audit.threadId! });
  expect(second).toMatchObject({ ok: true, output: { again: true }, audit: { threadId: first.audit.threadId, resumed: true } });
  expect(runtime.threadStarts()).toHaveLength(1);
  const resumed = runtime.resumeParams()[0]!;
  // The same isolation as at the start: read-only, untrusted, and the feature switches given again.
  expect(resumed).toMatchObject({ threadId: first.audit.threadId, excludeTurns: true, sandbox: "read-only", approvalPolicy: "untrusted" });
  expect(resumed.config).toMatchObject({ "features.shell_tool": false });
  expect(resumed).not.toHaveProperty("dynamicTools");
});

test("a thread the runtime no longer has is replaced by a new one, and the run says so", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const runtime = fakeRuntime(["{\"fresh\":true}"], SKILL, { lostThreads: ["thread-gone"] });
  const result = await runCodexSkill(runtime.rpc, {}, { ...options, resumeThreadId: "thread-gone" });
  expect(result).toMatchObject({ ok: true, output: { fresh: true }, audit: { threadId: "thread-1", resumed: false } });
  expect(runtime.threadStarts()).toHaveLength(1);
  expect(logged(info, "skill.resume_lost")[0]).toMatchObject({ threadId: "thread-gone" });
});

// 2026-11-28: the interview's ledger snapshots went in the person's message, and a compaction keeps the latest user messages verbatim —
// nine old snapshots survived one, so each compaction left ~100k tokens behind and the next came two rounds later. A note now goes in as
// a developer message, which the compaction drops.
test("a turn's note is added as a developer message after the queued compaction and before the turn, and the prompt is the message alone", async () => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  const runtime = fakeRuntime(["{}", "{\"next\":true}"], SKILL, { usage: { input: 70_000, output: 2_000 }, contextWindow: 100_000 });
  const first = await runCodexSkill(runtime.rpc, {}, { ...options, keepThread: true });
  const next = await continueSkillTurn(runtime.rpc, first.audit.threadId!, "下一句", { ...turnOptions, developerNote: "〔账本快照〕" });
  expect(next).toMatchObject({ ok: true, output: { next: true } });
  const order = runtime.calls().filter((method) => ["turn/start", "thread/compact/start", "thread/inject_items"].includes(method));
  expect(order.slice(0, 4)).toEqual(["turn/start", "thread/compact/start", "thread/inject_items", "turn/start"]);
  expect(runtime.injected()).toEqual([{ threadId: first.audit.threadId, text: "〔账本快照〕" }]);
  expect(runtime.inputs().at(-1)![0]).toBe("下一句");
});

test("a runtime that refuses the developer message gets the note ahead of the message, and the fallback is logged", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const runtime = fakeRuntime(["{}", "{\"next\":true}"], SKILL, { injectFails: true });
  const first = await runCodexSkill(runtime.rpc, {}, { ...options, keepThread: true });
  const next = await continueSkillTurn(runtime.rpc, first.audit.threadId!, "下一句", { ...turnOptions, developerNote: "〔账本快照〕" });
  expect(next).toMatchObject({ ok: true, output: { next: true } });
  expect(runtime.inputs().at(-1)![0]).toBe("〔账本快照〕\n\n下一句");
  expect(logged(info, "skill.note_inline")[0]).toMatchObject({ skill: SKILL });
});

// The owner's decision of 2026-11-28 (B): a Skill whose text the runtime would inject after the input goes in the developer
// instructions instead, ahead of anything that changes, and the prompt no longer names it (it would be injected twice).
test("a run given its Skill's text carries it in the developer instructions and does not name the Skill in the prompt", async () => {
  const runtime = fakeRuntime(["{}"], SKILL);
  const result = await runCodexSkill(runtime.rpc, { a: 1 }, { ...options, skillBody: "# 整理规则\n先读后写。" });
  expect(result.ok).toBe(true);
  expect(String(runtime.threadStarts()[0]!.developerInstructions)).toContain("x\n\n# 整理规则\n先读后写。");
  expect(runtime.prompts()[0]).not.toContain("$crossline:");
  const plain = fakeRuntime(["{}"], SKILL);
  await runCodexSkill(plain.rpc, { a: 1 }, options);
  expect(plain.prompts()[0]!.startsWith("$crossline:crossline-concierge")).toBe(true);
});
