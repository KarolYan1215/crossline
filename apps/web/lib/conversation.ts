import "server-only";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { formatInTimeZone } from "date-fns-tz";
import { closeMailReply, dueDateReader, listAgentTasks, readGrownSkills, resultsAwaitingReview, type StoredConversationMessage } from "@crossline/db";
import {
  ACTIONS, AUTOMATIONS_SETTING, CONCIERGE_MAX_ACTIONS, CONCIERGE_MAX_IMAGES, LINE_PROFILES_SETTING, MAIL_ACCOUNTS_SETTING, actionProblem, isImmediate, redactSecrets, readAutomations, readMailAccounts, triggerLabel, availableSlots, conciergeRefs, needsReview, taskTitleOf, type StoredLineProfile,
  type AccessContext, type AvailabilityWindow, type ClarifyOption, type ConciergePack, type ConciergeTurn, type DiffLine, type ProposedAction
} from "@crossline/core";
import { DOMAIN_PACKS } from "@crossline/identity-packs";
import { effectiveSchedulePreferences, effectiveWeight, getStore, loadCurrentPlan, loadGoalForecast, planRanking, planToday, readAvailability, travelStateOf } from "./crossline";
import { readReminders } from "./life";
import { openAsks } from "./asks";
import { executeAction } from "./actions";
import { CodexSupervisorRequestError, requestCodexSupervisor } from "./codex-runtime";
import { identityLines, lineLabels } from "./lines";
import { recentOps } from "./undo";
import { ANSWERED_SETTING, ensureOpener, muteNudgeKind } from "./nudges";
import { readOpener, type OpenerView } from "./opener";
import { returnPageLines } from "./return";
import { tOf } from "./locale";
import { captureProgress } from "./capture-progress";
import { currentSettings, describeSettingChange, type SettingView } from "./setting-change";
import { keepNote } from "./person-notes";
import { describeDesignChange, designEntryKeys, designSnapshotLine, designView, noteHistory, noteSkills } from "./personal-design";
import { describeInstructionsChange, instructionsSnapshotLine, instructionsView } from "./instructions";

/** Where the person typed from: the page and the object open there (a task, a milestone, a plan day). */
/** `stepId`: on a task, the step its block is for (Today's day panel), so 「这一步」 names that step rather than the first open one. */
export type PageContext = { kind: string; entityId: string; stepId?: string };
export type Mention = { kind: "material" | "task" | "milestone" | "goal"; id: string; title: string };

/** One action on a card and what became of it. */
/** `setting`: a `setting.change`'s 当前 → 改成, what follows and (a consent) its full explanation, read when the card was made. */
/** `diff`: an `instructions.set`'s line-by-line before/after, read when the card was made. */
export type CardItem = { state: "pending" | "done" | "failed" | "dismissed"; message?: string; opId?: string; href?: string; captureId?: string; setting?: SettingView;
  diff?: DiffLine[] };
/** An assistant message's card: what the turn proposed, the question back, and the state of each. */
/**
 * An option of a card's question. A turn's options carry candidate actions; a nudge's buttons may instead open a page (`href`),
 * acknowledge (`ack`), ask about this kind less (`mute`) or invite typing (`say`). Choosing any of them is the answer — except `copy`, which
 * puts the text at `href` on the clipboard and leaves the card open. `close` (on an `ack`) closes the card's mail reply draft
 * (`Card.mailReplyId`) as answered or as needing no answer.
 */
export type CardOption = ClarifyOption & { kind?: "action" | "ack" | "mute" | "href" | "say" | "copy"; href?: string; close?: "replied" | "dismissed"; more?: true };
export type Card = {
  actions: ProposedAction[]; items: CardItem[];
  clarify: { question: string; options: CardOption[]; chosen?: number };
  /** Set on a nudge's card: which rule raised it (for 「少问这类」). */
  nudgeKind?: string;
  /** Set on a message about a mail reply draft: the draft its 「已回复」 and 「不用回」 close. */
  mailReplyId?: string;
  /**
   * Set on a mail that asked the person to act (`mail_check`, 2026-12-01): its 「这类不用告诉我」 is kept as the person's standing word about
   * this sender (a `mail` preference every later sorting reads), not as a week's mute of every such mail.
   */
  mailMute?: { sender: string; name: string; subject: string };
  confidence: ConciergeTurn["confidence"]; error?: string;
  /** The words this card is a reading of (for remembering a correction of it). */
  heard?: string;
  /** The stronger model is looking at it again (先快后准); nothing on it can run meanwhile. */
  reviewing?: boolean;
  /** It was looked at again; `revised` when that changed what it proposes. */
  reviewed?: boolean; revised?: boolean;
  /** This turn corrected the previous card. */
  corrects?: boolean;
};
/** A lookup the turn made (apps/worker/src/concierge.ts `ConciergeStep`): shown under the reply as a collapsible row. */
export type ToolStep = { tool: string; args: string; result: string; at: string; review?: true };
export type MessageView = { id: string; role: StoredConversationMessage["role"]; text: string; createdAt: string; card?: Card; page?: PageContext;
  /** The turn's lookups, in order; `working` while the turn is still running (the thread view polls until it is not). */
  steps?: ToolStep[]; working?: true;
  /** The day's opener as data (`lib/opener.ts`); absent on older openers, which are shown as their text. */
  opener?: OpenerView };
/** What a card's fields can be changed to, by name: the open tasks (with their steps), the lines and the milestones. */
export type CardChoices = { tasks: Array<{ id: string; title: string; steps: Array<{ id: string; title: string }> }>; lines: Array<{ id: string; label: string }>;
  milestones: Array<{ id: string; title: string }> };

const OPEN = ["approved", "preparing", "ready_for_human", "active", "evidence_review", "blocked"];
const isSeeded = (payload: unknown) => Boolean((payload as { seeded?: boolean } | undefined)?.seeded);

/** The person's state right now, for the turn's lookups (docs/one-input.md §3.2). Built in-process; nothing here calls a model. */
export async function contextPack(ctx: AccessContext, page: PageContext, now = new Date()): Promise<ConciergePack> {
  const store = getStore();
  const timeZone = effectiveSchedulePreferences(ctx).preferences.timeZone;
  const today = planToday(ctx, now);
  const labels = lineLabels(ctx);
  const label = (id: string) => labels[id] ?? id;
  const projects = new Map(store.listProjects(ctx.workspaceId, { includeArchived: true }).map((project) => [project.id, project.name]));
  const orders = store.listWorkOrders(ctx.workspaceId).filter((order) => !isSeeded(order.payload));
  const plan = await loadCurrentPlan(ctx);
  const weekEnd = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
  const upcoming = plan.blocks.filter((block) => block.day && block.day >= today && block.day < weekEnd)
    .sort((a, b) => `${a.day} ${a.start}`.localeCompare(`${b.day} ${b.start}`));
  // What there is to plan with, the scheduler's own arithmetic: available hours minus fixed arrangements, and what work already holds.
  const minutesOf = (time: string) => { const [h, m] = time.split(":").map(Number); return (h ?? 0) * 60 + (m ?? 0); };
  const days = Array.from({ length: 7 }, (_, index) => new Date(Date.parse(`${today}T12:00:00Z`) + index * 86_400_000).toISOString().slice(0, 10));
  const isWork = (id: string) => id.startsWith("scheduled:") || id.startsWith("proposed:") || id.startsWith("optional:");
  const free = availableSlots(readAvailability(ctx), days, upcoming.filter((block) => !isWork(block.id)).map((block) => ({ day: block.day!, start: block.start, end: block.end })));
  // Today counts from now: at 22:15 the day's 09–18 is gone (the first real answer said 「今天还有 5 小时 45 分」).
  const nowMinute = minutesOf(formatInTimeZone(now, timeZone, "HH:mm"));
  const span = (day: string, start: string, end: string) => Math.max(0, minutesOf(end) - Math.max(minutesOf(start), day === today ? nowMinute : 0));
  const capacity = days.map((day) => ({ day,
    availableMinutes: free.filter((slot) => slot.day === day).reduce((sum, slot) => sum + span(day, slot.start, slot.end), 0),
    scheduledMinutes: upcoming.filter((block) => block.day === day && block.id.startsWith("scheduled:")).reduce((sum, block) => sum + span(day, block.start, block.end), 0) }));
  const nextBlock = new Map<string, string>();
  for (const block of upcoming.filter((item) => item.id.startsWith("scheduled:"))) {
    const id = block.id.split(":")[1]!;
    if (!nextBlock.has(id)) nextBlock.set(id, `${block.day} ${block.start}–${block.end}`);
  }
  // Why a task has no time on the calendar, in the plan page's own words: what the person asks when something looks wrong.
  const unplaced = new Map((() => { try { return planRanking(ctx, plan); } catch { return []; } })().flatMap((item) => item.blocker ? [[item.id, item.blocker] as const] : []));
  const dueOf = dueDateReader(store, ctx.workspaceId);
  const milestones = store.listMilestones(ctx.workspaceId).filter((item) => item.status !== "archived");
  const docs = store.listSourceDocuments(ctx.workspaceId);
  const latestEnergy = store.listEnergyObservations(ctx.workspaceId).at(-1);
  const forecast = (() => { try { return loadGoalForecast(ctx).goals; } catch { return []; } })();
  const titles = new Map(milestones.map((item) => [item.id, item.title]));
  const pageOrder = page.kind === "task" ? orders.find((order) => order.id === page.entityId) : undefined;
  const pageTitle = pageOrder ? taskTitleOf(pageOrder) : page.kind === "milestone" ? titles.get(page.entityId) ?? "" : page.kind === "line" ? labels[page.entityId] ?? ""
    : page.kind === "ask" ? openAsks(ctx, now).find((ask) => ask.id === page.entityId)?.title ?? page.entityId : page.entityId;
  const profiles = (() => { try { return JSON.parse(store.getSetting(ctx.workspaceId, LINE_PROFILES_SETTING) ?? "{}") as Record<string, StoredLineProfile>; } catch { return {}; } })();
  return {
    now: now.toISOString(), today, timeZone, page: { ...page, title: pageTitle },
    lines: identityLines(ctx).map((line) => ({ id: line.id, label: line.label, goals: line.goals ?? [], hard: Boolean(line.hard), description: profiles[line.id]?.description ?? "",
      ...(line.domain ? { domain: DOMAIN_PACKS[line.domain].label } : {}) })),
    tasks: orders.filter((order) => OPEN.includes(order.state)).map((order) => {
      const payload = (order.payload ?? {}) as { notBefore?: string };
      // Due as the task page shows it (W-277: only `payload.dueDate` was read, so 「本周截止」 found none of the milestone-dated tasks).
      return { id: order.id, title: taskTitleOf(order), line: label(order.identityId), project: projects.get(order.projectId) ?? "", state: order.state,
        dueDate: dueOf(order) ?? "", notBefore: payload.notBefore ?? "", usualMinutes: order.estimate.p50Minutes, nextBlock: nextBlock.get(order.id) ?? "",
        ...(unplaced.has(order.id) ? { unplaced: unplaced.get(order.id)! } : {}),
        steps: (store.getStepPlan(ctx.workspaceId, order.id)?.steps ?? []).map((step) => ({ id: step.id, title: step.title, status: step.status,
          minutes: step.estimate.p50Minutes, executor: step.executor, ...(step.provides && step.status === "planned" ? { asksPersonForMaterial: true } : {}) })) };
    }),
    proposals: orders.filter((order) => order.state === "awaiting_plan_approval").map((order) => ({ id: order.id, title: taskTitleOf(order), line: label(order.identityId) })),
    milestones: milestones.map((item) => ({ id: item.id, title: item.title, line: label(item.identityId), status: item.status,
      deadline: dueOf({ milestoneId: item.id, payload: {} }) ?? "", weight: item.status === "approved" ? effectiveWeight(ctx, item.id) : 0 })),
    asks: openAsks(ctx, now).map((ask) => ({ id: ask.id, kind: ask.kind, title: ask.title, why: ask.why.slice(0, 400), urgency: ask.urgency,
      options: ask.options.filter((option) => !option.href).map((option) => ({ id: option.id, label: option.label,
        fields: (option.fields ?? []).map((field) => ({ id: field.id, label: field.label, required: field.required })) })) })),
    plan: upcoming.map((block) => ({ day: block.day!, start: block.start, end: block.end, title: block.title,
      kind: block.id.split(":")[0] === "graph_calendar" ? "calendar" : block.id.split(":")[0]!, ...(isWork(block.id) ? { id: block.id } : {}) })),
    capacity,
    weeklyPattern: weeklyPattern(readAvailability(ctx)),
    automations: readAutomations(store.getSetting(ctx.workspaceId, AUTOMATIONS_SETTING)).map((item) => ({ id: item.id, name: item.name, trigger: triggerLabel(item.trigger),
      status: item.status, lineId: item.lineId })),
    mailboxes: readMailAccounts(store.getSetting(ctx.workspaceId, MAIL_ACCOUNTS_SETTING)).length,
    workflows: workflowsOf(ctx.workspaceId),
    mailAccounts: readMailAccounts(store.getSetting(ctx.workspaceId, MAIL_ACCOUNTS_SETTING)).map((item) => ({ id: item.id, address: item.address, triage: item.triage,
      bookkeeping: item.bookkeeping !== false })),
    settings: await currentSettings(ctx),
    design: `${designSnapshotLine(ctx)}\n${instructionsSnapshotLine(ctx)}`, designSkills: noteSkills().map((skill) => skill.id),
    designEntries: designEntryKeys(ctx),
    // What each part of the system is called and the person's note on it with earlier versions (`find_system_part`, routing a wish).
    designLabels: Object.fromEntries(noteSkills().map((skill) => [skill.id, skill.label])),
    designNotes: designView(ctx).notes.map((note) => ({ id: note.id, text: note.text, paused: note.paused, history: noteHistory(ctx, note.id).slice(0, 5) })),
    learned: store.listPreferences(ctx.workspaceId, { includeInvalidated: true }).slice(0, 60)
      .map((item) => ({ id: item.id, text: item.text.slice(0, 160), lapsed: Boolean(item.invalidatedAt) })),
    instructions: (() => { const view = instructionsView(ctx);
      return { ...view.current, versions: view.versions.slice(0, 20).map((item) => ({ version: item.version, at: item.at, text: item.text, ...(item.revertOf !== undefined ? { revertOf: item.revertOf } : {}) })) }; })(),
    // The model's snapshot, not the interface.
    /* i18n-ignore-start */
    life: (() => {
      const travel = travelStateOf(ctx);
      return { home: Boolean(travel.settings.home), work: Boolean(travel.settings.work), defaultMinutes: travel.settings.defaultMinutes,
        places: Object.entries(travel.places).slice(0, 20).map(([place, minutes]) => `${place} ${minutes === "online" ? "线上" : `${minutes} 分钟`}`),
        reminders: readReminders(ctx).filter((item) => !item.firedAt).slice(-10).map((item) => `${item.date} ${item.time || "出发前"} ${item.text}`) };
    })(),
    /* i18n-ignore-end */
    ops: recentOps(ctx, now).map((op) => ({ id: op.id, label: op.label, at: op.at })),
    /* i18n-ignore-start: the pack is model context */
    agentResults: resultsAwaitingReview(store, ctx.workspaceId)
      .map((task) => ({ taskId: task.taskId, title: task.title, summary: `产出：${task.artifacts.map((artifact) => artifact.path.split(/[\\/]/).at(-1)).slice(0, 6).join("、") || "无"}${task.needsHuman ? `；${task.needsHuman} 项需本人完成` : ""}` })), /* i18n-ignore-end */
    materials: docs.map((doc) => ({ id: doc.id, fileName: doc.fileName, project: doc.projectId ? projects.get(doc.projectId) ?? "" : "" })),
    projects: store.listProjects(ctx.workspaceId).map((project) => ({ id: project.id, name: project.name, line: label(project.identityId) })),
    facts: store.listProfileFacts(ctx.workspaceId).filter((fact) => fact.status === "confirmed")
      .map((fact) => `[${label(fact.identityId)}${fact.projectId ? `/${projects.get(fact.projectId) ?? fact.projectId}` : ""}] ${fact.slot}：${fact.value.slice(0, 200)}`),
    preferences: store.preferenceLines(ctx.workspaceId, ["all"], 15),
    energy: latestEnergy ? { level: latestEnergy.level, at: latestEnergy.observedAt } : null,
    forecast: forecast.map((goal) => ({ milestoneId: goal.milestoneId, title: goal.title, deadline: goal.confirmedDeadline ?? "",
      usualFinish: goal.p50Day ?? "", cautiousFinish: goal.p85Day ?? "", atRisk: goal.slackDays !== null && goal.slackDays < 2 }))
  };
}

/**
 * What every turn carries in its prompt; the rest is looked up. With `lists`, the things most sentences are about — open tasks, what
 * waits, the recent operations — are named by id here, so a turn usually needs no lookup before it can propose (each lookup is another
 * model round, a few seconds each).
 */
// i18n-ignore-start: the snapshot and page lines are the concierge model's context, not interface
const WEEKDAY_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** The next 14 days as 「周二 11-03（今天）」…, so a weekday the person names is never counted by the model (W-192: 「周四前」 read as Wednesday). */
export function weekdayTable(now: Date, timeZone: string): string {
  const today = formatInTimeZone(now, timeZone, "yyyy-MM-dd");
  return Array.from({ length: 14 }, (_, index) => {
    const day = new Date(Date.parse(`${today}T12:00:00Z`) + index * 86_400_000);
    // Weeks start on Monday, as 「下周一」 does in Chinese: Tuesday's 「下周一」 is six days away, not seven.
    const week = Math.floor((index + (new Date(Date.parse(`${today}T12:00:00Z`)).getUTCDay() + 6) % 7) / 7);
    const label = `${["本", "下", "下下"][week] ?? ""}${WEEKDAY_ZH[day.getUTCDay()]} ${day.toISOString().slice(5, 10)}`;
    return index === 0 ? `${label}（今天）` : label;
  }).join("、");
}

export function conciergeSnapshot(pack: ConciergePack, now = new Date(), options: { lists?: boolean } = {}): string {
  const today = pack.plan.filter((block) => block.day === pack.today);
  const lists = options.lists ? [
    "打开的任务（id | 标题 | 截止）：", ...pack.tasks.slice(0, 40).map((task) => `- ${task.id} | ${task.title} | ${task.dueDate || "—"}`),
    "待批准的任务提案（id | 标题）：", ...pack.proposals.slice(0, 20).map((item) => `- ${item.id} | ${item.title}`),
    "待决事项（id | 标题 | 选项 id=标签）：", ...pack.asks.slice(0, 20).map((ask) => `- ${ask.id} | ${ask.title.slice(0, 60)} | ${ask.options.map((option) => `${option.id}=${option.label}`).join("，")}`),
    "最近可撤销的操作（id | 标签，最新在前）：", ...pack.ops.slice(0, 10).map((op) => `- ${op.id} | ${op.label}`),
    "待审阅的助手成果（taskId | 标题 | 产出）：", ...pack.agentResults.slice(0, 10).map((item) => `- ${item.taskId} | ${item.title.slice(0, 60)} | ${item.summary}`)
  ] : [];
  return [
    `现在：${formatInTimeZone(now, pack.timeZone, "yyyy-MM-dd EEE HH:mm")}（${pack.timeZone}）`,
    `日期对照（说到星期几时按此换算；「周四前」「周四之前」指截止在周四当天）：${weekdayTable(now, pack.timeZone)}`,
    `今天：${today.length ? today.map((block) => `${block.start}–${block.end} ${block.title}`).join("；") : "无安排"}`,
    `每周可用时段（改动用 availability.set，给出改后的完整时段）：${pack.weeklyPattern?.join("；") || "未设置"}`,
    `未来 7 天可用于工作的时间（可用时段扣除固定安排；已排任务）：${pack.capacity.map((day) => `${day.day.slice(5)} ${(day.availableMinutes / 60).toFixed(1)}h；已排 ${(day.scheduledMinutes / 60).toFixed(1)}h`).join(" · ")}`,
    `待决事项 ${pack.asks.length} 项${pack.asks.length ? `，最紧急：${pack.asks.slice(0, 3).map((ask) => ask.title).join("；")}` : ""}`,
    `待批准的任务提案 ${pack.proposals.length} 项；里程碑草稿 ${pack.milestones.filter((item) => item.status === "draft").length} 个；待审阅的助手成果 ${pack.agentResults.length} 项`,
    `最近一次精力记录：${pack.energy ? `${pack.energy.level}（${formatInTimeZone(new Date(pack.energy.at), pack.timeZone, "MM-dd HH:mm")}）` : "无"}`,
    `自动化（改哪个就用 workflow.request 写明改法）：${pack.automations?.length ? pack.automations.map((item) => `${item.name}（${item.trigger}${item.status === "off" ? "，已暂停" : ""}${item.lineId ? `，主线 ${item.lineId}` : ""}）`).join("；") : "无"}；已接入邮箱 ${pack.mailboxes ?? 0} 个`,
    // i18n-ignore: model-facing
    `自建工作流（出了问题或要换做法用 workflow.fix 交给助手修）：${pack.workflows?.length ? pack.workflows.map((item) => `${item.id} ${item.summary}（${item.status}；最近一次运行 ${item.lastRun}）`).join("；") : "无"}`,
    `出行：住址${pack.life?.home ? "已设（有地点的日程由地图估算路上时间）" : "未设"}；工作或学习地点${pack.life?.work ? "已设" : "未设"}；默认路上时间${pack.life?.defaultMinutes ? ` ${pack.life.defaultMinutes} 分钟` : "未设"}${pack.life?.places.length ? `；本人给过的：${pack.life.places.join("，")}` : ""}`,
    `待提醒：${pack.life?.reminders.length ? pack.life.reminders.join("；") : "无"}`,
    ...(pack.design ? [pack.design] : []),
    "设置：任何设置与隐私同意都用 setting.change 修改（键名、可选值与当前值用 list_settings 查）；密码、密钥、令牌与删除账号一类只给 settings.open 链接",
    `当前页面：${pack.page.kind}${pack.page.title ? `「${pack.page.title}」(${pack.page.entityId})` : ""}`,
    `主线（id | 名称）：${pack.lines.map((line) => `${line.id} | ${line.label}${line.hard ? "（硬约束）" : ""}${line.domain ? `（${line.domain}）` : ""}`).join("；") || "无"}`,
    `项目（id | 名称 | 主线）：${pack.projects.map((project) => `${project.id} | ${project.name} | ${project.line}`).join("；") || "无"}`,
    ...pageTask(pack),
    ...pageLine(pack),
    ...(pack.preferences.length ? ["本人的偏好与此前的更正（照此理解）：", ...pack.preferences.map((line) => `- ${line}`)] : []),
    ...lists
  ].join("\n");
}

/**
 * On a task's page, 「这一步」「做完了」 mean that task: its steps by id, the current one (the first not done) marked, so the turn can name
 * the step without a lookup.
 */
/**
 * On a line's card or interview (`kind: "line"`), 「这条线」「目标改成…」「我在这上面…」 mean that line: its id, long-term goal and the
 * interview's reading of it, and that what the person says about it belongs to that line's own interview.
 */
export function pageLine(pack: ConciergePack): string[] {
  if (pack.page.kind !== "line") return [];
  const line = pack.lines.find((item) => item.id === pack.page.entityId);
  if (!line) return [];
  return [`本页主线：${line.id} | ${line.label}${line.hard ? "（硬约束）" : ""} | 长期目标：${line.goals[0] || "未设"}`,
    ...(line.description ? [`访谈对该主线的描述：${line.description.slice(0, 300)}`] : []),
    `关于这条主线的情况交给访谈时 profile.tell 的 lineId 填 ${line.id}；修改长期目标同样交给该主线的访谈（由本人在卡片上确认）。`];
}

export function pageTask(pack: ConciergePack): string[] {
  if (pack.page.kind !== "task") return [];
  const task = pack.tasks.find((item) => item.id === pack.page.entityId);
  if (!task) return [];
  // From a picked block the step is that block's own, while it is still open; otherwise the first open step.
  const current = task.steps.find((step) => step.id === pack.page.stepId && step.status === "planned") ?? task.steps.find((step) => step.status === "planned");
  return [`本页任务：${task.id} | ${task.title} | 截止 ${task.dueDate || "—"}；步骤（id | 标题 | 状态，▶ 为当前步骤）：`,
    ...task.steps.map((step) => `- ${step === current ? "▶ " : ""}${step.id} | ${step.title} | ${step.status}${step.executor === "agent" ? "（助手做）" : ""}`)];
}
// i18n-ignore-end

/** A turn longer than this was abandoned (the web restarted mid-turn): it is no longer shown as running. */
const WORKING_MS = 16 * 60_000;
const view = (message: StoredConversationMessage): MessageView => ({ id: message.id, role: message.role, text: message.text, createdAt: message.createdAt,
  ...(message.payload.card ? { card: message.payload.card as Card } : {}), ...(message.payload.page ? { page: message.payload.page as PageContext } : {}),
  ...(Array.isArray(message.payload.steps) && message.payload.steps.length ? { steps: message.payload.steps as ToolStep[] } : {}),
  ...(message.payload.working && Date.now() - Date.parse(message.createdAt) < WORKING_MS ? { working: true as const } : {}),
  ...(readOpener(message.payload.opener) ? { opener: readOpener(message.payload.opener)! } : {}) });

/** The names a card's editable fields take their values from. */
export async function cardChoices(ctx: AccessContext): Promise<CardChoices> {
  const pack = await contextPack(ctx, { kind: "", entityId: "" });
  return { tasks: pack.tasks.map((task) => ({ id: task.id, title: task.title, steps: task.steps.map((step) => ({ id: step.id, title: step.title })) })),
    lines: pack.lines.map((line) => ({ id: line.id, label: line.label })), milestones: pack.milestones.map((item) => ({ id: item.id, title: item.title })) };
}

/** Today's conversation (made on first use), oldest first. */
export function loadConversation(ctx: AccessContext, day = planToday(ctx)): { id: string; day: string; title: string; kind: "day" | "thread"; messages: MessageView[] } {
  const conversation = getStore().conversationFor(ctx.workspaceId, day);
  return { id: conversation.id, day, title: conversation.title, kind: conversation.kind,
    messages: withCaptureProgress(ctx, getStore().listConversationMessages(ctx.workspaceId, conversation.id).map(view)) };
}

/** One of 小帮手's threads by id (a day's conversation or one the person started); undefined when it is not this account's. */
export function loadThread(ctx: AccessContext, threadId: string): ReturnType<typeof loadConversation> | undefined {
  const conversation = getStore().getConversation(ctx.workspaceId, threadId);
  if (!conversation) return undefined;
  return { id: conversation.id, day: conversation.day, title: conversation.title, kind: conversation.kind,
    messages: withCaptureProgress(ctx, getStore().listConversationMessages(ctx.workspaceId, conversation.id).map(view)) };
}

/** A 「收集」 card's line follows its capture: analysed, done, accepted (W-16). Read when shown; the stored card is not rewritten. */
function withCaptureProgress(ctx: AccessContext, messages: MessageView[]): MessageView[] {
  if (!messages.some((message) => message.card?.items.some((item) => item.captureId))) return messages;
  const store = getStore();
  const captures = new Map(store.listCaptures(ctx.workspaceId).map((capture) => [capture.id, capture]));
  return messages.map((message) => !message.card?.items.some((item) => item.captureId) ? message : { ...message, card: { ...message.card,
    items: message.card.items.map((item) => {
      if (!item.captureId || item.state !== "done") return item;
      const order = store.getWorkOrder(ctx.workspaceId, item.captureId);
      const now = captureProgress(captures.get(item.captureId), order && { id: order.id, state: order.state, title: taskTitleOf(order) }, tOf(ctx));
      return now ? { ...item, message: now.message, ...(now.href ? { href: now.href } : {}) } : item;
    }) } });
}

export const searchConversation = (ctx: AccessContext, query: string) =>
  getStore().searchConversationMessages(ctx.workspaceId, query.trim().slice(0, 100)).map((message) => ({ ...view(message),
    day: getStore().getConversation(ctx.workspaceId, message.conversationId)?.day ?? message.conversationId.slice(-10), threadId: message.conversationId }));

function cardFrom(turn: ConciergeTurn, heard: string): Card {
  return { actions: turn.actions, items: turn.actions.map(() => ({ state: "pending" })), clarify: turn.clarify, confidence: turn.confidence, heard,
    ...(turn.corrects ? { corrects: true } : {}) };
}

type TurnOutcome = { state: "replied"; turn: ConciergeTurn; warnings?: string[] } | { state: "blocked"; code: string; message: string };

/** The reply, with what one reading could not take said rather than left out (W-228): screenshots past three, actions past the card's cap. */
function withLimits(ctx: AccessContext, turn: ConciergeTurn, unseen: string[]): string {
  const t = tOf(ctx);
  return [turn.reply,
    unseen.length ? t("一次只看前 {{max}} 张截图，没有看：{{files}}。需要的话再单独发一次。", { max: CONCIERGE_MAX_IMAGES, files: unseen.join("、") }) : "",
    turn.actions.length >= CONCIERGE_MAX_ACTIONS ? t("一张卡最多列 {{max}} 项；如果还有没列出的，请把剩下的再说一次。", { max: CONCIERGE_MAX_ACTIONS }) : ""]
    .filter(Boolean).join("\n");
}

/** A correction of how the box read the person, kept for every later reading (Settings → 个性化 lists and deletes it). */
function rememberCorrection(ctx: AccessContext, refId: string, text: string): void {
  getStore().addPreference({ workspaceId: ctx.workspaceId, source: "correction", scope: "all", weight: 1, refId: `conv:${refId}`, text: text.slice(0, 300) });
}

const cardWords = (card: Card) => card.actions.map((item) => `${ACTIONS[item.action].label}：${item.summary}`).join("；");

/**
 * One turn: the person's words are kept first (nothing typed is lost, whatever happens next), then the worker reads them with the
 * snapshot and the pack, and its answer is kept with its card. When the model cannot be reached, the card offers the words as a new
 * task, so the person can still keep it as work with one click.
 */
export async function conversationTurn(ctx: AccessContext, raw: { text: string; mentions: Mention[]; page: PageContext; files?: string[]; threadId?: string }, now = new Date()): Promise<MessageView[]> {
  // A key or password pasted into the box is cut out before anything keeps or reads the line; the reply points to where it is set.
  const secret = redactSecrets(raw.text);
  const input = { ...raw, text: secret.text };
  const store = getStore();
  // A thread of 小帮手 when one is named and is this account's; otherwise the day's conversation, the default thread every box opens.
  const named = raw.threadId ? store.getConversation(ctx.workspaceId, raw.threadId) : undefined;
  const conversation = named ?? store.conversationFor(ctx.workspaceId, planToday(ctx, now));
  const earlier = store.listConversationMessages(ctx.workspaceId, conversation.id).filter((message) => !message.payload.working);
  const history = earlier.map((message) => ({ role: message.role, text: message.text }));
  // Once the person has corrected the box today, it reads every later line on the stronger model at once.
  const corrected = earlier.some((message) => (message.payload.card as Card | undefined)?.corrects);
  // Files dropped with the line (already stored and read): named in the message, described in the snapshot.
  const docs = (input.files ?? []).map((id) => store.listSourceDocuments(ctx.workspaceId).find((doc) => doc.id === id)).filter((doc) => doc !== undefined);
  const t = tOf(ctx);
  const text = [input.text.trim(), input.mentions.length ? t("（引用：{{items}}）", { items: input.mentions.map((item) => `${item.kind}:${item.id}「${item.title}」`).join("；") }) : "", // i18n-ignore
    docs.length ? t("（附件：{{files}}）", { files: docs.map((doc) => `《${doc.fileName}》`).join("") }) : ""].filter(Boolean).join("\n"); // i18n-ignore
  store.setSetting(ctx.workspaceId, ANSWERED_SETTING, now.toISOString());
  const person = store.appendConversationMessage({ id: randomUUID(), workspaceId: ctx.workspaceId, conversationId: conversation.id, role: "person", text,
    payload: { page: input.page, ...(docs.length ? { files: docs.map((doc) => doc.id) } : {}) } });
  // A thread the person started is named by its first line until they rename it.
  if (conversation.kind === "thread" && !conversation.title.trim() && input.text.trim()) store.renameConversation(ctx.workspaceId, conversation.id, input.text.trim().replace(/\s+/g, " ").slice(0, 30));
  // The reply is written first, empty and running: the worker appends each lookup to it as the model makes it, and the thread view
  // polls it, so the turn's tool calls show while it runs (小帮手, 2026-11-10).
  const pendingReply = store.appendConversationMessage({ id: randomUUID(), workspaceId: ctx.workspaceId, conversationId: conversation.id, role: "assistant", text: "",
    payload: { working: true, steps: [] } });
  const pack = await contextPack(ctx, input.page, now);
  const attached = attachedFiles(docs, pack);
  // From the return page: what the absence left to settle, and which task and step a line typed beside one is about.
  const returning = input.page.kind === "return" ? ["", ...returnPageLines(ctx, input.page, now)].join("\n") : "";
  // A screenshot dropped with the line (a payment, a meal) is shown to the model itself, so it can read the numbers into a record card the
  // person confirms (docs/domain-lines.md); at most three, stored files only. The ones past three are named in the reply (W-228).
  const pictures = docs.filter((doc) => /\.(png|jpe?g|webp|gif)$/i.test(doc.fileName) && doc.uri.startsWith("file:"));
  const images = pictures.slice(0, CONCIERGE_MAX_IMAGES).map((doc) => fileURLToPath(doc.uri));
  const unseen = pictures.slice(CONCIERGE_MAX_IMAGES).map((doc) => doc.fileName);
  // i18n-ignore: model context
  const removed = secret.redacted ? "\n本条消息里的密钥或密码已被系统移除：不要复述，用 settings.open 给出本人修改它的设置位置。" : "";
  const request = { conversationId: conversation.id, replyId: pendingReply.id, text: input.text || "（只附了文件）", mentions: input.mentions, // i18n-ignore: model context
    snapshot: `${conciergeSnapshot(pack, now, { lists: true })}${returning}${attached}${removed}`, pack, history, ...(images.length ? { images } : {}),
    ...(corrected ? { corrected: true } : {}) };
  let reply: { text: string; card: Card };
  let warnings: string[] = [];
  try {
    const outcome = await askWorker(ctx, request);
    if (outcome.state === "replied") { reply = { text: withLimits(ctx, outcome.turn, unseen), card: cardFrom(outcome.turn, text) }; warnings = outcome.warnings ?? []; }
    else reply = fallback(ctx, input.text, outcome.message, outcome.code);
  } catch (error) {
    reply = fallback(ctx, input.text, t("模型服务暂时不可用"), error instanceof CodexSupervisorRequestError ? error.blocker.code : "CONVERSATION_TURN_FAILED");
  }
  if (reply.card.corrects) withdrawPrevious(ctx, earlier, text);
  const settling = settleCard(ctx, reply.card);
  if (settling) await settling;
  // A line that became no action — a fact said in passing, 「周二十点有课」 answered with a reply — is read for facts in the background, so
  // it is not left only in the day's messages (2026-11-03). One with actions is recorded when the person confirms them.
  const proposes = reply.card.actions.length > 0 || (reply.card.clarify?.options ?? []).some((option) => option.actions.length > 0);
  if (!proposes && !reply.card.error && !reply.card.corrects && input.text.trim())
    keepNote(ctx, input.text, { kind: "conversation", id: person.id }, "在输入框里说的", now); // i18n-ignore: context for the extraction model
  // 先快后准: a reading the quick model was unsure of, or one that changes several things, is shown at once and looked at again; it
  // cannot be carried out until that second look is back. Already on the stronger model (after a correction), once is enough. What was
  // reported and written at once is not part of that second look.
  const waiting = reply.card.actions.filter((_, index) => reply.card.items[index]?.state === "pending");
  const review = !corrected && !reply.card.error && needsReview({ actions: waiting, confidence: reply.card.confidence } as ConciergeTurn, warnings);
  if (review) reply.card.reviewing = true;
  // The steps the worker wrote while the turn ran are kept with the card.
  const steps = store.getConversationMessage(ctx.workspaceId, pendingReply.id)?.payload.steps;
  store.updateConversationPayload(ctx.workspaceId, pendingReply.id, { card: reply.card, ...(Array.isArray(steps) && steps.length ? { steps } : {}) });
  store.updateConversationText(ctx.workspaceId, pendingReply.id, reply.text);
  const assistant = store.getConversationMessage(ctx.workspaceId, pendingReply.id)!;
  if (review) void reviewCard(ctx, assistant.id, { ...request, review: true });
  return [view(person), view(assistant)];
}

/**
 * Before a card is shown: what reports a fact that happened (`isImmediate`: sleep, minutes worked, a task finished, a block's outcome, a
 * record, energy, something about the person, a note) is written at once and shows 撤销 (the owner's decision of 2026-10-30); a setting
 * change gets its 当前 → 改成. A clarify option's candidates wait for that option, whatever they are.
 */
export function settleCard(ctx: AccessContext, card: Card): Promise<void> | undefined {
  const candidates = new Set(card.clarify.options.flatMap((option) => option.actions));
  const due = card.actions.map((item, index) => ({ item, index }))
    .filter(({ item, index }) => !candidates.has(index) && card.items[index]?.state === "pending" && (item.action === "setting.change" || item.action === "design.change" || item.action === "instructions.set" || isImmediate(item)));
  // Nothing to settle: no await at all, so a card with none is stored in the same turn of the event loop as before.
  return due.length ? settleItems(ctx, card, due) : undefined;
}
async function settleItems(ctx: AccessContext, card: Card, due: Array<{ item: ProposedAction; index: number }>): Promise<void> {
  for (const { item, index } of due) {
    if (item.action === "setting.change") {
      try { card.items[index] = { ...card.items[index]!, setting: await describeSettingChange(ctx, item.args) }; } catch { /* shown without it */ }
    } else if (item.action === "design.change") {
      try { const { diff, ...setting } = describeDesignChange(ctx, item.args); card.items[index] = { ...card.items[index]!, setting, ...(diff ? { diff } : {}) }; } catch { /* shown without it */ }
    } else if (item.action === "instructions.set") {
      try { const { diff, ...setting } = describeInstructionsChange(ctx, item.args.text); card.items[index] = { ...card.items[index]!, setting, diff }; } catch { /* shown without it */ }
    } else if (isImmediate(item)) card.items[index] = outcomeItem(await executeAction(ctx, item));
  }
}

/** The files that came with a line, as the snapshot names them: id, name, kind, whether the text could be read, project, opening. */
// i18n-ignore-start: model context
export function attachedFiles(docs: Array<{ id: string; fileName: string; kind: string; extractionStatus: string; extractedText: string; projectId?: string }>,
  pack: ConciergePack): string {
  return docs.length ? ["\n本次附带的文件（id | 名称 | 类型 | 文本 | 所属项目 | 开头）：", ...docs.map((doc) => `- ${doc.id} | ${doc.fileName} | ${doc.kind} | `
    + `${doc.extractionStatus === "done" ? `${doc.extractedText.length} 字` : doc.extractionStatus === "pending" ? "尚未读取" : "无法读取文本"} | `
    + `${pack.projects.find((project) => project.id === doc.projectId)?.name ?? "未归入"} | ${doc.extractedText.slice(0, 400).replace(/\s+/g, " ")}`)].join("\n") : "";
}
// i18n-ignore-end

const askWorker = (ctx: AccessContext, body: Record<string, unknown>) => requestCodexSupervisor<TurnOutcome>(ctx, "/v1/conversation/turn", {
  method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(15 * 60_000), body: JSON.stringify(body) });

/**
 * 「不是作业 2，是作业 3」: the latest card still waiting is withdrawn, and how it was misread is remembered, so the next reading of a
 * line like it starts from the correction.
 */
function withdrawPrevious(ctx: AccessContext, earlier: StoredConversationMessage[], correction: string): void {
  const store = getStore();
  const previous = [...earlier].reverse().find((message) => {
    const card = message.payload.card as Card | undefined;
    return card?.items.some((item) => item.state === "pending");
  });
  const card = previous?.payload.card as Card | undefined;
  if (!previous || !card) return;
  card.items = card.items.map((item) => item.state === "pending" ? { state: "dismissed", message: tOf(ctx)("已由后一句更正") } : item);
  card.reviewing = false;
  store.updateConversationPayload(ctx.workspaceId, previous.id, { ...previous.payload, card });
  rememberCorrection(ctx, previous.id, tOf(ctx)("输入框曾把「{{heard}}」理解为「{{read}}」；本人更正：「{{correction}}」",
    { heard: (card.heard ?? "").slice(0, 80), read: cardWords(card).slice(0, 120), correction: correction.slice(0, 80) }));
}

/** The second look, in the background: the card is replaced by what the stronger model returns, or left as it was if that fails. */
async function reviewCard(ctx: AccessContext, messageId: string, body: Record<string, unknown>): Promise<void> {
  let outcome: TurnOutcome | undefined;
  try { outcome = await askWorker(ctx, body); } catch { outcome = undefined; }
  const store = getStore();
  const message = store.getConversationMessage(ctx.workspaceId, messageId);
  const card = message?.payload.card as Card | undefined;
  if (!message || !card) return;
  if (outcome?.state !== "replied") {
    store.updateConversationPayload(ctx.workspaceId, messageId, { ...message.payload, card: { ...card, reviewing: false } });
    return;
  }
  const next = cardFrom(outcome.turn, card.heard ?? "");
  const revised = JSON.stringify(next.actions) !== JSON.stringify(card.actions) || JSON.stringify(next.clarify) !== JSON.stringify(card.clarify);
  // What was already written at once stays written and keeps its 撤销: the same action in the new reading takes its outcome, and one the
  // new reading leaves out stays at the end of the card (after the indexes the new options name).
  const written = card.actions.map((item, index) => ({ item, state: card.items[index]! })).filter((entry) => entry.state.state !== "pending" && entry.state.state !== "dismissed");
  next.actions.forEach((item, index) => {
    const same = written.find((entry) => JSON.stringify(entry.item) === JSON.stringify(item));
    if (same) { next.items[index] = same.state; written.splice(written.indexOf(same), 1); }
  });
  for (const entry of written) { next.actions.push(entry.item); next.items.push(entry.state); }
  const settling = settleCard(ctx, next);
  if (settling) await settling;
  getStore().updateConversationPayload(ctx.workspaceId, messageId, { ...message.payload, card: { ...next, ...(card.corrects ? { corrects: true } : {}), reviewed: true, revised } });
  if (revised && outcome.turn.reply) store.updateConversationText(ctx.workspaceId, messageId, outcome.turn.reply);
}

function fallback(ctx: AccessContext, text: string, why: string, code: string): { text: string; card: Card } {
  const action: ProposedAction = { action: "task.create", summary: text.slice(0, 200), args: { title: text.slice(0, 240), context: "", lineId: "", dueDate: "", milestoneId: "" } };
  // Not 「未能理解」: the model was not reached, or refused the round; saying it misunderstood hid the real reason (2026-10-19).
  return { text: tOf(ctx)("这句话还没有得到回答：{{why}}。原话已保存在对话里，可稍后重新发送；也可以先作为新任务收集。", { why: why.replace(/[。.]$/, "") }),
    card: { actions: [action], items: [{ state: "pending" }], clarify: { question: "", options: [] }, confidence: "low", error: code } };
}

/**
 * The person's decision on a card: carry out the chosen pending actions (all of them by default), choose a clarify option (which
 * carries out its candidate actions — choosing is the confirmation), or dismiss what is left. Each action is checked again against the
 * state of this moment before it runs, because the card may have waited a while.
 */
export async function decideCard(ctx: AccessContext, messageId: string,
  decision: { indexes?: number[]; option?: number; dismiss?: boolean; edits?: Record<number, Record<string, unknown>> },
  now = new Date()): Promise<{ ok: true; message: MessageView } | { ok: false; code: string }> {
  const store = getStore();
  const message = store.getConversationMessage(ctx.workspaceId, messageId);
  const card = message?.payload.card as Card | undefined;
  if (!message || !card) return { ok: false, code: "CARD_NOT_FOUND" };
  if (card.reviewing && !decision.dismiss) return { ok: false, code: "CARD_REVIEWING" };
  store.setSetting(ctx.workspaceId, ANSWERED_SETTING, now.toISOString());
  applyEdits(ctx, message.id, card, decision.edits ?? {});
  const candidates = new Set(card.clarify.options.flatMap((option) => option.actions));
  let chosen: number[];
  let closeDraft: CardOption["close"];
  if (decision.option !== undefined) {
    const option = card.clarify.options[decision.option];
    if (!option || option.kind === "copy" || card.clarify.chosen !== undefined) return { ok: false, code: "OPTION_NOT_AVAILABLE" };
    card.clarify.chosen = decision.option;
    if (option.kind === "mute" && card.mailMute) {
      store.addPreference({ workspaceId: ctx.workspaceId, source: "correction", scope: "mail", weight: 1, refId: `mail-sender:${card.mailMute.sender}`,
        // i18n-ignore: context for the triage model
        text: `来自 ${card.mailMute.name}（${card.mailMute.sender}）的这类邮件（如「${card.mailMute.subject}」）不用告诉本人，记录即可；除非邮件明确要本人在一天内处理会有损失的事。` });
    } else if (option.kind === "mute" && card.nudgeKind) muteNudgeKind(ctx, card.nudgeKind, now);
    if (option.close && card.mailReplyId) closeDraft = option.close;
    chosen = option.actions;
    // The candidates not chosen will never run.
    for (const index of candidates) if (!option.actions.includes(index) && card.items[index]?.state === "pending") card.items[index] = { state: "dismissed" };
  } else {
    chosen = (decision.indexes ?? card.actions.map((_, index) => index)).filter((index) => !candidates.has(index));
  }
  if (decision.dismiss) {
    for (const index of chosen) if (card.items[index]?.state === "pending") card.items[index] = { state: "dismissed" };
    // Closing a card that did nothing does not lose what the line said (W-228): a fact said in passing beside a wrong reading
    // (「我周二十点有课，帮我把作业挪到周三」) is read for facts in the background, as a line with no action is.
    if (card.heard && !card.items.some((item) => item.state === "done"))
      keepNote(ctx, card.heard, { kind: "conversation", id: messageId }, "在输入框里说的（本人关掉了这张卡）", now); // i18n-ignore: context for the extraction model
  } else if (chosen.some((index) => card.items[index]?.state === "pending")) {
    const refs = conciergeRefs(await contextPack(ctx, { kind: "", entityId: "" }, now));
    for (const index of chosen) {
      const item = card.actions[index];
      if (!item || card.items[index]?.state !== "pending") continue;
      const problem = actionProblem(item, refs);
      card.items[index] = problem ? { state: "failed", message: tOf(ctx)("未执行：{{problem}}", { problem: problem.replace(/（用 \w+ 查[^）]*）/, "") }) } : outcomeItem(await executeAction(ctx, item));
    }
  }
  store.updateConversationPayload(ctx.workspaceId, messageId, { ...message.payload, card });
  // After the card is written: closing the draft marks every message about it (this one keeps the choice just made).
  if (closeDraft && card.mailReplyId) closeMailReply(store, ctx.workspaceId, card.mailReplyId, closeDraft, "person", now);
  // A decision answered from the day's opener: the opener shows the next one instead of staying on the settled one.
  const fromOpener = (message.payload.nudge as { kind?: string } | undefined)?.kind === "opener";
  if (fromOpener && chosen.some((index) => card.actions[index]?.action === "ask.answer" && card.items[index]?.state === "done")) {
    await ensureOpener(ctx, now, true);
    const fresh = store.getConversationMessage(ctx.workspaceId, messageId);
    if (fresh) return { ok: true, message: view(fresh) };
  }
  return { ok: true, message: view({ ...message, payload: { ...message.payload, card } }) };
}

/**
 * Fields the person changed on the card before carrying it out (a date, a task, a duration). Only fields the action has, of the type
 * it has, and only on actions still waiting; each change is remembered as a correction of how the box read them.
 */
function applyEdits(ctx: AccessContext, messageId: string, card: Card, edits: Record<number, Record<string, unknown>>): void {
  for (const [key, changes] of Object.entries(edits)) {
    const index = Number(key);
    const item = card.actions[index];
    if (!item || card.items[index]?.state !== "pending" || !changes || typeof changes !== "object") continue;
    const spec = ACTIONS[item.action].args as Record<string, { type?: string }>;
    const args = { ...(item.args as Record<string, unknown>) };
    const changed: string[] = [];
    for (const [field, value] of Object.entries(changes)) {
      const type = spec[field]?.type;
      if (!type || JSON.stringify(args[field]) === JSON.stringify(value)) continue;
      const next = type === "number" ? Number(value) : type === "array" ? (Array.isArray(value) ? value : args[field]) : String(value ?? "").slice(0, 2000);
      if (type === "number" && !Number.isFinite(next as number)) continue;
      changed.push(tOf(ctx)("{{field}}「{{from}}」改为「{{to}}」", { field, from: String(args[field] ?? ""), to: String(next) }));
      args[field] = next;
    }
    if (!changed.length) continue;
    card.actions[index] = { ...item, args } as ProposedAction;
    rememberCorrection(ctx, `${messageId}:${index}`, tOf(ctx)("输入框把「{{heard}}」理解为「{{action}}：{{summary}}」；本人把 {{changes}}", { heard: (card.heard ?? "").slice(0, 80),
      action: tOf(ctx)(ACTIONS[item.action].label), summary: item.summary.slice(0, 60), changes: changed.join(tOf(ctx)("、")).slice(0, 160) }));
  }
}

const outcomeItem = (outcome: Awaited<ReturnType<typeof executeAction>>): CardItem => outcome.ok
  ? { state: "done", message: outcome.message, ...(outcome.opId ? { opId: outcome.opId } : {}), ...(outcome.href ? { href: outcome.href } : {}),
    ...(outcome.captureId ? { captureId: outcome.captureId } : {}) }
  : { state: "failed", message: outcome.message };

// i18n-ignore-start: the concierge's own reading of the week (model context)
const WEEKDAY_LABEL = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const ENERGY_LABEL = { high: "高", medium: "中", low: "低" } as const;
// i18n-ignore-end
/** The weekly pattern as the concierge reads it: one line per band, days in week order from Monday. */
export function weeklyPattern(windows: AvailabilityWindow[]): string[] {
  const order = (day: number) => (day + 6) % 7;
  return windows.map((window) => `${[...window.days].sort((a, b) => order(a) - order(b)).map((day) => WEEKDAY_LABEL[day]).join(" ")} ${window.start}–${window.end} ${ENERGY_LABEL[window.energy]}`);
}

/** The person's grown workflows for the input box: id, what it does, whether it is on, and how its last run ended (for 修工作流). */
function workflowsOf(workspaceId: string): Array<{ id: string; summary: string; status: string; lastRun: string }> {
  const store = getStore();
  const runs = listAgentTasks(store, workspaceId);
  return readGrownSkills(store, workspaceId).slice(0, 20).map((record) => {
    const prefix = `flow-${record.id.replace(/^flow-/, "")}-`;
    const last = runs.filter((run) => run.taskId.startsWith(prefix)).at(-1);
    // i18n-ignore: model-facing
    const lastRun = !last ? "无" : last.status === "blocked" ? `失败：${(last.blockerMessage || last.blockerCode).slice(0, 120)}` : last.status;
    return { id: record.id, summary: record.manifest.summary.slice(0, 80), status: record.status, lastRun };
  });
}
