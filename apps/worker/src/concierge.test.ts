import { expect, test } from "vitest";
import type { ConciergePack } from "@crossline/core";
import { CrosslineStore } from "@crossline/db";
import { CONCIERGE_SKILL, CONCIERGE_THREADS_SETTING, CONCIERGE_THREAD_VERSION, createConcierge, tellWithdrawn, threadFor } from "./concierge";
import { fakeRuntime } from "./testing/fake-runtime";

const pack = (over: Partial<ConciergePack> = {}): ConciergePack => ({
  now: "2026-10-09T20:00:00Z", today: "2026-10-09", timeZone: "America/Chicago", page: { kind: "today", entityId: "", title: "" },
  lines: [{ id: "research", label: "研究者", goals: [], hard: true, description: "" }],
  tasks: [{ id: "wo-hw2", title: "完成 ECE 555 作业 2", line: "research", project: "ECE 555", state: "approved", dueDate: "2026-10-12", notBefore: "",
    usualMinutes: 120, nextBlock: "", steps: [{ id: "v1s1", title: "拆解题目", status: "planned", minutes: 20, executor: "human" }] }],
  proposals: [], milestones: [], asks: [], plan: [], capacity: [], ops: [{ id: "op-1", label: "不等了：测量数据", at: "2026-10-09T19:59:00Z" }],
  agentResults: [], materials: [], projects: [], facts: [], preferences: [], energy: null, forecast: [], ...over
});
const due = { action: "task.op", summary: "作业 2 截止改为 10/16", args: { workOrderId: "wo-hw2", type: "due", date: "2026-10-16" } };
/** A tool call the model makes during a turn, and the text the tool answered. */
type Ask = (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
const call = async (ask: Ask, tool: string, args: Record<string, unknown>) =>
  String(((await ask("item/tool/call", { callId: `c-${tool}`, tool, arguments: args })).contentItems as Array<{ text: string }>)[0]?.text);

const setup = () => {
  const store = new CrosslineStore(":memory:");
  const conversation = store.conversationFor("w", "2026-10-09");
  return { store, conversation };
};

test("the model looks a task up, then acts through `act`: the change is collected as done at once, the reply stays prose; the tools are declared at thread start", async () => {
  const { store, conversation } = setup();
  const answers: string[] = [];
  const fake = fakeRuntime(["好，作业 2 的截止改到 10/16 了，可以撤销。"], CONCIERGE_SKILL, { script: async ({ ask }) => {
    answers.push(await call(ask, "find_tasks", { query: "作业 2" }));
    answers.push(await call(ask, "act", due));
  } });
  const turn = createConcierge(store, "w", "C:\\repo", () => fake.rpc);
  const outcome = await turn({ conversationId: conversation.id, text: "作业2截止改到下周五", mentions: [], snapshot: "", pack: pack(), history: [] });
  expect(outcome).toMatchObject({ state: "replied", turn: { reply: "好，作业 2 的截止改到 10/16 了，可以撤销。", direct: [0],
    actions: [{ action: "task.op", args: { workOrderId: "wo-hw2", type: "due", date: "2026-10-16", minutes: 0, stepId: "" } }] } });
  expect(answers[0]).toContain("wo-hw2");
  expect(answers[1]).toContain("立即执行");
  const names = (fake.threadStarts()[0]!.dynamicTools as Array<{ name: string }>).map((tool) => tool.name);
  expect(names).toEqual(expect.arrayContaining(["read_material", "act", "propose", "ask_person", "settings_overview", "mail_search"]));
});

test("an id the model made up is answered at once and fixed in the same turn; only the fixed action is kept", async () => {
  const { store, conversation } = setup();
  const answers: string[] = [];
  const undo = (opId: string) => ({ action: "undo", summary: "撤销「不等了」", args: { opId } });
  const fake = fakeRuntime(["撤销了。"], CONCIERGE_SKILL, { script: async ({ ask }) => {
    answers.push(await call(ask, "act", undo("op-made-up")));
    answers.push(await call(ask, "act", undo("op-1")));
  } });
  const outcome = await createConcierge(store, "w", "C:\\repo", () => fake.rpc)({ conversationId: conversation.id, text: "撤销刚刚的不等了", mentions: [],
    snapshot: "", pack: pack(), history: [] });
  expect(answers[0]).toContain("没有记下");
  expect(outcome).toMatchObject({ state: "replied", turn: { actions: [{ action: "undo", args: { opId: "op-1" } }], direct: [0] } });
});

test("what waits on a button stays a card: `propose`, and `act` on an action the system keeps for the person's press (给 Crossline 的话)", async () => {
  const { store, conversation } = setup();
  const answers: string[] = [];
  const fake = fakeRuntime(["两项等你确认。"], CONCIERGE_SKILL, { script: async ({ ask }) => {
    answers.push(await call(ask, "propose", due));
    answers.push(await call(ask, "act", { action: "instructions.set", summary: "回答先给结论", args: { text: "回答先给结论" } }));
    answers.push(await call(ask, "act", { action: "task.op", summary: "x", args: { workOrderId: "wo-hw2", type: "nope" } }));
  } });
  const outcome = await createConcierge(store, "w", "C:\\repo", () => fake.rpc)({ conversationId: conversation.id, text: "截止改到 16 号，另外以后先给结论", mentions: [],
    snapshot: "", pack: pack(), history: [] });
  expect(answers[0]).toContain("卡片");
  expect(answers[1]).toContain("按按钮");
  expect(answers[2]).toContain("type");
  expect(outcome).toMatchObject({ state: "replied", turn: { direct: [], actions: [{ action: "task.op" }, { action: "instructions.set" }] } });
});

test("`ask_person` becomes the turn's question with its options; `corrects_previous` marks the turn a correction", async () => {
  const { store, conversation } = setup();
  const fake = fakeRuntime(["你指哪一个？"], CONCIERGE_SKILL, { script: async ({ ask }) => {
    await call(ask, "ask_person", { question: "改哪个作业的截止？", options: ["作业 2", "作业 3"] });
    await call(ask, "corrects_previous", {});
  } });
  const outcome = await createConcierge(store, "w", "C:\\repo", () => fake.rpc)({ conversationId: conversation.id, text: "不对，是另一个作业", mentions: [],
    snapshot: "", pack: pack(), history: [] });
  expect(outcome).toMatchObject({ state: "replied", turn: { corrects: true, actions: [],
    clarify: { question: "改哪个作业的截止？", options: [{ label: "作业 2", actions: [] }, { label: "作业 3", actions: [] }] } } });
});

test("mail: without a mailbox the tool says so; with one it searches and reads the person's own mail", async () => {
  const answers: string[] = [];
  const script = async ({ ask }: { ask: Ask }) => {
    answers.push(await call(ask, "mail_search", { text: "seminar", from: "", sinceDays: 30 }));
    answers.push(await call(ask, "mail_read", { id: "m1" }));
  };
  const first = setup();
  const none = fakeRuntime(["没有邮箱。"], CONCIERGE_SKILL, { script });
  await createConcierge(first.store, "w", "C:\\repo", () => none.rpc)({ conversationId: first.conversation.id, text: "seminar 几点", mentions: [], snapshot: "", pack: pack(), history: [] });
  expect(answers[0]).toContain("没有接入邮箱");
  answers.length = 0;
  const searched: unknown[] = [];
  const mail = { search: async (query: { text?: string; from?: string; sinceDays?: number; limit?: number }) => { searched.push(query);
      return [{ id: "m1", from: "a@b.edu", subject: "Seminar", date: "2026-10-08", snippet: "4pm" }]; },
    read: async (id: string) => id === "m1" ? { id, from: "a@b.edu", to: "me", subject: "Seminar", date: "2026-10-08", text: "Seminar at 4pm in room 101" } : undefined };
  const other = setup();
  const withMail = fakeRuntime(["下午 4 点。"], CONCIERGE_SKILL, { script });
  await createConcierge(other.store, "w", "C:\\repo", () => withMail.rpc, { mail: () => mail })({ conversationId: other.conversation.id, text: "seminar 几点",
    mentions: [], snapshot: "", pack: pack(), history: [] });
  expect(searched).toEqual([{ text: "seminar", sinceDays: 30, limit: 15 }]);
  expect(answers[0]).toContain("Seminar");
  expect(answers[1]).toContain("room 101");
});

test("one continuous thread: the next day's conversation continues the same thread; a thread the runtime forgot is reopened with recent messages", async () => {
  const { store, conversation } = setup();
  const fake = fakeRuntime(["一", "二"], CONCIERGE_SKILL);
  const run = createConcierge(store, "w", "C:\\repo", () => fake.rpc);
  await run({ conversationId: conversation.id, text: "早", mentions: [], snapshot: "", pack: pack(), history: [] });
  const tomorrow = store.conversationFor("w", "2026-10-10");
  const next = await run({ conversationId: tomorrow.id, text: "今天呢", mentions: [], snapshot: "", pack: pack(), history: [] });
  expect(next).toMatchObject({ state: "replied", turn: { reply: "二" } });
  expect(fake.threadStarts()).toHaveLength(1);
  expect(threadFor(store, "w", tomorrow)).toBe("thread-1");

  const lost = setup();
  lost.store.setSetting("w", CONCIERGE_THREADS_SETTING, JSON.stringify({ version: CONCIERGE_THREAD_VERSION, main: "thread-gone", named: {} }));
  const gone = fakeRuntime(["好的"], CONCIERGE_SKILL, { lostThreads: ["thread-gone"] });
  const outcome = await createConcierge(lost.store, "w", "C:\\repo", () => gone.rpc)({ conversationId: lost.conversation.id, text: "这周还有多少时间？", mentions: [],
    snapshot: "", pack: pack(), history: [{ role: "person", text: "早上好" }] });
  expect(outcome).toMatchObject({ state: "replied", turn: { reply: "好的" } });
  expect(gone.prompts().at(-1)).toContain("早上好");
  expect(threadFor(lost.store, "w", lost.conversation)).toBe("thread-1");
  expect(lost.store.getConversation("w", lost.conversation.id)?.codexThreadId).toBe("thread-1");
});

test("the Skill stays short and names every tool the turn is given; every action has its field notes for `action_help`", async () => {
  const { readFileSync } = await import("node:fs");
  const { ACTION_IDS, CONCIERGE_TOOL_SPECS, ACTION_DOCS } = await import("@crossline/core");
  const skill = readFileSync(new URL("../../../skills/marketplace/plugins/crossline/skills/crossline-concierge/SKILL.md", import.meta.url), "utf8");
  expect(Buffer.byteLength(skill, "utf8")).toBeLessThan(10_240);
  for (const spec of CONCIERGE_TOOL_SPECS) expect(skill).toContain(`\`${spec.name}\``);
  expect(Object.keys(ACTION_DOCS).sort()).toEqual([...ACTION_IDS].sort());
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

test("每一次查询都写进回答消息的 steps（小帮手的工具调用行）", async () => {
  const { store, conversation } = setup();
  store.appendConversationMessage({ id: "reply-1", workspaceId: "w", conversationId: conversation.id, role: "assistant", text: "", payload: { working: true, steps: [] } });
  const fake = fakeRuntime(["改好了。"], CONCIERGE_SKILL, { script: async ({ ask }) => {
    await ask("item/tool/call", { callId: "c1", tool: "find_tasks", arguments: { query: "作业 2" } });
  } });
  await createConcierge(store, "w", "C:\\repo", () => fake.rpc)({ conversationId: conversation.id, replyId: "reply-1", text: "作业2截止改到下周五", mentions: [],
    snapshot: "", pack: pack(), history: [] });
  const steps = store.getConversationMessage("w", "reply-1")!.payload.steps as Array<{ tool: string; args: string; result: string }>;
  expect(steps).toHaveLength(1);
  expect(steps[0]).toMatchObject({ tool: "find_tasks", args: "{\"query\":\"作业 2\"}" });
  expect(steps[0]!.result).toContain("wo-hw2");
  expect(store.getConversationMessage("w", "reply-1")!.payload.working).toBe(true);
});

test("a kept thread gets the whole snapshot once, then only what changed, under its list's heading (2026-11-29)", async () => {
  const { store, conversation } = setup();
  const fake = fakeRuntime(["一", "二"], CONCIERGE_SKILL);
  const run = createConcierge(store, "w", "C:\\repo", () => fake.rpc);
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
  const fake = fakeRuntime(["一", "二", "三"], CONCIERGE_SKILL);
  const run = createConcierge(store, "w", "C:\\repo", () => fake.rpc);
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
  const fake = fakeRuntime(["一", "二"], CONCIERGE_SKILL);
  const run = createConcierge(store, "w", "C:\\repo", () => fake.rpc);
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
  const refusing = fakeRuntime(["好"], CONCIERGE_SKILL, { injectFails: true });
  expect(await tellWithdrawn(store, "w", refusing.rpc, { conversationId: conversation.id, said: "x", replied: "" })).toEqual({ told: false });
  expect(refusing.resumes()).toEqual([thread]);
  expect(await tellWithdrawn(store, "w", undefined, { conversationId: conversation.id, said: "x", replied: "" })).toEqual({ told: false });
});
