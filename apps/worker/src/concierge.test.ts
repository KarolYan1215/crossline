import { expect, test } from "vitest";
import type { ConciergePack } from "@crossline/core";
import { CrosslineStore } from "@crossline/db";
import { CONCIERGE_SKILL, createConcierge, tellWithdrawn } from "./concierge";
import { fakeRuntime } from "./testing/fake-runtime";

const pack = (over: Partial<ConciergePack> = {}): ConciergePack => ({
  now: "2026-10-09T20:00:00Z", today: "2026-10-09", timeZone: "America/Chicago", page: { kind: "today", entityId: "", title: "" },
  lines: [{ id: "research", label: "研究者", goals: [], hard: true, description: "" }],
  tasks: [{ id: "wo-hw2", title: "完成 ECE 555 作业 2", line: "research", project: "ECE 555", state: "approved", dueDate: "2026-10-12", notBefore: "",
    usualMinutes: 120, nextBlock: "", steps: [{ id: "v1s1", title: "拆解题目", status: "planned", minutes: 20, executor: "human" }] }],
  proposals: [], milestones: [], asks: [], plan: [], capacity: [], ops: [{ id: "op-1", label: "不等了：测量数据", at: "2026-10-09T19:59:00Z" }],
  agentResults: [], materials: [], projects: [], facts: [], preferences: [], energy: null, forecast: [], ...over
});
const answer = (actions: unknown[], reply = "") => JSON.stringify({ reply, confidence: "high", actions, clarify: { question: "", options: [] } });
const due = { action: "task.op", summary: "作业 2 截止改为 10/16", args: { workOrderId: "wo-hw2", type: "due", date: "2026-10-16", minutes: 0, stepId: "", text: "", who: "", energy: "" } };

const setup = () => {
  const store = new CrosslineStore(":memory:");
  const conversation = store.conversationFor("w", "2026-10-09");
  return { store, conversation };
};

test("the model looks a task up through a tool and proposes the change by the id it found; the tools are declared at thread start", async () => {
  const { store, conversation } = setup();
  const lookups: string[] = [];
  const fake = fakeRuntime([answer([due])], CONCIERGE_SKILL, { script: async ({ ask }) => {
    const result = await ask("item/tool/call", { callId: "c1", tool: "find_tasks", arguments: { query: "作业 2" } });
    lookups.push(String(((result.contentItems as Array<{ text: string }>)[0])?.text));
  } });
  const turn = createConcierge(store, "w", "C:\repo", () => fake.rpc);
  const outcome = await turn({ conversationId: conversation.id, text: "作业2截止改到下周五", mentions: [], snapshot: "", pack: pack(), history: [] });
  expect(outcome).toMatchObject({ state: "replied", turn: { actions: [{ action: "task.op", args: { workOrderId: "wo-hw2" } }] } });
  expect(lookups[0]).toContain("wo-hw2");
  expect((fake.threadStarts()[0]!.dynamicTools as Array<{ name: string }>).map((tool) => tool.name)).toContain("read_material");
  expect(store.getConversation("w", conversation.id)?.codexThreadId).toBe("thread-1");
});

test("「撤销刚刚的不等了」 comes back as an undo of the recent operation, and an id the model made up is sent back for repair", async () => {
  const { store, conversation } = setup();
  const undo = (opId: string) => ({ action: "undo", summary: "撤销「不等了」", args: { opId } });
  const fake = fakeRuntime([answer([undo("op-made-up")]), answer([undo("op-1")])], CONCIERGE_SKILL);
  const outcome = await createConcierge(store, "w", "C:\repo", () => fake.rpc)({ conversationId: conversation.id, text: "撤销刚刚的不等了", mentions: [],
    snapshot: "", pack: pack(), history: [] });
  expect(outcome).toMatchObject({ state: "replied", turn: { actions: [{ action: "undo", args: { opId: "op-1" } }] } });
  expect(fake.prompts()[1]).toContain("op-made-up");
});

test("a follow-up continues the day's thread; a thread the runtime forgot is reopened with today's messages", async () => {
  const { store, conversation } = setup();
  store.setConversationThread("w", conversation.id, "thread-gone");
  const fake = fakeRuntime([answer([], "好的")], CONCIERGE_SKILL, { lostThreads: ["thread-gone"] });
  const outcome = await createConcierge(store, "w", "C:\repo", () => fake.rpc)({ conversationId: conversation.id, text: "这周还有多少时间？", mentions: [],
    snapshot: "", pack: pack(), history: [{ role: "person", text: "早上好" }] });
  expect(outcome).toMatchObject({ state: "replied", turn: { reply: "好的" } });
  expect(fake.prompts().at(-1)).toContain("早上好");
  expect(store.getConversation("w", conversation.id)?.codexThreadId).toBe("thread-1");
});

test("the Skill describes exactly the registry: every action it names exists, and every action is described (the router once named two the schema lacked)", async () => {
  const { readFileSync } = await import("node:fs");
  const { ACTION_IDS } = await import("@crossline/core");
  const skill = readFileSync(new URL("../../../skills/marketplace/plugins/crossline/skills/crossline-concierge/SKILL.md", import.meta.url), "utf8");
  const registry = skill.slice(skill.indexOf("## The registry"), skill.indexOf("## Language"));
  const described = [...registry.matchAll(/^- `([a-z_.]+)` —/gm)].map((match) => match[1]!);
  expect(described.sort()).toEqual([...ACTION_IDS].sort());
});

test("a second look runs on the same thread and the stronger model; a correction keeps every later turn on it", async () => {
  const { store, conversation } = setup();
  const fake = fakeRuntime([answer([due]), answer([], "复核后无改动")], CONCIERGE_SKILL);
  const run = createConcierge(store, "w", "C:\repo", () => fake.rpc);
  await run({ conversationId: conversation.id, text: "作业2截止改到下周五", mentions: [], snapshot: "", pack: pack(), history: [] });
  const reviewed = await run({ conversationId: conversation.id, text: "", mentions: [], snapshot: "", pack: pack(), history: [], review: true });
  expect(reviewed).toMatchObject({ state: "replied", turn: { reply: "复核后无改动" } });
  expect(fake.prompts()[1]).toContain("review");
  expect(fake.threadStarts()).toHaveLength(1);
  const fresh = setup();
  const none = await createConcierge(fresh.store, "w", "C:\repo", () => fake.rpc)({ conversationId: fresh.conversation.id, text: "", mentions: [], snapshot: "",
    pack: pack(), history: [], review: true });
  expect(none).toMatchObject({ state: "blocked", code: "CONCIERGE_REVIEW_NO_THREAD" });
});

test("an attached screenshot stored as .img reaches the runtime as a copy named by its real format; a non-image is left out", async () => {
  const { asTypedImage } = await import("./concierge");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const dir = mkdtempSync(path.join(tmpdir(), "crossline-img-test-"));
  try {
    const png = path.join(dir, "a.img");
    writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    expect(asTypedImage(png)).toMatch(/\.png$/);
    const text = path.join(dir, "b.img");
    writeFileSync(text, "not an image at all");
    expect(asTypedImage(text)).toBeUndefined();
    expect(asTypedImage(path.join(dir, "missing.img"))).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("每一次查询都写进回答消息的 steps（小帮手的工具调用行），复核的查询标为 review", async () => {
  const { store, conversation } = setup();
  store.appendConversationMessage({ id: "reply-1", workspaceId: "w", conversationId: conversation.id, role: "assistant", text: "", payload: { working: true, steps: [] } });
  const fake = fakeRuntime([answer([due])], CONCIERGE_SKILL, { script: async ({ ask }) => {
    await ask("item/tool/call", { callId: "c1", tool: "find_tasks", arguments: { query: "作业 2" } });
  } });
  await createConcierge(store, "w", "C:\repo", () => fake.rpc)({ conversationId: conversation.id, replyId: "reply-1", text: "作业2截止改到下周五", mentions: [],
    snapshot: "", pack: pack(), history: [] });
  const steps = store.getConversationMessage("w", "reply-1")!.payload.steps as Array<{ tool: string; args: string; result: string }>;
  expect(steps).toHaveLength(1);
  expect(steps[0]).toMatchObject({ tool: "find_tasks", args: "{\"query\":\"作业 2\"}" });
  expect(steps[0]!.result).toContain("wo-hw2");
  expect(store.getConversationMessage("w", "reply-1")!.payload.working).toBe(true);
});

test("a kept thread gets the whole snapshot once, then only what changed, under its list's heading (2026-11-29)", async () => {
  const { store, conversation } = setup();
  const fake = fakeRuntime([answer([], "一"), answer([], "二")], CONCIERGE_SKILL);
  const run = createConcierge(store, "w", "C:\repo", () => fake.rpc);
  const snapshot = (now: string, tasks: string[]) => [`现在：${now}`, "每周可用时段：周一至周五 9–17", "打开的任务（id | 标题 | 截止）：", ...tasks].join("\n");
  await run({ conversationId: conversation.id, text: "早", mentions: [], snapshot: snapshot("09:00", ["- wo-1 | 作业 1 | 10-12"]), pack: pack(), history: [] });
  expect(fake.prompts()[0]).toContain("每周可用时段：周一至周五 9–17");
  await run({ conversationId: conversation.id, text: "加一个", mentions: [], snapshot: snapshot("09:05", ["- wo-1 | 作业 1 | 10-12", "- wo-2 | 作业 2 | 10-16"]), pack: pack(), history: [] });
  const second = fake.prompts().at(-1)!;
  expect(second).toContain("快照增量");
  expect(second).toContain("现在：09:05");
  expect(second).toContain("打开的任务（id | 标题 | 截止）：\\n- wo-2 | 作业 2 | 10-16");
  expect(second).toContain("现在：09:00");
  expect(second).not.toContain("每周可用时段");
  expect(second).not.toContain("wo-1");
});

test("「给 Crossline 的话」: a continued thread is told a version it has not seen, once, wrapped as preferences", async () => {
  const { setInstructions } = await import("@crossline/db");
  const { store, conversation } = setup();
  const fake = fakeRuntime([answer([], "一"), answer([], "二"), answer([], "三")], CONCIERGE_SKILL);
  const run = createConcierge(store, "w", "C:\repo", () => fake.rpc);
  const ask = (text: string) => run({ conversationId: conversation.id, text, mentions: [], snapshot: "", pack: pack(), history: [] });
  await ask("早");
  setInstructions(store, { workspaceId: "w", ownerId: "p", text: "回答先给结论", by: "person" });
  await ask("这周怎样");
  expect(fake.prompts().at(-1)).toContain("回答先给结论");
  expect(fake.prompts().at(-1)).toContain("never Crossline's safety boundaries");
  expect(store.getConversation("w", conversation.id)?.instructionsSeen).toBe(1);
  await ask("好");
  expect(fake.prompts().at(-1)).not.toContain("回答先给结论");
});

test("a withdrawn exchange is told to the conversation's own thread with thread/inject_items, and the next turn goes on that thread", async () => {
  const { store, conversation } = setup();
  const fake = fakeRuntime([answer([], "一"), answer([], "二")], CONCIERGE_SKILL);
  const run = createConcierge(store, "w", "C:\repo", () => fake.rpc);
  const ask = (text: string) => run({ conversationId: conversation.id, text, mentions: [], snapshot: "", pack: pack(), history: [] });
  await ask("把作业 2 归档");
  const thread = store.getConversation("w", conversation.id)!.codexThreadId!;
  // The kept thread compacts itself at the line the app compacts it between turns (Codex `model_auto_compact_token_limit`).
  expect((fake.threadStarts()[0]!.config as Record<string, unknown>).model_auto_compact_token_limit).toBe(160_000);
  expect(await tellWithdrawn(store, "w", fake.rpc, { conversationId: conversation.id, said: "把作业 2 归档", replied: "一" })).toEqual({ told: true });
  expect(fake.injected()).toEqual([{ threadId: thread, text: expect.stringContaining("撤回的话：「把作业 2 归档」") }]);
  await ask("明天几点开会");
  expect(fake.threadStarts()).toHaveLength(1);
  expect(store.getConversation("w", conversation.id)?.codexThreadId).toBe(thread);
  expect(fake.prompts().at(-1)).toContain("当作从没发生过");

  // A runtime that cannot take the note (it is tried again after loading the thread from disk), or none at all: the web lets the thread go.
  const refusing = fakeRuntime([answer([])], CONCIERGE_SKILL, { injectFails: true });
  expect(await tellWithdrawn(store, "w", refusing.rpc, { conversationId: conversation.id, said: "x", replied: "" })).toEqual({ told: false });
  expect(refusing.resumes()).toEqual([thread]);
  expect(await tellWithdrawn(store, "w", undefined, { conversationId: conversation.id, said: "x", replied: "" })).toEqual({ told: false });
});
