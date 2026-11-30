import { afterEach, expect, test, vi } from "vitest";
import { CrosslineStore } from "@crossline/db";
import { normalizeStepPlan, type StepPlan } from "@crossline/core";
vi.mock("server-only", () => ({}));
import { loadCurrentPlan, planRanking, plannerIdOfBlock, saveAvailability, saveSchedulePreferences, scheduledBlockId } from "./crossline";
import { TEST_CTX } from "./test-support";

afterEach(() => { globalThis.crosslineStore?.close(); globalThis.crosslineStore = undefined; vi.unstubAllEnvs(); });

const ALWAYS = [{ days: [0, 1, 2, 3, 4, 5, 6], start: "08:00", end: "20:00", energy: "high" as const }];
const step = (id: string, role: string, minutes: number, dependsOn: string[] = [], schedulable = true) => ({ id, role, title: `步骤${id}`,
  deliverable: "d", doneCriterion: "c", share: 0.25, estimate: { p25Minutes: minutes, p50Minutes: minutes, p85Minutes: minutes },
  dependsOn, notBefore: "", dueBy: "", schedulable, executor: "human" as const, tickOutcome: "" });

test("block ids carry the step and still name the task in segment 1", () => {
  expect(scheduledBlockId("wo-1", 1)).toBe("scheduled:wo-1");
  expect(scheduledBlockId("wo-1", 2)).toBe("scheduled:wo-1:2");
  expect(scheduledBlockId("wo-1#v1s2", 1)).toBe("scheduled:wo-1:v1s2");
  expect(scheduledBlockId("wo-1#v1s2", 3)).toBe("scheduled:wo-1:v1s2:3");
  for (const id of ["wo-1", "wo-1#v1s2"]) expect(plannerIdOfBlock(scheduledBlockId(id, 2))).toBe(id);
});

test("a task with a step plan is placed step by step, in dependency order, skipping done and waiting steps", async () => {
  vi.stubEnv("CROSSLINE_FIXED_NOW", "2026-09-18T13:00:00.000Z");
  const store = globalThis.crosslineStore = new CrosslineStore(":memory:");
  saveSchedulePreferences(TEST_CTX, { timeZone: "America/Chicago", mode: "buffered", windows: ALWAYS, importance: {} });
  await loadCurrentPlan(TEST_CTX);
  const order = store.listWorkOrders(TEST_CTX.workspaceId).find((item) => item.identityId === "research")!;
  store.saveWorkOrder({ ...order, state: "ready_for_human" });
  const saved = store.saveStepPlan(TEST_CTX.workspaceId, order.id, { archetypeId: "problem_set", quantity: { basis: "题目数", amount: 3, unit: "题" },
    rationale: "", steps: [step("a", "read", 30), step("w", "wait", 0, ["a"], false), step("b", "solve", 60, ["a"]), step("c", "check", 30, ["b"])] }, "o", "t");
  store.updateStepProgress(TEST_CTX.workspaceId, order.id, saved.steps[0]!.id, { status: "done" }, "o", "test");
  const blocks = (await loadCurrentPlan(TEST_CTX)).blocks.filter((block) => block.id.startsWith(`scheduled:${order.id}`));
  const stepOf = (id: string) => plannerIdOfBlock(id).split("#")[1];
  expect(new Set(blocks.map((block) => stepOf(block.id)))).toEqual(new Set(["v1s3", "v1s4"]));
  const first = (stepId: string) => blocks.filter((block) => stepOf(block.id) === stepId).map((block) => `${block.day} ${block.start}`).sort()[0]!;
  expect(first("v1s3") < first("v1s4")).toBe(true);
  expect(blocks.every((block) => block.title.includes(" · 步骤"))).toBe(true);
});

test("a planned task with nothing of the person's left to place takes no time: not placed whole at the task's own estimate", async () => {
  vi.stubEnv("CROSSLINE_FIXED_NOW", "2026-09-18T13:00:00.000Z");
  const store = globalThis.crosslineStore = new CrosslineStore(":memory:");
  saveSchedulePreferences(TEST_CTX, { timeZone: "America/Chicago", mode: "buffered", windows: ALWAYS, importance: {} });
  await loadCurrentPlan(TEST_CTX);
  const order = store.listWorkOrders(TEST_CTX.workspaceId).find((item) => item.identityId === "research")!;
  store.saveWorkOrder({ ...order, state: "active" });
  const saved = store.saveStepPlan(TEST_CTX.workspaceId, order.id, { archetypeId: "problem_set", quantity: { basis: "题目数", amount: 2, unit: "题" },
    rationale: "", steps: [step("a", "solve", 30), { ...step("p", "prepare", 20, ["a"], false), executor: "agent" as const }, step("w", "wait", 0, ["a"], false)] }, "o", "t");
  const placed = async () => (await loadCurrentPlan(TEST_CTX)).blocks.filter((block) => block.id.startsWith(`scheduled:${order.id}`));
  expect((await placed()).length).toBeGreaterThan(0);
  // The person's step done; only the assistant's step and a wait are left: nothing for the person's calendar.
  store.updateStepProgress(TEST_CTX.workspaceId, order.id, saved.steps[0]!.id, { status: "done" }, "o", "test");
  expect(await placed()).toEqual([]);
  // Every step done (the wait answered last): still nothing — the task waits to be handed in, not to be done again.
  for (const item of saved.steps.slice(1)) store.updateStepProgress(TEST_CTX.workspaceId, order.id, item.id, { status: "done" }, "o", "test");
  expect(await placed()).toEqual([]);
});

test("work after an unfinished wait takes no calendar time until the wait is done", async () => {
  vi.stubEnv("CROSSLINE_FIXED_NOW", "2026-09-18T13:00:00.000Z");
  const store = globalThis.crosslineStore = new CrosslineStore(":memory:");
  saveSchedulePreferences(TEST_CTX, { timeZone: "America/Chicago", mode: "buffered", windows: ALWAYS, importance: {} });
  await loadCurrentPlan(TEST_CTX);
  const order = store.listWorkOrders(TEST_CTX.workspaceId).find((item) => item.identityId === "research")!;
  store.saveWorkOrder({ ...order, state: "ready_for_human" });
  // Ask for the data, wait for it, then check it: checking before the data arrives is an afternoon spent on nothing.
  const saved = store.saveStepPlan(TEST_CTX.workspaceId, order.id, { archetypeId: "problem_set", quantity: { basis: "题目数", amount: 3, unit: "题" },
    rationale: "", steps: [step("a", "contact", 15), step("w", "wait", 0, ["a"], false), step("b", "test", 90, ["w"]), step("c", "deliver", 20, ["b"])] }, "o", "t");
  const stepOf = (id: string) => plannerIdOfBlock(id).split("#")[1];
  const placed = async () => new Set((await loadCurrentPlan(TEST_CTX)).blocks.filter((block) => block.id.startsWith(`scheduled:${order.id}`)).map((block) => stepOf(block.id)));
  expect(await placed()).toEqual(new Set(["v1s1"]));
  store.updateStepProgress(TEST_CTX.workspaceId, order.id, saved.steps[0]!.id, { status: "done" }, "o", "test");
  store.updateStepProgress(TEST_CTX.workspaceId, order.id, saved.steps[1]!.id, { status: "done" }, "o", "test");
  expect(await placed()).toEqual(new Set(["v1s3", "v1s4"]));
});

test("the person's own material does not hold their own steps off the calendar; reference material still does (2026-11-30)", async () => {
  vi.stubEnv("CROSSLINE_FIXED_NOW", "2026-09-18T13:00:00.000Z");
  const store = globalThis.crosslineStore = new CrosslineStore(":memory:");
  saveSchedulePreferences(TEST_CTX, { timeZone: "America/Chicago", mode: "buffered", windows: ALWAYS, importance: {} });
  await loadCurrentPlan(TEST_CTX);
  const order = store.listWorkOrders(TEST_CTX.workspaceId).find((item) => item.identityId === "research")!;
  store.saveWorkOrder({ ...order, state: "approved" });
  // The owner's paper: every writing step used 「论文当前稿件」, which had not been uploaded, so the task due in two weeks got no block.
  const raw = { archetypeId: "paper", quantity: { basis: "", amount: 0, unit: "" }, rationale: "", units: [], questions: [],
    needs: [{ id: "n1", what: "论文当前稿件", why: "补写正文", basis: "本人在写", kind: "personal" as const },
      { id: "n2", what: "期刊作者指南", why: "格式", basis: "目标期刊", kind: "reference" as const }],
    steps: [{ ...step("a", "draft", 60), uses: ["n1"], covers: [], why: "" }, { ...step("b", "draft", 30), uses: ["n2"], covers: [], why: "" }] };
  store.saveStepPlan(TEST_CTX.workspaceId, order.id, normalizeStepPlan(raw as unknown as StepPlan).plan, "o", "t");
  const plan = store.getStepPlan(TEST_CTX.workspaceId, order.id)!;
  const id = (title: string) => plan.steps.find((item) => item.title === title)!.id;
  const placed = new Set((await loadCurrentPlan(TEST_CTX)).blocks.filter((block) => block.id.startsWith(`scheduled:${order.id}`))
    .map((block) => plannerIdOfBlock(block.id).split("#")[1]));
  expect(placed).toEqual(new Set([id("步骤a")]));
});

test("a task whose open steps all wait is listed as waiting, not as 「可用时段内没有空位」 (W-152)", async () => {
  vi.stubEnv("CROSSLINE_FIXED_NOW", "2026-09-18T13:00:00.000Z");
  const store = globalThis.crosslineStore = new CrosslineStore(":memory:");
  saveSchedulePreferences(TEST_CTX, { timeZone: "America/Chicago", mode: "buffered", windows: ALWAYS, importance: {} });
  await loadCurrentPlan(TEST_CTX);
  const order = store.listWorkOrders(TEST_CTX.workspaceId).find((item) => item.identityId === "research")!;
  store.saveWorkOrder({ ...order, state: "ready_for_human" });
  const saved = store.saveStepPlan(TEST_CTX.workspaceId, order.id, { archetypeId: "problem_set", quantity: { basis: "题目数", amount: 3, unit: "题" },
    rationale: "", steps: [step("a", "contact", 15), { ...step("w", "wait", 0, ["a"], false), title: "等待作业题面发布" }, step("b", "solve", 90, ["w"])] }, "o", "t");
  store.updateStepProgress(TEST_CTX.workspaceId, order.id, saved.steps[0]!.id, { status: "done" }, "o", "test");
  const plan = await loadCurrentPlan(TEST_CTX);
  const ranked = planRanking(TEST_CTX, plan).find((task) => task.id === order.id)!;
  expect(ranked.firstDay).toBeNull();
  expect(ranked.blocker).toBe("在等：等待作业题面发布");
});

test("work past its own deadline says so, not that the hours before it ran out (W-174)", async () => {
  vi.stubEnv("CROSSLINE_FIXED_NOW", "2026-09-18T13:00:00.000Z");
  const store = globalThis.crosslineStore = new CrosslineStore(":memory:");
  saveSchedulePreferences(TEST_CTX, { timeZone: "America/Chicago", mode: "buffered", windows: ALWAYS, importance: {} });
  await loadCurrentPlan(TEST_CTX);
  const order = store.listWorkOrders(TEST_CTX.workspaceId).find((item) => item.identityId === "research")!;
  store.saveWorkOrder({ ...order, state: "ready_for_human", payload: { ...(order.payload as object), dueDate: "2026-09-15" } });
  store.saveStepPlan(TEST_CTX.workspaceId, order.id, { archetypeId: "problem_set", quantity: { basis: "题目数", amount: 1, unit: "题" },
    rationale: "", steps: [step("a", "solve", 60)] }, "o", "t");
  const ranked = planRanking(TEST_CTX, await loadCurrentPlan(TEST_CTX)).find((task) => task.id === order.id)!;
  expect(ranked.firstDay).toBeNull();
  expect(ranked.blocker).toBe("已过截止日；改截止日或标为不做后才会重新排入");
  // An event to attend whose day has passed is over, not waiting for a new date (2026-11-17 live walk): the titler read it as one.
  store.saveWorkOrder({ ...store.getWorkOrder(TEST_CTX.workspaceId, order.id)!, intent: "于 9 月 15 日 11:00 参加系列讲座",
    payload: { ...(order.payload as object), dueDate: "2026-09-15", title: "参加系列讲座", attends: true } });
  const event = planRanking(TEST_CTX, await loadCurrentPlan(TEST_CTX)).find((task) => task.id === order.id)!;
  expect(event.blocker).toBe("活动已过 · 去了就点完成，没去就归档");
});

test("a step whose own day has come is still placed before the task's deadline", async () => {
  // Thursday 9/17, 21:00 in Chicago: today's hours are over.
  vi.stubEnv("CROSSLINE_FIXED_NOW", "2026-09-18T02:00:00.000Z");
  const store = globalThis.crosslineStore = new CrosslineStore(":memory:");
  saveSchedulePreferences(TEST_CTX, { timeZone: "America/Chicago", mode: "buffered", windows: ALWAYS, importance: {} });
  await loadCurrentPlan(TEST_CTX);
  const order = store.listWorkOrders(TEST_CTX.workspaceId).find((item) => item.identityId === "research")!;
  store.saveWorkOrder({ ...order, state: "ready_for_human", payload: { ...(order.payload as object), dueDate: "2026-09-18" } });
  // Planned days earlier: the first step was paced for 9/15 (gone), the second for tonight (no hours left); the homework is due tomorrow.
  store.saveStepPlan(TEST_CTX.workspaceId, order.id, { archetypeId: "problem_set", quantity: { basis: "题目数", amount: 2, unit: "题" },
    rationale: "", steps: [{ ...step("a", "read", 30), dueBy: "2026-09-15" }, { ...step("b", "solve", 60, ["a"]), dueBy: "2026-09-17" }] }, "o", "t");
  const blocks = (await loadCurrentPlan(TEST_CTX)).blocks.filter((block) => block.id.startsWith(`scheduled:${order.id}`));
  expect(new Set(blocks.map((block) => plannerIdOfBlock(block.id).split("#")[1]))).toEqual(new Set(["v1s1", "v1s2"]));
  expect(blocks.every((block) => block.day === "2026-09-18")).toBe(true);
});

test("handing in takes a low-energy hour and reading through a medium one, even in a high-energy task", async () => {
  vi.stubEnv("CROSSLINE_FIXED_NOW", "2026-09-18T12:00:00.000Z");
  const store = globalThis.crosslineStore = new CrosslineStore(":memory:");
  // One high hour in the morning, a low evening: the task's own 「high」 used to leave the hand-in nowhere to go.
  const windows = [{ days: [5], start: "08:00", end: "09:00", energy: "high" as const }, { days: [5], start: "18:00", end: "20:00", energy: "low" as const }];
  saveSchedulePreferences(TEST_CTX, { timeZone: "America/Chicago", mode: "asap", importance: {}, windows });
  saveAvailability(TEST_CTX, windows);
  await loadCurrentPlan(TEST_CTX);
  const order = store.listWorkOrders(TEST_CTX.workspaceId).find((item) => item.identityId === "research")!;
  store.saveWorkOrder({ ...order, state: "ready_for_human", payload: { ...(order.payload as object), dueDate: "2026-09-18", humanCore: [{ energy: "high" }] } });
  store.saveStepPlan(TEST_CTX.workspaceId, order.id, { archetypeId: "problem_set", quantity: { basis: "题目数", amount: 1, unit: "题" },
    rationale: "", steps: [step("a", "read", 25), step("b", "solve", 30, ["a"]), step("c", "submit", 15, ["b"])] }, "o", "t");
  const blocks = (await loadCurrentPlan(TEST_CTX)).blocks.filter((block) => block.id.startsWith(`scheduled:${order.id}`));
  const at = (stepId: string) => blocks.find((block) => plannerIdOfBlock(block.id).endsWith(`#${stepId}`));
  expect(at("v1s1")?.start).toBe("08:00");
  // The 30-minute solve does not fit whole after the reading in the high hour; it used to take the last 25 minutes there and leave a
  // 5-minute stub for the evening. No stub is left any more (MIN_SPLIT_MINUTES, 2026-11-20): the solve goes to one window, whole.
  const solve = blocks.filter((block) => plannerIdOfBlock(block.id).endsWith("#v1s2"));
  expect(solve.every((block) => block.start >= "18:00") || solve.every((block) => block.end <= "09:00")).toBe(true);
  expect(at("v1s3")!.start >= "18:00").toBe(true);
});
