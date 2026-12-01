import { expect, test } from "vitest";
import { CrosslineStore } from "@crossline/db";
import { BRIEF_TIME_SETTING } from "@crossline/core";
import { notifyPass, planNotifications, trayNoticeLine, unconfirmedLastNight, type NotifyInput } from "./notify";

const windows = [{ days: [1, 2, 3, 4, 5], start: "09:00", end: "12:00", energy: "high" as const }, { days: [1, 2, 3, 4, 5], start: "14:00", end: "18:00", energy: "medium" as const }];
const base: NotifyInput = { today: "2026-10-08", clock: "09:05", weekday: 4, level: "normal", windows, sent: new Set(), urgentSentToday: 0,
  pending: 4,
  dueSoon: [{ id: "m1", title: "实测 MoS₂ 参数可驱动 NeuroSim", deadline: "2026-10-09", daysLeft: 1 }], gateRefusals: [] };

test("one morning brief at the first working hour, then one message for what would be missed today", () => {
  const planned = planNotifications(base);
  expect(planned[0]).toMatchObject({ kind: "brief", title: "今天的 Crossline" });
  expect(planned[0]!.body).toContain("4 项待决定");
  // 「到了吗」 is a decision on 待确认 (P10): counted in 「N 项待决定」, never said on its own.
  expect(planned[0]!.body).not.toContain("今天该到");
  const urgent = planned.filter((item) => item.kind === "urgent");
  expect(urgent.map((item) => item.title)).toEqual(["明天到期：实测 MoS₂ 参数可驱动 NeuroSim"]);
  // Two at once go out as one, opening 待确认; it stands for both and counts once against the day's cap.
  const two = planNotifications({ ...base, dueSoon: [...base.dueSoon, { id: "m2", title: "周报", deadline: "2026-10-08", daysLeft: 0 }], sent: new Set(["brief:2026-10-08"]) });
  expect(two).toEqual([expect.objectContaining({ title: "2 件事等着决定", path: "/approvals", covers: ["due:m1:2026-10-08", "due:m2:2026-10-08"] })]);
  // More than three: the first three and how many more.
  const many = planNotifications({ ...base, dueSoon: ["a", "b", "c", "d"].map((id) => ({ id, title: id, deadline: "2026-10-08", daysLeft: 0 })), sent: new Set(["brief:2026-10-08"]) });
  expect(many).toEqual([expect.objectContaining({ title: "4 件事等着决定", body: "今天到期：a；今天到期：b；今天到期：c；还有 1 件" })]);
});

test("nothing before the day starts, nothing twice, a daily cap, and nothing at all when off", () => {
  expect(planNotifications({ ...base, clock: "07:30" })).toEqual([]);
  const sent = new Set(planNotifications(base).flatMap((item) => [item.key, ...item.covers ?? []]));
  expect(planNotifications({ ...base, sent, clock: "10:00" })).toEqual([]);
  expect(planNotifications({ ...base, level: "less" }).map((item) => item.kind)).toEqual(["brief"]);
  expect(planNotifications({ ...base, urgentSentToday: 2, sent: new Set(["brief:2026-10-08"]) })).toEqual([]);
  expect(planNotifications({ ...base, level: "off" })).toEqual([]);
  // The brief is a morning thing: not sent for the first time at 20:12.
  expect(planNotifications({ ...base, clock: "20:12", weekday: 4, windows: [...windows, { days: [4], start: "19:30", end: "23:00", energy: "high" }] })
    .filter((item) => item.kind === "brief")).toEqual([]);
  // Outside working hours, only the brief (if not yet sent) — no single messages at 21:00.
  expect(planNotifications({ ...base, clock: "21:00", sent: new Set(["brief:2026-10-08"]) })).toEqual([]);
});

const gateBlocked = (store: CrosslineStore, id: string) => store.appendEvent({ ownerId: "o", workspaceId: "w", idempotencyKey: `gate-${id}`, type: "milestone_gate.changed",
  entityId: id, payload: { message: "SKILL_UNAUTHENTICATED", change: "blocked" } });

test("a pass delivers and records each message once; something awaited that is due is counted in the brief, not pushed", async () => {
  const store = new CrosslineStore(":memory:");
  store.setSetting("w", "schedule.availability", JSON.stringify(windows));
  store.saveWaitingItem({ id: "wait-1", ownerId: "o", workspaceId: "w", title: "真实测量数据", who: "师兄", expectedAt: "2026-10-08",
    approximate: true, followUpAt: "2026-10-08", state: "open", blocks: [], source: "analysis" });
  gateBlocked(store, "g1");
  const shown: string[] = [];
  const bodies: string[] = [];
  const deliver = async (title: string, body: string) => { shown.push(title); bodies.push(body); return true; };
  const now = new Date("2026-10-08T14:10:00Z"); // 09:10 in Chicago
  expect(await notifyPass(store, "w", now, deliver)).toHaveLength(2);
  expect(await notifyPass(store, "w", now, deliver)).toEqual([]);
  expect(shown).toEqual(["今天的 Crossline", "验收没跑成：一项作业"]);
  expect(bodies[0]).toContain("1 项待决定");
  store.close();
});

test("a batched message records every item it stood for, so none is sent again alone", async () => {
  const store = new CrosslineStore(":memory:");
  store.setSetting("w", "schedule.availability", JSON.stringify(windows));
  for (const id of ["g1", "g2"]) gateBlocked(store, id);
  const shown: string[] = [];
  const deliver = async (title: string) => { shown.push(title); return true; };
  const now = new Date("2026-10-08T14:10:00Z");
  expect((await notifyPass(store, "w", now, deliver))[1]).toMatch(/^urgent:2026-10-08:2:gate:/);
  expect(await notifyPass(store, "w", new Date("2026-10-08T15:10:00Z"), deliver)).toEqual([]);
  expect(shown).toEqual(["今天的 Crossline", "2 件事等着决定"]);
  store.close();
});

// One definition of "needs you": when the web's snapshot is fresh, its asks are what interrupt, and only the ones that
// would cost a deadline within two days. A gate whose run failed is not announced as a verdict on the work.
test("with the web's asks, only those two days from a deadline interrupt, and they share the daily cap", () => {
  const asks = [{ id: "bp:e:m1", title: "「MoS₂」还缺：实测数据", urgency: "now" as const, path: "/" },
    { id: "cap:c:0", title: "「整理意见」没能自动拆解", urgency: "later" as const, path: "/approvals#asks" }];
  const planned = planNotifications({ ...base, asks });
  expect(planned[0]!.body).toContain("待决：「MoS₂」还缺：实测数据");
  expect(planned.filter((item) => item.kind === "urgent").map((item) => item.body))
    .toEqual(["「MoS₂」还缺：实测数据；明天到期：实测 MoS₂ 参数可驱动 NeuroSim"]);
  expect(planNotifications({ ...base, dueSoon: [], gateRefusals: [{ id: "g", title: "仿真", message: "SKILL_UNAUTHENTICATED" }] })
    .filter((item) => item.kind === "urgent").map((item) => item.title)).toEqual(["验收没跑成：仿真"]);
});

test("a pass reads the web's snapshot while it is fresh and its own reading once it is stale", async () => {
  const store = new CrosslineStore(":memory:");
  store.setSetting("w", "schedule.availability", JSON.stringify(windows));
  const now = new Date("2026-10-08T14:10:00Z");
  store.setSetting("w", "attention.snapshot", JSON.stringify({ at: new Date(now.getTime() - 5 * 60_000).toISOString(), pending: 7,
    asks: [{ id: "risk:m", title: "「MoS₂」可能赶不上 10/9", urgency: "now", path: "/" }] }));
  const shown: Array<[string, string]> = [];
  await notifyPass(store, "w", now, async (title, body) => { shown.push([title, body]); return true; });
  expect(shown[0]![1]).toContain("7 项待决定");
  expect(shown.map(([title]) => title)).toContain("「MoS₂」可能赶不上 10/9");
});

test("each message also goes to the phone, and counts as sent if only the phone got it", async () => {
  const store = new CrosslineStore(":memory:");
  store.setSetting("w", "schedule.availability", JSON.stringify(windows));
  const pushed: string[] = [];
  const now = new Date("2026-10-08T14:10:00Z");
  const sent = await notifyPass(store, "w", now, async () => false, "http://127.0.0.1:3210",
    async (_ws, message) => { pushed.push(`${message.title}|${message.path}`); return true; });
  expect(pushed[0]).toBe("今天的 Crossline|/");
  expect(sent).toEqual(["brief:2026-10-08"]);
  expect(store.listEvents("w", { type: "notification.sent" })).toHaveLength(1);
});

test("the system's own messages go to the desktop only while no page is in front of the person, each once", async () => {
  const store = new CrosslineStore(":memory:");
  store.setSetting("w", "notify.level", "off");
  const conversation = store.conversationFor("w", "2026-10-12");
  const now = new Date("2026-10-12T13:52:00.000Z");
  store.appendConversationMessage({ id: "n1", workspaceId: "w", conversationId: conversation.id, role: "nudge", text: "", createdAt: "2026-10-12T13:50:00.000Z",
    payload: { nudge: { kind: "block_start", fingerprint: "start:b:2026-10-12", counted: false, urgent: true, delivery: "pending" },
      card: { clarify: { question: "09:00 做「完成 ECE 555 作业 2」（45 分），关系到 10/14 的截止。", options: [] } } } });
  const shown: string[] = [];
  const deliver = async (_title: string, body: string) => { shown.push(body); return true; };
  store.setSetting("w", "presence.visibleAt", "2026-10-12T13:51:00.000Z");
  expect(await notifyPass(store, "w", now, deliver)).toEqual([]);
  store.setSetting("w", "presence.visibleAt", "2026-10-12T13:30:00.000Z");
  expect(await notifyPass(store, "w", now, deliver)).toEqual(["nudge:start:b:2026-10-12"]);
  expect(await notifyPass(store, "w", now, deliver)).toEqual([]);
  expect(shown).toEqual(["09:00 做「完成 ECE 555 作业 2」（45 分），关系到 10/14 的截止。"]);
  expect(store.getConversationMessage("w", "n1")!.payload.nudge).toMatchObject({ delivery: "pushed" });
  store.close();
});

test("a nudge whose button starts a task reaches the phone with that task, so 「开始计时」 is one tap there too", async () => {
  const store = new CrosslineStore(":memory:");
  store.setSetting("w", "notify.level", "off");
  const conversation = store.conversationFor("w", "2026-10-12");
  store.appendConversationMessage({ id: "n1", workspaceId: "w", conversationId: conversation.id, role: "nudge", text: "", createdAt: "2026-10-12T13:50:00.000Z",
    payload: { nudge: { kind: "block_start", fingerprint: "start:b:2026-10-12", counted: false, urgent: true, delivery: "pending" },
      card: { actions: [{ action: "task.op", summary: "开始", args: { workOrderId: "wo-7", type: "start", stepId: "v1s3" } }],
        clarify: { question: "09:00 做「作业 2」。", options: [] } } } });
  const pushed: Array<{ path: string; start?: string; step?: string }> = [];
  await notifyPass(store, "w", new Date("2026-10-12T13:52:00.000Z"), async () => false, undefined, async (_ws, message) => { pushed.push(message); return true; });
  // With the block's step, so the phone's 「开始计时」 times that step (2026-11-11, W-258).
  expect(pushed).toMatchObject([{ path: "/workbench/wo-7", start: "wo-7", step: "v1s3" }]);
  store.close();
});

test("a block's prompt reaches the phone with 「推迟 10 分钟」's block, and said again after a snooze it keeps the first prompt's tag, so it replaces it (2026-11-11 §3)", async () => {
  const store = new CrosslineStore(":memory:");
  store.setSetting("w", "notify.level", "off");
  const conversation = store.conversationFor("w", "2026-10-12");
  const actions = [{ action: "task.op", summary: "开始", args: { workOrderId: "wo-7", type: "start", stepId: "v1s3", text: "" } },
    { action: "task.op", summary: "推迟", args: { workOrderId: "wo-7", type: "snooze", stepId: "v1s3", minutes: 10, text: "scheduled:wo-7:v1s3" } }];
  store.appendConversationMessage({ id: "n1", workspaceId: "w", conversationId: conversation.id, role: "nudge", text: "", createdAt: "2026-10-12T13:50:00.000Z",
    payload: { nudge: { kind: "block_start", fingerprint: "start:scheduled:wo-7:v1s3:2026-10-12:1", replaces: "start:scheduled:wo-7:v1s3:2026-10-12",
      counted: false, urgent: true, delivery: "pending" }, card: { actions, clarify: { question: "09:00 做「作业 2」。", options: [] } } } });
  const pushed: Array<{ tag: string; start?: string; snooze?: string }> = [];
  await notifyPass(store, "w", new Date("2026-10-12T14:01:00.000Z"), async () => false, undefined, async (_ws, message) => { pushed.push(message); return true; });
  expect(pushed).toMatchObject([{ tag: "start:scheduled:wo-7:v1s3:2026-10-12", start: "wo-7", step: "v1s3", snooze: "scheduled:wo-7:v1s3" }]);
  store.close();
});

test("a block's start after 「少问这类」 goes to the desktop only, not the phone (the owner's decision of 2026-11-11)", async () => {
  const store = new CrosslineStore(":memory:");
  store.setSetting("w", "notify.level", "off");
  const conversation = store.conversationFor("w", "2026-10-12");
  store.appendConversationMessage({ id: "n1", workspaceId: "w", conversationId: conversation.id, role: "nudge", text: "", createdAt: "2026-10-12T13:50:00.000Z",
    payload: { nudge: { kind: "block_start", fingerprint: "start:scheduled:wo-7:v1s3:2026-10-12", counted: false, urgent: true, delivery: "pending", desktopOnly: true },
      card: { actions: [{ action: "task.op", summary: "开始", args: { workOrderId: "wo-7", type: "start", stepId: "v1s3", text: "" } }],
        clarify: { question: "09:00 做「作业 2」。", options: [] } } } });
  const desktop: string[] = [];
  const pushed: unknown[] = [];
  const sent = await notifyPass(store, "w", new Date("2026-10-12T13:51:00.000Z"), async (_title, _body, url) => { desktop.push(url); return true; }, "http://127.0.0.1:3210",
    async (_ws, message) => { pushed.push(message); return true; });
  expect(sent).toEqual(["nudge:start:scheduled:wo-7:v1s3:2026-10-12"]);
  expect(desktop).toEqual(["http://127.0.0.1:3210/"]);
  expect(pushed).toEqual([]);
  store.close();
});

test("a decision settled by itself is listed, not pushed: it waits in the bell and is counted into the next brief's one line (A3–A4)", async () => {
  const store = new CrosslineStore(":memory:");
  store.setSetting("w", "notify.level", "off");
  const conversation = store.conversationFor("w", "2026-10-12");
  store.appendConversationMessage({ id: "a1", workspaceId: "w", conversationId: conversation.id, role: "nudge", text: "", createdAt: "2026-10-12T13:50:00.000Z",
    payload: { nudge: { kind: "auto_answered", fingerprint: "auto_answered:op1", counted: false, urgent: false, delivery: "pending", href: "/workbench/wo-9" },
      card: { actions: [{ action: "undo", summary: "撤销自动处理", args: { opId: "op1" } }],
        clarify: { question: "「注册 ECE 541 候补课程」等了 48 小时没有回应，已按推荐处理：提议过期没人批准，已归档（任务页可恢复）。24 小时内可撤销。", options: [] } } } });
  const desktop: string[] = [];
  const pushed: Array<{ path: string }> = [];
  await notifyPass(store, "w", new Date("2026-10-12T13:52:00.000Z"), async (_title, _body, url) => { desktop.push(url); return true; }, "http://127.0.0.1:3210",
    async (_ws, message) => { pushed.push(message); return true; });
  expect(desktop).toEqual([]);
  expect(pushed).toEqual([]);
  const [said] = store.listRecentNudges("w", "2026-10-12T00:00:00.000Z");
  expect((said!.payload.nudge as { delivery?: string }).delivery).toBe("listed");
  // The next morning's brief says it in one line.
  store.setSetting("w", "notify.level", "normal");
  store.setSetting("w", BRIEF_TIME_SETTING, "07:30");
  const briefs: string[] = [];
  await notifyPass(store, "w", new Date("2026-10-13T13:00:00.000Z"), async (title, body) => { briefs.push(`${title}|${body}`); return true; });
  expect(briefs.some((text) => text.includes("系统做了 1 件事"))).toBe(true);
  store.close();
});

test("a completion check goes to the desktop and the phone even with a page open, opening its confirm page, with no 「开始计时」", async () => {
  const store = new CrosslineStore(":memory:");
  store.setSetting("w", "notify.level", "off");
  store.setSetting("w", "presence.visibleAt", "2026-10-12T15:51:00.000Z");
  const conversation = store.conversationFor("w", "2026-10-12");
  store.appendConversationMessage({ id: "c1", workspaceId: "w", conversationId: conversation.id, role: "nudge", text: "", createdAt: "2026-10-12T15:47:00.000Z",
    payload: { nudge: { kind: "block_confirm", fingerprint: "confirm:scheduled:hw3:v1s1:2026-10-12", counted: true, urgent: true, delivery: "pending" },
      card: { actions: [], clarify: { question: "09:00–09:45 的「完成 ECE 555 作业 3」做得怎么样？", options: [{ label: "确认", actions: [], kind: "href", href: "/confirm/c1" }] } } } });
  const desktop: string[] = [];
  const pushed: Array<{ path: string; start?: string }> = [];
  const sent = await notifyPass(store, "w", new Date("2026-10-12T15:52:00.000Z"), async (_title, _body, url) => { desktop.push(url); return true; }, "http://127.0.0.1:3210",
    async (_ws, message) => { pushed.push(message); return true; });
  expect(sent).toEqual(["nudge:confirm:scheduled:hw3:v1s1:2026-10-12"]);
  expect(desktop).toEqual(["http://127.0.0.1:3210/confirm/c1"]);
  expect(pushed).toEqual([expect.objectContaining({ path: "/confirm/c1" })]);
  expect(pushed[0]).not.toHaveProperty("start");
  store.close();
});

test("the morning brief says how many of last night's blocks wait to be confirmed", async () => {
  const store = new CrosslineStore(":memory:");
  store.setSetting("w", "nudge.blocks:2026-10-07", JSON.stringify({
    "scheduled:a": { id: "scheduled:a", end: "23:30", began: true },
    "scheduled:b": { id: "scheduled:b", end: "23:59", began: true },
    "scheduled:c": { id: "scheduled:c", end: "15:00", began: true },
    "scheduled:d": { id: "scheduled:d", end: "23:40", began: false } }));
  store.appendEvent({ ownerId: "o", workspaceId: "w", idempotencyKey: "block-confirmed:x", type: "work_order.changed", entityId: "x",
    payload: { blockId: "scheduled:b", day: "2026-10-07", outcome: "as_planned", change: "block_confirmed" } });
  expect(unconfirmedLastNight(store, "w", "2026-10-08")).toBe(2);
  // The day was wrapped up (docs/rituals.md): only the blocks after the evening's questions stopped are left.
  store.setSetting("w", "wrap.done:2026-10-07", "2026-10-08T03:00:00.000Z");
  const shown: string[] = [];
  await notifyPass(store, "w", new Date("2026-10-08T14:05:00.000Z"), async (_title, body) => { shown.push(body); return true; });
  expect(shown[0]).toContain("昨晚 1 块待确认");
  store.close();
});

test("the morning brief says only how many of yesterday's drafted work stretches (拟计时) wait to be confirmed, and nothing when none do", async () => {
  expect(planNotifications({ ...base, unconfirmedWork: 2 })[0]!.body).toContain("昨天有 2 段没确认的工作时间");
  expect(planNotifications(base)[0]!.body).not.toContain("没确认的工作时间");
  const store = new CrosslineStore(":memory:");
  store.setSetting("w", "localActivity.consentV2", "granted");
  store.setSetting("w", "activity.drafts", JSON.stringify([
    { id: "draft:a", start: "2026-10-07T15:00:00.000Z", end: "2026-10-07T15:40:00.000Z", minutes: 40, app: "code.exe", category: "coding", basis: "none", createdAt: "x" },
    { id: "draft:b", start: "2026-10-07T18:00:00.000Z", end: "2026-10-07T18:30:00.000Z", minutes: 30, app: "code.exe", category: "coding", basis: "none", createdAt: "x" }]));
  store.setSetting("w", "activity.drafts.decided", JSON.stringify({ "draft:b": { decision: "not_work", at: "x" } }));
  const shown: string[] = [];
  await notifyPass(store, "w", new Date("2026-10-08T14:05:00.000Z"), async (_title, body) => { shown.push(body); return true; });
  expect(shown[0]).toContain("昨天有 1 段没确认的工作时间");
  store.close();
});

test("away from the computer by the screen record, a nudge goes to the phone only, and to the desktop only when no phone takes it", async () => {
  const store = new CrosslineStore(":memory:");
  store.setSetting("w", "notify.level", "off");
  const nudge = (id: string) => store.appendConversationMessage({ id, workspaceId: "w", conversationId: store.conversationFor("w", "2026-10-12").id, role: "nudge", text: "",
    createdAt: "2026-10-12T13:50:00.000Z", payload: { nudge: { kind: "block_start", fingerprint: `start:${id}:2026-10-12`, counted: false, urgent: true, delivery: "pending" },
      card: { actions: [], clarify: { question: "09:00 做「作业 2」。", options: [] } } } });
  const now = new Date("2026-10-12T13:52:00.000Z");
  // Fifteen idle minutes on the screen record, kept under the detail consent.
  for (let minute = 16; minute >= 1; minute -= 1)
    store.recordActivityReading({ workspaceId: "w", at: new Date(now.getTime() - minute * 60_000).toISOString(), intervalSeconds: 60, app: "", title: "", category: "other", idle: true });
  const desktop: string[] = [], phone: string[] = [];
  const toDesktop = async (_title: string, body: string) => { desktop.push(body); return true; };
  nudge("a");
  // Without the consent the record is not read: both, as before.
  await notifyPass(store, "w", now, toDesktop, undefined, async (_ws, message) => { phone.push(message.body); return true; });
  expect([desktop.length, phone.length]).toEqual([1, 1]);
  store.setSetting("w", "localActivity.consentV2", "granted");
  nudge("b");
  await notifyPass(store, "w", now, toDesktop, undefined, async (_ws, message) => { phone.push(message.body); return true; });
  expect([desktop.length, phone.length]).toEqual([1, 2]);
  nudge("c");
  expect(await notifyPass(store, "w", now, toDesktop, undefined, async () => false)).toEqual(["nudge:start:c:2026-10-12"]);
  expect(desktop.length).toBe(2);
  store.close();
});

test("the person's quiet hours hold back single messages, and the brief goes at the time they chose", () => {
  // Quiet from 10:00 to 13:00: nothing urgent at 11:00, though it is inside the working hours.
  expect(planNotifications({ ...base, clock: "11:00", sent: new Set(["brief:2026-10-08"]), quiet: { from: "10:00", to: "13:00" } })).toEqual([]);
  expect(planNotifications({ ...base, clock: "11:00", sent: new Set(["brief:2026-10-08"]) }).length).toBeGreaterThan(0);
  // Brief at 09:40, not at the 09:00 window start.
  expect(planNotifications({ ...base, briefAt: "09:40" }).filter((item) => item.kind === "brief")).toEqual([]);
  expect(planNotifications({ ...base, clock: "09:41", briefAt: "09:40" }).filter((item) => item.kind === "brief")).toHaveLength(1);
});

test("new opportunities ride in the brief; one closing today is never pushed (2026-11-20)", () => {
  const opportunities = { fresh: [{ id: "o1", title: "暑期研究实习", deadline: "2026-12-01" }, { id: "o2", title: "黑客松", deadline: "2026-10-08" }],
    prepToday: [{ id: "need:x", title: "研究实习" }], closingToday: [{ id: "o2", title: "黑客松" }] };
  const planned = planNotifications({ ...base, dueSoon: [], opportunities });
  expect(planned[0]!.body).toContain("新机会与动态 2 条，见周复盘");
  expect(planned[0]!.body).toContain("今天该开始准备：研究实习");
  expect(planned.some((item) => item.key === "opportunity:o2")).toBe(false);
  expect(planned.filter((item) => item.kind === "urgent")).toEqual([]);
  expect(planNotifications({ ...base, dueSoon: [], opportunities, clock: "10:30", quiet: { from: "10:00", to: "11:00" }, sent: new Set(["brief:2026-10-08"]) })).toEqual([]);
});

// The local edition's reminders go through the tray (2026-12-01): the line the worker writes is one the launcher accepts.
test("a tray notice is a line the launcher reads, with the page's path only", async () => {
  const { noticeFrom } = await import("../../launcher/src/supervise");
  expect(noticeFrom(trayNoticeLine("待确认", "有 3 项等你决定", "http://127.0.0.1:3210/approvals?from=push#top")))
    .toEqual({ type: "notify", title: "待确认", text: "有 3 项等你决定", path: "/approvals" });
  // A path the launcher would refuse opens the start page instead of dropping the notice.
  expect(noticeFrom(trayNoticeLine("提醒", "内容", "/计划/今天"))?.path).toBe("/");
  expect(noticeFrom(trayNoticeLine("提醒", "内容", "https://evil.example//x"))?.path).toBe("/");
  const long = noticeFrom(trayNoticeLine("标".repeat(80), "字".repeat(300), "/"))!;
  expect(long.title).toHaveLength(60);
  expect(long.text).toHaveLength(200);
  expect(noticeFrom(trayNoticeLine("", "", "/"))).toMatchObject({ title: "Crossline", text: "Crossline" });
});

test("mail worth knowing is one line of the brief, never a message of its own (2026-12-01)", async () => {
  expect(planNotifications({ ...base, mailToKnow: ["HW4 成绩已公布", "组会改到周四", "讲座换教室"] })[0]!.body).toContain("值得知道的邮件 3 封：组会改到周四、讲座换教室…");
  expect(planNotifications(base)[0]!.body).not.toContain("值得知道的邮件");
  const store = new CrosslineStore(":memory:");
  store.setSetting("w", "mail.log", JSON.stringify([
    { uid: 1, accountId: "a", kind: "info", notice: "know", title: "HW4 成绩已公布", why: "", at: "2026-10-08T02:00:00.000Z" },
    { uid: 2, accountId: "a", kind: "info", notice: "log", title: "新的登录", why: "", at: "2026-10-08T02:00:00.000Z" },
    { uid: 3, accountId: "a", kind: "info", notice: "know", title: "上周的成绩", why: "", at: "2026-10-01T02:00:00.000Z" }]));
  const shown: string[] = [];
  await notifyPass(store, "w", new Date("2026-10-08T14:05:00.000Z"), async (_title, body) => { shown.push(body); return true; });
  expect(shown[0]).toContain("值得知道的邮件 1 封：HW4 成绩已公布");
  expect(shown.join("\n")).not.toContain("新的登录");
  store.close();
});
