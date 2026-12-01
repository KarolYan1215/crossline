import { expect, test } from "vitest";
import { ACTIONS, ACTION_IDS, actionProblem, CONCIERGE_SCHEMA, actionFromCall, cardActionIndexes, mayActDirectly, settingsOverview, structuredOutputProblems, turnFromCalls, type ConciergeRefs, answerFromPack, type ConciergePack } from "./index";

const refs = (): ConciergeRefs => ({
  tasks: new Map([["wo-1", new Set(["v1s1", "v1s2"])]]), asks: new Map([["wait:w1", new Set(["arrived", "cancelled"])]]),
  ops: new Set(["op-1"]), lines: new Set(["research"]), milestones: new Set(["m1", "m2"]), draftMilestones: new Set(["m2"]),
  proposals: new Set(["wo-2"]), agentResults: new Set(["agent-1"])
});
const op = (args: Record<string, unknown>) => ({ action: "task.op", summary: "改截止", args: { workOrderId: "wo-1", type: "due", date: "2026-10-16", minutes: 0, stepId: "", text: "", who: "", energy: "", ...args } });

test("the output schema is built from every registered action and passes the strict-mode rules", () => {
  expect(structuredOutputProblems(CONCIERGE_SCHEMA)).toEqual([]);
  const branches = (CONCIERGE_SCHEMA.properties.actions as { items: { anyOf: Array<{ properties: { action: { enum: string[] } } }> } }).items.anyOf;
  expect(branches.map((branch) => branch.properties.action.enum[0])).toEqual(ACTION_IDS);
  for (const id of ACTION_IDS) expect(ACTIONS[id].label.length).toBeGreaterThan(0);
});

test("an action naming something that does not exist is answered with what to look up; a valid one passes", () => {
  expect(actionProblem(op({}) as never, refs())).toBe("");
  expect(actionProblem(op({ workOrderId: "nope" }) as never, refs())).not.toBe("");
  expect(actionProblem(op({ type: "step_done", stepId: "v9s9" }) as never, refs())).toContain("stepId 须是该任务的步骤");
  const answer = { action: "ask.answer", summary: "到了", args: { askId: "wait:w1", optionId: "later", fields: [] } };
  expect(actionProblem(answer as never, refs())).not.toBe("");
});

test("「撤销刚刚的不等了」 is an undo of a recent operation, never a new task", () => {
  expect(actionProblem({ action: "undo", summary: "撤销「不等了」", args: { opId: "op-1" } }, refs())).toBe("");
  expect(actionProblem({ action: "undo", summary: "撤销「不等了」", args: { opId: "op-9" } }, refs())).not.toBe("");
});

test("a tool call becomes a full action: missing fields take their empty defaults, a wrong value or field is answered in words", () => {
  expect(actionFromCall({ action: "task.op", summary: " 改截止 ", args: { workOrderId: "wo-1", type: "due", date: "2026-10-16" } })).toMatchObject({ problem: "",
    item: { action: "task.op", summary: "改截止", args: { workOrderId: "wo-1", type: "due", date: "2026-10-16", minutes: 0, stepId: "", text: "" } } });
  expect(actionFromCall({ action: "task.op", summary: "", args: { workOrderId: "wo-1", type: "sideways" } }).problem).toContain("type");
  expect(actionFromCall({ action: "task.op", summary: "", args: { workOrderId: "wo-1", type: "due", colour: "red" } }).problem).toContain("colour");
  expect(actionFromCall({ action: "task.fly", summary: "", args: {} }).problem).toContain("action_help");
});

test("what is done at once and what waits on the person's button (do then tell, 2026-12-01)", () => {
  const act = (action: string, args: Record<string, unknown>) => actionFromCall({ action, summary: "", args }).item!;
  expect(mayActDirectly(act("task.op", { workOrderId: "wo-1", type: "due", date: "2026-10-16" }))).toBe(true);
  expect(mayActDirectly(act("event.create", { title: "组会", date: "2026-10-16", startTime: "15:00", endTime: "16:00" }))).toBe(true);
  expect(mayActDirectly(act("setting.change", { key: "schedule.preset", target: "", value: "x" }))).toBe(true);
  expect(mayActDirectly(act("setting.change", { key: "consent.sleepTracking", target: "", value: "on" }))).toBe(false);
  expect(mayActDirectly(act("instructions.set", { text: "先给结论" }))).toBe(false);
  expect(mayActDirectly(act("automation.change", { automationId: "a1", change: "delete" }))).toBe(false);
  expect(mayActDirectly(act("automation.change", { automationId: "a1", change: "run" }))).toBe(true);
  expect(mayActDirectly(act("workflow.change", { workflowId: "f1", change: "remove" }))).toBe(false);
  expect(mayActDirectly(act("line.change", { lineId: "research", label: "", hard: "", archive: true }))).toBe(false);
  for (const id of ACTION_IDS) if (ACTIONS[id].risk === "commitment") expect(mayActDirectly({ action: id, summary: "", args: {} } as never)).toBe(false);
});

test("a turn is the model's prose plus what its calls collected; a question back keeps its options; an empty turn is refused", () => {
  const item = actionFromCall({ action: "note.add", summary: "记一笔", args: { text: "x" } }).item!;
  const turnOf = turnFromCalls("  记下了。 ", { actions: [{ item, direct: true }, { item, direct: false }], ask: { question: "要提醒吗？", options: ["要", "不用"] }, corrects: false });
  expect(turnOf).toMatchObject({ reply: "记下了。", direct: [0], actions: [{ action: "note.add" }, { action: "note.add" }],
    clarify: { question: "要提醒吗？", options: [{ label: "要", actions: [] }, { label: "不用", actions: [] }] } });
  expect(cardActionIndexes(turnOf)).toEqual([0, 1]);
  expect(() => turnFromCalls("", { actions: [], corrects: false })).toThrow("CONCIERGE_EMPTY");
});

test("an event on a day already past is answered: 「周四」 on a Friday means the coming Thursday", () => {
  const event = { action: "event.create", summary: "与导师开会", args: { title: "与导师开会", date: "2026-10-08", weekdays: [], startTime: "15:00", endTime: "16:00",
    until: "", minutes: 60, lineId: "", location: "" } };
  expect(actionProblem(event as never, { ...refs(), today: "2026-10-09" })).not.toBe("");
  expect(actionProblem({ ...event, args: { ...event.args, date: "2026-10-15" } } as never, { ...refs(), today: "2026-10-09" })).toBe("");
});

test("/setup reads an overview of every account-wide setting with what it does and its current value; action_help gives one action's fields", () => {
  const pack = { settings: [{ key: "schedule.preset", current: "x" }] } as unknown as ConciergePack;
  const overview = settingsOverview(pack);
  expect(overview.length).toBeGreaterThan(5);
  for (const entry of overview) { expect(entry.does.length).toBeGreaterThan(0); expect(entry.key).not.toMatch(/password|token|apiKey/i); }
  const help = JSON.parse(answerFromPack(pack, "action_help", { action: "instructions.set" })) as { does: string; needs?: string };
  expect(help.does).toContain("给 Crossline 的话");
  expect(help.needs).toContain("propose");
});

test("a reminder every few hours is an automation, not a reminder once at a time of day", () => {
  const ask = (text: string, reminder: string, time: string) =>
    ({ action: "workflow.request", summary: "提醒", args: { text, lineId: "research", reminder, time, weekdays: [] } }) as never;
  expect(actionProblem(ask("每隔 1 小时提醒我喝一杯水", "喝水", "16:00"), refs())).toContain("每隔几小时");
  expect(actionProblem(ask("每两个小时提醒我起来走走", "走走", "09:00"), refs())).toContain("每隔几小时");
  expect(actionProblem(ask("每隔 1 小时提醒我喝一杯水", "", ""), refs())).toBe("");
  expect(actionProblem(ask("每天早上九点提醒我发笔记", "发笔记", "09:00"), refs())).toBe("");
});

test("修工作流 names one of the person's grown workflows and says what is wrong", () => {
  const fix = (workflowId: string, text: string) => ({ action: "workflow.fix", summary: "修", args: { workflowId, text } }) as never;
  const known = { ...refs(), workflows: new Set(["flow-media-xhs"]) };
  expect(actionProblem(fix("flow-media-xhs", "整理收藏又失败了"), known)).toBe("");
  expect(actionProblem(fix("flow-nope", "整理收藏又失败了"), known)).toContain("不存在");
  expect(actionProblem(fix("flow-media-xhs", " "), known)).toBe("内容为空");
});

test("find_system_part routes a wish to the part that owns it, with the person's note and its versions", () => {
  const pack = { designSkills: ["crossline-task-planner:steps", "crossline-onboarding"],
    designLabels: { "crossline-task-planner:steps": "步骤拆分", "crossline-onboarding": "访谈" },
    designNotes: [{ id: "crossline-task-planner:steps", text: "不要订正", paused: false, history: [{ at: "2026-11-18T00:00:00Z", text: "" }] }] } as unknown as ConciergePack;
  const hit = JSON.parse(answerFromPack(pack, "find_system_part", { query: "访谈" })) as Array<{ id: string; does: string }>;
  expect(hit.map((part) => part.id)).toEqual(["crossline-onboarding"]);
  expect(hit[0]!.does.length).toBeGreaterThan(10);
  const steps = JSON.parse(answerFromPack(pack, "find_system_part", { query: "订正" })) as Array<{ id: string; note?: string; history?: unknown[] }>;
  expect(steps).toMatchObject([{ id: "crossline-task-planner:steps", note: "不要订正", history: [{ text: "" }] }]);
  // Nothing matches: every part is listed, so the model can still route by reading.
  expect((JSON.parse(answerFromPack(pack, "find_system_part", { query: "zzz-nothing" })) as unknown[]).length).toBe(2);
});

test("「周四前」 is due Thursday, never Wednesday: a due day one day early is sent back (W-192)", () => {
  // 2026-11-03 is a Tuesday.
  const heard = { ...refs(), today: "2026-11-03", heard: "周四前写完作业 3 的前两题" };
  const create = (dueDate: string) => ({ action: "task.create", summary: "作业 3 前两题", args: { title: "写完作业 3 的前两题", context: "", lineId: "", dueDate, milestoneId: "" } });
  expect(actionProblem(create("2026-11-04") as never, heard)).toContain("2026-11-05");
  expect(actionProblem(create("2026-11-05") as never, heard)).toBe("");
  // A task's due day moved: the same.
  expect(actionProblem(op({ date: "2026-11-04" }) as never, heard)).toContain("2026-11-05");
  expect(actionProblem(op({ date: "2026-11-05" }) as never, heard)).toBe("");
  // 「下周四之前」 and "by Thursday" too; with no such words, any day stands.
  expect(actionProblem(create("2026-11-11") as never, { ...heard, heard: "下周四之前交" })).toContain("2026-11-12");
  expect(actionProblem(create("2026-11-04") as never, { ...heard, heard: "finish it by Thursday" })).toContain("2026-11-05");
  expect(actionProblem(create("2026-11-04") as never, { ...heard, heard: "周三交" })).toBe("");
});
