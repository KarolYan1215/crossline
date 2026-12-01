/**
 * The one input box (design: docs/one-input.md). Everything the person types goes to one turn of Skill `crossline-concierge`, which
 * answers in prose like a native harness and acts through tool calls (2026-12-01, the owner's complaint 15): `act` for what is safe to
 * do at once and undo (done the moment the reply is shown, with 撤销), `propose` for what waits on a button (external, irreversible, a
 * commitment, a consent), `ask_person` for one question back. Whether an action may be done at once is decided here (`mayActDirectly`),
 * never by the model. The web carries out each action through the same function the rest of the app uses, every one undoable for 24 hours.
 *
 * The registry is the single list of what the box can do. The model's output schema is built from it, so an action the instructions
 * mention but the schema leaves out (as `event`/`profile` once were in the input router) cannot happen again.
 */
import type { TaskOpType } from "./assistant-schema";
import { SHIFT_MINUTES } from "./schedule-frozen";
import { byWeekdayDays } from "./date-schema";
import { tFor, type Locale } from "./i18n";
import { recordProblem } from "./records";
import { ACCOUNT_CLASSES, wealthProblem, type AccountClass } from "./wealth";
import { DESIGN_NOTE_MAX, designProblem } from "./personal-design";
import { SKILL_CATALOGUE } from "./skill-catalogue";
import { INSTRUCTIONS_MAX, instructionsProblem } from "./instructions";
import { SETTING_CATALOG, SETTING_KEYS, SETTINGS_SECTION_IDS, settingCatalogLines, settingProblem, type SettingEntry, type SettingKey, type SettingsSection } from "./setting-catalog";
import { ACTION_DOCS } from "./concierge-actions-doc";

export type ActionRisk = "internal" | "commitment";

type Field = Record<string, unknown>;
const str = (max: number): Field => ({ type: "string", minLength: 0, maxLength: max });
const day: Field = { type: "string", minLength: 0, maxLength: 10 };
const enumOf = (values: readonly string[]): Field => ({ type: "string", enum: [...values] });
const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });

export const TASK_OP_TYPES: readonly TaskOpType[] = ["due", "defer", "estimate", "step_done", "step_add", "replan", "waiting", "energy", "note", "progress", "archive", "start", "tutorial", "complete"];

/**
 * What the box can do. `label` is the verb on the card; `risk` decides how the card is drawn (a commitment — approving, deciding a
 * line's drafts — is marked); `args` are the fields, every one present (unused: "", 0 or []).
 */
export const ACTIONS = {
  "task.create": { label: "新建任务", risk: "internal", args: { title: str(240), context: str(4000), lineId: str(64), dueDate: day, milestoneId: str(128) } },
  "note.add": { label: "记一笔", risk: "internal", args: { text: str(8000) } },
  "task.op": { label: "修改任务", risk: "internal", args: {
    workOrderId: str(128), type: enumOf(TASK_OP_TYPES), date: day, minutes: { type: "number" }, stepId: str(40), text: str(4000), who: str(60),
    energy: enumOf(["", "low", "medium", "high"]), outcome: enumOf(["", "smooth", "barely", "gaps"]) } },
  "ask.answer": { label: "回答待决事项", risk: "internal", args: { askId: str(200), optionId: str(64),
    fields: { type: "array", maxItems: 6, items: object({ id: str(64), value: str(2000) }) }, note: str(2000) } },
  "ask.snooze": { label: "稍后再问", risk: "internal", args: { askId: str(200), until: enumOf(["tomorrow", "week"]) } },
  "undo": { label: "撤销", risk: "internal", args: { opId: str(64) } },
  "energy.report": { label: "记录精力", risk: "internal", args: { level: enumOf(["low", "medium", "high"]), note: str(1200) } },
  /** 「昨晚一点睡、八点起」: a night the energy model reads, whatever the phone or the screen says (the person's word wins). */
  "sleep.report": { label: "记录睡眠", risk: "internal", args: { wakeDate: day, sleepTime: str(5), wakeTime: str(5) } },
  /** How a block of today went, as the evening wrap-up asks it (完成 / 做了一部分 / 没做). */
  "block.outcome": { label: "记录时间块结果", risk: "internal", args: { blockId: str(200), outcome: enumOf(["done", "partial", "not_done"]) } },
  /**
   * Any ordinary setting or privacy consent (docs/one-input.md 「设置」): a key of `SETTING_CATALOG`, the object it is about (`target`,
   * "" when none) and the new value as text. The card shows 当前 → 改成 and what follows; nothing changes until the person confirms.
   */
  "setting.change": { label: "修改设置", risk: "internal", args: { key: enumOf(SETTING_KEYS), target: str(128), value: str(400) } },
  /**
   * The person's own design of Crossline (personal-design.ts): `kind: "knob"` sets one of the whitelisted thresholds, `kind: "skill"` gives
   * one Skill the person's standing words; an empty `value` resets the knob or removes the note. Previewed, confirmed, undoable.
   */
  "design.change": { label: "修改规则与指令", risk: "internal", args: { kind: enumOf(["knob", "skill"]), id: str(64), value: str(DESIGN_NOTE_MAX) } },
  /**
   * 「给 Crossline 的话」 (instructions.ts): the person's standing words for the whole system, `text` the complete new text ("" clears it;
   * an older version is restored by giving its text). The card shows before/after; written as a new version only on 确认, undoable.
   */
  "instructions.set": { label: "修改给 Crossline 的话", risk: "internal", args: { text: str(INSTRUCTIONS_MAX) } },
  // What the settings page changes that the box could not (the 2026-11-10 audit), each through the function its page calls.
  /** Pause or resume one entry of 我的设计 (the threshold goes back to its default, the note stops being read, until resumed). */
  "design.pause": { label: "暂停或恢复规则", risk: "internal", args: { kind: enumOf(["knob", "skill"]), id: str(64), change: enumOf(["pause", "resume"]) } },
  /** A grown workflow (Skill 库 → 自建工作流, a recurring reminder too): switch off or on, keep (pin), run now, back to its previous version, delete. */
  "workflow.change": { label: "管理工作流", risk: "internal", args: { workflowId: str(128),
    change: enumOf(["pause", "resume", "pin", "unpin", "run", "revert", "remove"]) } },
  /** An automation: run it now or delete it (pausing is `setting.change automation.status`). */
  "automation.change": { label: "管理自动化", risk: "internal", args: { automationId: str(128), change: enumOf(["run", "delete"]) } },
  /** A line renamed (label, ≤12 characters; "" keeps it), marked as a hard constraint or not, or archived. */
  "line.change": { label: "修改主线", risk: "internal", args: { lineId: str(64), label: str(12), hard: enumOf(["", "yes", "no"]), archive: { type: "boolean" } } },
  /** Something the system learned about the person (Settings → 个性化): removed so it no longer reaches any model, or a lapsed one restored. */
  "preference.change": { label: "管理已学到的偏好", risk: "internal", args: { preferenceId: str(64), change: enumOf(["remove", "restore"]) } },
  /** A credential or a destructive change (a password, a key, deleting the account): a link to the settings card where the person does it. */
  "settings.open": { label: "打开设置", risk: "internal", args: { section: enumOf(SETTINGS_SECTION_IDS), topic: str(60) } },
  // A record of money or health (docs/domain-lines.md): read from the person's line, a pasted text or an attached screenshot; the card
  // shows the numbers and nothing is written until the person confirms them.
  "record.add": { label: "记一笔", risk: "internal", args: { domain: enumOf(["wellness", "wealth"]),
    kind: enumOf(["income", "expense", "workout", "weight", "meal", "metric"]), value: { type: "number" }, unit: str(16), currency: str(8),
    category: str(40), note: str(800), at: day } },
  /**
   * An account balance or a position for the ledger's assets and liabilities (docs/ledger-wealth.md §6): 「招行储蓄现在 52000」「信用卡欠 3200」
   * 「长桥里 AAPL.US 加到 20 股」. A balance when `symbol` is ""; a position (quantity) when it is set. The account is matched by name and
   * created with `accountClass` and `currency` when new. Confirmed on the card, undoable; never a price, a target or advice.
   */
  "wealth.update": { label: "更新资产", risk: "internal", args: { account: str(60), accountClass: enumOf(["", ...ACCOUNT_CLASSES]), currency: str(3),
    balance: { type: "number" }, symbol: str(20), quantity: { type: "number" }, at: day } },
  /** 「后面都推 10 分钟」: today's plan from now on starts later; what the person started or locked stays. */
  "schedule.shift": { label: "整体顺延", risk: "internal", args: { minutes: { type: "number" } } },
  "event.create": { label: "加入日程", risk: "internal", args: {
    title: str(120), date: day, weekdays: { type: "array", maxItems: 7, items: { type: "integer", minimum: 0, maximum: 6 } },
    startTime: str(5), endTime: str(5), until: day, minutes: { type: "number" }, lineId: str(64), location: str(300) } },
  /** 「明天上午提醒我取快递」: something to be told at a moment, with no work in it — said in the bell (and on the phone) then. */
  "reminder.add": { label: "设提醒", risk: "internal", args: { text: str(800), date: day, time: str(5) } },
  /**
   * An outing, a trip, an errand, an appointment the assistant can prepare for (itinerary, a list, directions, opening hours): the
   * assistant does it by itself, and a departure reminder lists the checks before leaving. The event itself is a separate `event.create`.
   */
  "errand.prepare": { label: "交给助手准备", risk: "internal", args: { title: str(120), goal: str(1200), location: str(300), date: day, startTime: str(5),
    prepare: str(1200), checklist: { type: "array", maxItems: 8, items: str(60) }, lineId: str(64) } },
  /** Home and work address, travel time to one place (0 = online), the default travel time, and whether a map may estimate it. */
  "travel.set": { label: "设置通勤", risk: "internal", args: { home: str(200), work: str(200), place: str(200), minutes: { type: "number" },
    defaultMinutes: { type: "number" }, useMap: enumOf(["", "on", "off"]) } },
  /**
   * 「我每天能工作 10 小时，周日休息」: the whole weekly pattern, replaced. It used to have no action, so the same line became 「交给访谈」 plus an
   * all-day Sunday event and the plan stayed on 15 hours a week (2026-10-17 walkthrough, W-15).
   */
  "availability.set": { label: "修改可用时段", risk: "internal", args: {
    // `days` is a string ("1,2,3,4,5,6"; 0 = Sunday): an array here nests past the strict-mode depth limit.
    windows: { type: "array", maxItems: 21, items: object({ days: str(20), start: str(5), end: str(5), energy: enumOf(["low", "medium", "high"]) }) } } },
  "goal.add": { label: "新增长期目标", risk: "internal", args: { lineId: str(64), title: str(60) } },
  "milestone.draft": { label: "新建里程碑草稿", risk: "internal", args: { lineId: str(64), title: str(200), date: day, target: str(2000) } },
  // `domain` (docs/domain-lines.md): "" for an ordinary line, else 健康 / 财富 — at most one live line each.
  "line.add": { label: "新增主线", risk: "internal", args: { label: str(12), domain: enumOf(["", "wellness", "wealth"]) } },
  "profile.tell": { label: "交给访谈", risk: "internal", args: { text: str(8000), lineId: str(64) } },
  "workflow.request": { label: "建成自动化", risk: "internal", args: { text: str(4000), lineId: str(64), reminder: str(200), time: str(5),
    weekdays: { type: "array", maxItems: 7, items: { type: "integer", minimum: 0, maximum: 6 } } } },
  // A grown workflow that went wrong or should work differently: the assistant revises its own files (SKILL.md, scripts, manifest), runs
  // them where it has a shell, and the checked revision replaces the version in force (apps/worker/src/workflow-improver.ts).
  "workflow.fix": { label: "修工作流", risk: "internal", args: { workflowId: str(128), text: str(8000) } },
  "proposal.decide": { label: "处理任务提案", risk: "commitment", args: { workOrderId: str(128), decision: enumOf(["approve", "reject"]), reason: str(1200) } },
  "milestones.decide": { label: "处理里程碑草稿", risk: "commitment", args: { milestoneIds: { type: "array", maxItems: 20, items: str(128) },
    decision: enumOf(["approve", "reject"]) } },
  "agent_result.review": { label: "审阅助手成果", risk: "commitment", args: { taskId: str(128), decision: enumOf(["accepted", "rejected"]), note: str(1200) } },
  "importance.set": { label: "调整重要性", risk: "internal", args: { milestoneId: str(128), weight: { type: "number" } } },
  // Files dropped into the box (P3): what each one is decides what is proposed.
  "dates.read": { label: "读取文件中的日期", risk: "internal", args: { documentId: str(64), projectId: str(128) } },
  "material.file": { label: "归入项目", risk: "internal", args: { documentId: str(64), projectId: str(128) } },
  "material.attach": { label: "作为任务材料", risk: "internal", args: { documentId: str(64), workOrderId: str(128) } },
  "evidence.submit": { label: "提交为证据", risk: "commitment", args: { workOrderId: str(128), documentIds: { type: "array", maxItems: 6, items: str(64) }, note: str(1200) } },
  // Carried over from the old assistant (2026-10-10): a file it writes for a task, and a milestone template the person asked for.
  "material.save": { label: "保存为任务材料", risk: "internal", args: { workOrderId: str(128), fileName: str(80), content: str(60_000) } },
  "template.add": { label: "新增里程碑模板", risk: "internal", args: { lineId: str(64), kind: enumOf(["deliverable", "threshold", "validation", "recurring_cadence", "decision"]),
    titleHint: str(200), criteria: { type: "array", maxItems: 8, items: object({
      statement: str(1200), required: { type: "boolean" }, evidenceOf: enumOf(["output", "outcome"]), measure: enumOf(["count", "threshold", "artifact", "judgement"]),
      unit: str(40), number: { type: "number" }, comparator: enumOf(["gte", "lte", ""]), mustExist: str(800), rubric: str(1200), failsWhen: str(1200) }) } } }
} as const satisfies Record<string, { label: string; risk: ActionRisk; args: Record<string, Field> }>;

export type ActionId = keyof typeof ACTIONS;
export const ACTION_IDS = Object.keys(ACTIONS) as ActionId[];
export const isActionId = (value: unknown): value is ActionId => typeof value === "string" && value in ACTIONS;

type ArgsOf = {
  "task.create": { title: string; context: string; lineId: string; dueDate: string; milestoneId: string };
  "note.add": { text: string };
  "task.op": { workOrderId: string; type: TaskOpType; date: string; minutes: number; stepId: string; text: string; who: string; energy: "" | "low" | "medium" | "high";
    outcome: "" | "smooth" | "barely" | "gaps" };
  /** `note`: what the person said beside the choice that no field takes ("" when nothing); kept as the ask card's own note. */
  "ask.answer": { askId: string; optionId: string; fields: Array<{ id: string; value: string }>; note?: string };
  "ask.snooze": { askId: string; until: "tomorrow" | "week" };
  "undo": { opId: string };
  "energy.report": { level: "low" | "medium" | "high"; note: string };
  "sleep.report": { wakeDate: string; sleepTime: string; wakeTime: string };
  "block.outcome": { blockId: string; outcome: "done" | "partial" | "not_done" };
  "setting.change": { key: SettingKey; target: string; value: string };
  "design.change": { kind: "knob" | "skill"; id: string; value: string };
  "instructions.set": { text: string };
  "design.pause": { kind: "knob" | "skill"; id: string; change: "pause" | "resume" };
  "workflow.change": { workflowId: string; change: "pause" | "resume" | "pin" | "unpin" | "run" | "revert" | "remove" };
  "automation.change": { automationId: string; change: "run" | "delete" };
  "line.change": { lineId: string; label: string; hard: "" | "yes" | "no"; archive: boolean };
  "preference.change": { preferenceId: string; change: "remove" | "restore" };
  "settings.open": { section: SettingsSection; topic: string };
  "record.add": { domain: "wellness" | "wealth"; kind: "income" | "expense" | "workout" | "weight" | "meal" | "metric"; value: number; unit: string;
    currency: string; category: string; note: string; at: string };
  "wealth.update": { account: string; accountClass: "" | AccountClass; currency: string; balance: number; symbol: string; quantity: number; at: string };
  "event.create": { title: string; date: string; weekdays: number[]; startTime: string; endTime: string; until: string; minutes: number; lineId: string; location: string };
  "reminder.add": { text: string; date: string; time: string };
  "errand.prepare": { title: string; goal: string; location: string; date: string; startTime: string; prepare: string; checklist: string[]; lineId: string };
  "travel.set": { home: string; work: string; place: string; minutes: number; defaultMinutes: number; useMap: "" | "on" | "off" };
  "schedule.shift": { minutes: number };
  "availability.set": { windows: Array<{ days: string; start: string; end: string; energy: "low" | "medium" | "high" }> };
  "goal.add": { lineId: string; title: string };
  "milestone.draft": { lineId: string; title: string; date: string; target: string };
  "line.add": { label: string; domain: "" | "wellness" | "wealth" };
  /** `lineId`: that line's own interview (the person is on its card or page); "" = the whole interview. */
  "profile.tell": { text: string; lineId: string };
  "workflow.request": { text: string; lineId: string; reminder: string; time: string; weekdays: number[] };
  "workflow.fix": { workflowId: string; text: string };
  "proposal.decide": { workOrderId: string; decision: "approve" | "reject"; reason: string };
  "milestones.decide": { milestoneIds: string[]; decision: "approve" | "reject" };
  "agent_result.review": { taskId: string; decision: "accepted" | "rejected"; note: string };
  "importance.set": { milestoneId: string; weight: number };
  "dates.read": { documentId: string; projectId: string };
  "material.file": { documentId: string; projectId: string };
  "material.attach": { documentId: string; workOrderId: string };
  "evidence.submit": { workOrderId: string; documentIds: string[]; note: string };
  "material.save": { workOrderId: string; fileName: string; content: string };
  "template.add": { lineId: string; kind: "deliverable" | "threshold" | "validation" | "recurring_cadence" | "decision"; titleHint: string;
    criteria: TemplateCriterion[] };
};
/** One criterion of a proposed template, flat (one shape for every measure); `templateCriterion` turns it into a `SuccessCriterion`. */
export type TemplateCriterion = { statement: string; required: boolean; evidenceOf: "output" | "outcome"; measure: "count" | "threshold" | "artifact" | "judgement";
  unit: string; number: number; comparator: "gte" | "lte" | ""; mustExist: string; rubric: string; failsWhen: string };
export type ActionArgs<K extends ActionId> = ArgsOf[K];
export type ProposedAction = { [K in ActionId]: { action: K; summary: string; args: ArgsOf[K] } }[ActionId];

/** One option of a question back: its label, and which of the turn's candidate actions choosing it carries out ([] = say it as a reply). */
export type ClarifyOption = { label: string; actions: number[] };
export type ConciergeTurn = {
  /** What the person reads: an answer, or a line saying what the card below does. */
  reply: string;
  /** `low` sends the turn to the stronger model once (先快后准). */
  confidence: "high" | "low";
  /** Proposed actions. Those a clarify option names are candidates, carried out only if that option is chosen. */
  actions: ProposedAction[];
  /** One question back when the input could mean more than one thing; `question` "" when there is none. */
  clarify: { question: string; options: ClarifyOption[] };
  /** The message corrects the previous card (「不是作业 2，是作业 3」): that card's pending actions are withdrawn and the correction remembered. */
  corrects: boolean;
  /**
   * Indexes of `actions` the model called through `act` and `mayActDirectly` allowed: carried out as soon as the reply is shown, each
   * with 撤销. The rest wait on the card's button.
   */
  direct?: number[];
};

/** Actions one card holds at most; a message asking for more is answered with these and told to send the rest (W-228). */
export const CONCIERGE_MAX_ACTIONS = 8;
/** Screenshots of one message the model is shown at most; the rest are named as not read (W-228). */
export const CONCIERGE_MAX_IMAGES = 3;

export const CONCIERGE_SCHEMA = object({
  reply: str(12000),
  confidence: enumOf(["high", "low"]),
  corrects: { type: "boolean" },
  actions: { type: "array", maxItems: CONCIERGE_MAX_ACTIONS, items: { anyOf: ACTION_IDS.map((id) => object({
    action: enumOf([id]), summary: str(200), args: object(ACTIONS[id].args as Record<string, unknown>) })) } },
  clarify: object({ question: str(1200), options: { type: "array", maxItems: 4, items: object({ label: str(60),
    actions: { type: "array", maxItems: 8, items: { type: "integer", minimum: 0, maximum: 7 } } }) } })
});

/** What the turn may refer to, as the web knows it right now. */
export type ConciergeRefs = {
  tasks: Map<string, Set<string>>;            // open task id → its step ids
  asks: Map<string, Set<string>>;             // open ask id → its option ids
  ops: Set<string>; lines: Set<string>; milestones: Set<string>; draftMilestones: Set<string>; proposals: Set<string>; agentResults: Set<string>;
  /** `YYYY-MM-DD` in the person's zone; an event before it is refused. */
  today?: string;
  /** What the person typed this turn: a due day is checked against the weekday they named (「周四前」 is Thursday, W-192). */
  heard?: string;
  /** The person's files and projects, for the file actions. */
  documents?: Set<string>; projects?: Set<string>;
  /** What a setting may be about: the person's automations, mailboxes, and the week's plan blocks. */
  automations?: Set<string>; mailboxes?: Set<string>; blocks?: Set<string>;
  /** The person's grown workflows (Skill 库 → 自建工作流), for 修工作流. */
  workflows?: Set<string>;
  /** Entries set in 我的设计 (`knob:<id>` / `skill:<id>`), and what the system learned about the person, by id. */
  designEntries?: Set<string>; preferences?: Set<string>;
  /** The Skills a 「我的设计」 note may be written for. */
  designSkills?: Set<string>;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
/** 「每隔 1 小时」「每两个小时」「每半小时」「every 2 hours」: more often than once a day. */
export const EVERY_FEW_HOURS = /每隔?\s*[0-9一二两三四五六七八九十半]*\s*个?\s*(小时|钟头|分钟)|every\s*\d*\s*(hours?|minutes?)\b|\bhourly\b/i;
/** `availability.set`'s days ("1,2,3"; 0 = Sunday): the distinct weekdays in order, or [] when any part is not one. */
export function windowDays(text: string): number[] {
  const parts = text.split(/[,，\s]+/).filter(Boolean);
  if (!parts.length || parts.some((part) => !/^[0-6]$/.test(part))) return [];
  return [...new Set(parts.map(Number))].sort((a, b) => a - b);
}

/** Hours slept: a bedtime later on the clock than the waking time was the day before the waking day. */
export function sleepHours(args: { sleepTime: string; wakeTime: string }): number {
  const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
  const span = minutes(args.wakeTime) - minutes(args.sleepTime);
  return (span > 0 ? span : span + 24 * 60) / 60;
}

/** The task changes that report what already happened (as opposed to changing the plan). */
const REPORTED_TASK_OPS = new Set<TaskOpType>(["progress", "step_done", "complete", "note", "energy"]);
/**
 * Reports of facts that happened are written at once, undoable, with no confirmation (the owner's decision of 2026-10-30); only changes
 * to settings and to the plan wait for the person to confirm. A link to a settings card has nothing to confirm either.
 */
export function isImmediate(item: ProposedAction): boolean {
  switch (item.action) {
    case "sleep.report": case "block.outcome": case "record.add": case "energy.report": case "profile.tell": case "note.add": case "settings.open": return true;
    case "task.op": return REPORTED_TASK_OPS.has(item.args.type);
    default: return false;
  }
}

/* i18n-ignore-start: why an action cannot run, sent back to the model to repair against */
/**
 * A due day one day before the weekday the person said it is due by (W-192: 「周四前」 on Tuesday 11-03 became Wednesday 11-04): 「周X前」
 * means by the end of that day, so the due day is that weekday. "" when the day is not that mistake.
 */
export function dueBeforeWeekdayProblem(date: string, refs: Pick<ConciergeRefs, "heard" | "today">): string {
  if (!refs.heard || !refs.today || !DAY.test(date)) return "";
  const named = byWeekdayDays(refs.heard, refs.today);
  if (named.has(date)) return "";
  const next = new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return named.has(next) ? `本人说的「周X前」指截止在那一天当天（${next}），不是前一天 ${date}；dueDate 写 ${next}` : "";
}

/** Why one proposed action cannot be carried out, in words the model can repair against; "" when it can. */
export function actionProblem(item: ProposedAction, refs: ConciergeRefs): string {
  const a = item.args as Record<string, unknown>;
  const task = (id: unknown) => refs.tasks.has(String(id)) ? "" : `任务 id「${String(id)}」不在打开的任务里（用 find_tasks 查 id）`;
  switch (item.action) {
    case "task.create": {
      const args = item.args;
      if (!args.title.trim()) return "新建任务缺少标题";
      if (args.dueDate && !DAY.test(args.dueDate)) return "dueDate 须为 YYYY-MM-DD 或空";
      if (args.dueDate && dueBeforeWeekdayProblem(args.dueDate, refs)) return dueBeforeWeekdayProblem(args.dueDate, refs);
      if (args.lineId && !refs.lines.has(args.lineId)) return `主线 id「${args.lineId}」不存在`;
      if (args.milestoneId && !refs.milestones.has(args.milestoneId)) return `里程碑 id「${args.milestoneId}」不存在`;
      return "";
    }
    case "note.add": return String(a.text ?? "").trim() ? "" : "内容为空";
    case "workflow.request": return !String(a.text ?? "").trim() ? "内容为空"
      : String(a.reminder ?? "").trim() && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(a.time ?? "")) ? "提醒须有 HH:MM 的时间"
      // A plain reminder is once at a time of day; 「每隔 1 小时提醒」 set that way lost the hours (2026-11-04).
      : String(a.reminder ?? "").trim() && EVERY_FEW_HOURS.test(String(a.text ?? "")) ? "每隔几小时的提醒不是定时提醒：reminder 和 time 留空、weekdays 为 []，填 lineId，交给自动化设计" : item.args.lineId && !refs.lines.has(item.args.lineId) ? `主线 id「${item.args.lineId}」不存在`
      // A workflow is written in one line's way and used on that line only; with none named it used to land on the first line.
      : !String(a.reminder ?? "").trim() && !item.args.lineId ? "自动化须写明服务哪条主线（lineId）；看不出是哪条时用 clarify 列出主线让本人选" : "";
    case "workflow.fix": return !String(a.text ?? "").trim() ? "内容为空"
      : refs.workflows?.has(item.args.workflowId) ? "" : `工作流 id「${item.args.workflowId}」不存在（快照列出本人的工作流及其 id）`;
    case "profile.tell": return !String(a.text ?? "").trim() ? "内容为空" : item.args.lineId && !refs.lines.has(item.args.lineId) ? `主线 id「${item.args.lineId}」不存在` : "";
    case "task.op": {
      const args = item.args;
      const missing = task(args.workOrderId);
      if (missing) return missing;
      const steps = refs.tasks.get(args.workOrderId)!;
      switch (args.type) {
        case "due": return DAY.test(args.date) ? dueBeforeWeekdayProblem(args.date, refs) : "日期须为 YYYY-MM-DD";
        case "defer": return DAY.test(args.date) ? "" : "日期须为 YYYY-MM-DD";
        case "estimate": return Number.isFinite(args.minutes) && args.minutes >= 5 && args.minutes <= 480 && (!args.stepId || steps.has(args.stepId)) ? "" : "时长须在 5–480 分钟，stepId 须是该任务的步骤";
        case "step_done": return steps.has(args.stepId) ? "" : "stepId 须是该任务的步骤（用 get_task 查）";
        case "step_add": case "replan": case "note": case "progress": return args.text.trim() ? "" : "text 为空";
        case "waiting": return args.text.trim() && DAY.test(args.date) ? "" : "等待项需要 text 与日期";
        case "energy": return args.energy ? "" : "energy 须为 low/medium/high";
        case "complete": return Number.isFinite(args.minutes) && args.minutes >= 0 && args.minutes <= 960 ? "" : "minutes 须为 0–960（0 为没说）";
        default: return "";
      }
    }
    case "ask.answer": {
      const options = refs.asks.get(item.args.askId);
      if (!options) return `待决事项 id「${item.args.askId}」不存在（用 list_asks 查）`;
      return options.has(item.args.optionId) ? "" : `选项「${item.args.optionId}」不是该待决事项的选项（可选：${[...options].join("、")}）`;
    }
    case "ask.snooze": return refs.asks.has(item.args.askId) ? "" : `待决事项 id「${item.args.askId}」不存在`;
    case "undo": return refs.ops.has(item.args.opId) ? "" : `操作 id「${item.args.opId}」不在最近 24 小时的可撤销操作里`;
    case "energy.report": return "";
    case "sleep.report": {
      const args = item.args;
      if (!DAY.test(args.wakeDate) || !TIME.test(args.sleepTime) || !TIME.test(args.wakeTime)) return "wakeDate 须为 YYYY-MM-DD，sleepTime 与 wakeTime 须为 HH:MM";
      if (refs.today && args.wakeDate > refs.today) return `醒来日 ${args.wakeDate} 在今天（${refs.today}）之后`;
      return sleepHours(args) >= 0.5 && sleepHours(args) <= 16 ? "" : "睡眠时长须在 0.5–16 小时（入睡晚于醒来时视为前一天入睡）";
    }
    case "block.outcome": return refs.blocks?.has(item.args.blockId) ? "" : `时间块 id「${item.args.blockId}」不在今天的日程里（用 get_plan 查）`;
    case "setting.change": return settingProblem(item.args, { milestones: refs.milestones, tasks: new Set(refs.tasks.keys()), lines: refs.lines,
      ...(refs.automations ? { automations: refs.automations } : {}), ...(refs.mailboxes ? { mailboxes: refs.mailboxes } : {}), ...(refs.blocks ? { blocks: refs.blocks } : {}) });
    case "settings.open": return "";
    case "design.change": return designProblem(item.args, refs.designSkills ?? new Set());
    case "instructions.set": return instructionsProblem(item.args.text);
    case "design.pause": return refs.designEntries && !refs.designEntries.has(`${item.args.kind}:${item.args.id.replace(/^crossline:/, "")}`)
      ? `我的设计里没有 ${item.args.kind}「${item.args.id}」这一项（快照列出已设的阈值与指令）` : "";
    case "workflow.change": return refs.workflows?.has(item.args.workflowId) ? "" : `工作流 id「${item.args.workflowId}」不存在（快照列出本人的工作流及其 id）`;
    case "automation.change": return refs.automations?.has(item.args.automationId) ? "" : `自动化 id「${item.args.automationId}」不存在（用 list_settings 查）`;
    case "line.change": return !refs.lines.has(item.args.lineId) ? `主线 id「${item.args.lineId}」不存在`
      : !item.args.label.trim() && !item.args.hard && !item.args.archive ? "没有要改的：label、hard、archive 至少填一项" : "";
    case "preference.change": return refs.preferences && !refs.preferences.has(item.args.preferenceId) ? `偏好 id「${item.args.preferenceId}」不存在（用 list_settings 的 learned 查）` : "";
    // The same checks the store applies; an empty day is today.
    case "record.add": return recordProblem({ ...item.args, at: item.args.at || new Date().toISOString().slice(0, 10) });
    case "wealth.update": {
      const args = item.args;
      if (!args.account.trim()) return "缺少账户名（本人怎么叫它就怎么写）";
      if (refs.today && args.at && args.at > refs.today) return `日期 ${args.at} 在今天之后`;
      return wealthProblem(args.symbol.trim() ? { ...(args.accountClass ? { accountClass: args.accountClass } : {}), symbol: args.symbol.trim().toUpperCase(), quantity: args.quantity, at: args.at }
        : { accountClass: args.accountClass, currency: args.currency.toUpperCase(), balance: args.balance, at: args.at });
    }
    case "schedule.shift": return Number.isInteger(item.args.minutes) && item.args.minutes >= SHIFT_MINUTES.min && item.args.minutes <= SHIFT_MINUTES.max
      ? "" : `顺延分钟数须为 ${SHIFT_MINUTES.min}–${SHIFT_MINUTES.max} 的整数`;
    case "event.create": {
      const args = item.args;
      if (!args.title.trim()) return "日程缺少标题";
      const timed = TIME.test(args.startTime) && TIME.test(args.endTime) && args.endTime > args.startTime;
      if ((args.startTime || args.endTime) && !timed) return "起止时间须为 HH:MM 且结束晚于开始";
      if (args.weekdays.length) return timed && DAY.test(args.until) ? "" : "周期日程需要起止时间和 until 日期";
      if (!DAY.test(args.date)) return "一次性日程需要 date";
      return refs.today && args.date < refs.today ? `日期 ${args.date} 已过去（今天 ${refs.today}）；本周已过的星期几指下一个` : "";
    }
    case "reminder.add": {
      const args = item.args;
      if (!args.text.trim()) return "提醒内容为空";
      if (args.date && !DAY.test(args.date)) return "date 须为 YYYY-MM-DD 或空（今天）";
      if (args.time && !TIME.test(args.time)) return "time 须为 HH:MM 或空（上午 9 点）";
      return refs.today && args.date && args.date < refs.today ? `日期 ${args.date} 已过去（今天 ${refs.today}）` : "";
    }
    case "errand.prepare": {
      const args = item.args;
      if (!args.title.trim()) return "缺少事项名称";
      if (args.date && !DAY.test(args.date)) return "date 须为 YYYY-MM-DD 或空（今天）";
      if (args.startTime && !TIME.test(args.startTime)) return "startTime 须为 HH:MM 或空";
      if (args.lineId && !refs.lines.has(args.lineId)) return `主线 id「${args.lineId}」不存在（生活事务 lineId 留空）`;
      return refs.today && args.date && args.date < refs.today ? `日期 ${args.date} 已过去（今天 ${refs.today}）` : "";
    }
    case "travel.set": {
      const args = item.args;
      const minutesOk = (value: number) => Number.isFinite(value) && value >= 0 && value <= 240;
      if (!args.home.trim() && !args.work.trim() && !args.place.trim() && !args.defaultMinutes && !args.useMap) return "没有要设置的内容";
      if (args.place.trim() && !minutesOk(args.minutes)) return "某地的通勤分钟须为 0–240（0 表示线上）";
      return minutesOk(args.defaultMinutes) ? "" : "默认通勤分钟须为 0–240";
    }
    case "availability.set": {
      const windows = item.args.windows;
      if (!windows.length) return "需要至少一个时段（完整的新每周时段，不是改动的部分）";
      const bad = windows.find((window) => !windowDays(window.days).length || !TIME.test(window.start) || !TIME.test(window.end) || window.end <= window.start);
      return bad ? "每个时段需要 days（逗号分隔的 0–6，0 = 周日）和 HH:MM 起止时间，且结束晚于开始（跨午夜拆成两段）" : "";
    }
    case "goal.add": case "milestone.draft":
      if (!refs.lines.has(item.args.lineId)) return `主线 id「${item.args.lineId}」不存在`;
      if (!item.args.title.trim()) return "标题为空";
      return item.action === "milestone.draft" && item.args.date && !DAY.test(item.args.date) ? "date 须为 YYYY-MM-DD 或空" : "";
    case "line.add": return item.args.label.trim() || item.args.domain ? "" : "主线名为空";
    case "proposal.decide": return refs.proposals.has(item.args.workOrderId) ? "" : `「${item.args.workOrderId}」不是待批准的任务提案`;
    case "milestones.decide": {
      const unknown = item.args.milestoneIds.filter((id) => !refs.draftMilestones.has(id));
      return !item.args.milestoneIds.length ? "未指定里程碑草稿" : unknown.length ? `这些不是里程碑草稿：${unknown.join("、")}` : "";
    }
    case "agent_result.review": return refs.agentResults.has(item.args.taskId) ? "" : `「${item.args.taskId}」不是待审阅的助手成果`;
    case "importance.set": return refs.milestones.has(item.args.milestoneId) && item.args.weight >= 0 && item.args.weight <= 100 ? "" : "里程碑不存在或重要性不在 0–100";
    case "dates.read": case "material.file": {
      const doc = refs.documents?.has(item.args.documentId) ? "" : `文件 id「${item.args.documentId}」不存在（用 find_materials 查）`;
      if (doc) return doc;
      if (!item.args.projectId) return item.action === "material.file" ? "归入项目需要 projectId" : "";
      return refs.projects?.has(item.args.projectId) ? "" : `项目 id「${item.args.projectId}」不存在（见概况里的项目列表）`;
    }
    case "material.attach":
      return !refs.documents?.has(item.args.documentId) ? `文件 id「${item.args.documentId}」不存在` : task(item.args.workOrderId);
    case "evidence.submit": {
      const missing = item.args.documentIds.filter((id) => !refs.documents?.has(id));
      return !item.args.documentIds.length ? "没有指定文件" : missing.length ? `这些文件 id 不存在：${missing.join("、")}` : task(item.args.workOrderId);
    }
    case "material.save": {
      if (!/^[\w\u4e00-\u9fff][\w\u4e00-\u9fff .-]{0,78}\.(md|txt|csv|json|py|ts|js|m|r|sh|ps1|tex|html|css|ipynb)$/.test(item.args.fileName) || item.args.fileName.includes(".."))
        return "fileName 须是不含路径的文件名，扩展名为 md/txt/csv/json/py/ts/js/m/r/sh/ps1/tex/html/css/ipynb";
      return item.args.content.trim() ? task(item.args.workOrderId) : "内容为空";
    }
    case "template.add":
      if (!refs.lines.has(item.args.lineId)) return `主线 id「${item.args.lineId}」不存在`;
      if (!item.args.titleHint.trim() || !item.args.criteria.length) return "模板需要标题与至少一条标准";
      return item.args.criteria.every((criterion) => criterion.statement.trim()) ? "" : "每条标准都需要表述";
  }
}
/* i18n-ignore-end */

/**
 * Whether an action may be carried out the moment the reply is shown, without a button (the owner's decision of 2026-12-01): everything
 * the person can take back with 撤销 is done and told; what is a commitment (approving, accepting, handing in), deletes something, turns a
 * privacy consent, or rewrites the person's standing words to the system waits on the card. The model asks with `act`; this decides.
 */
export function mayActDirectly(item: ProposedAction): boolean {
  if (ACTIONS[item.action].risk === "commitment") return false;
  switch (item.action) {
    case "instructions.set": case "design.change": return false;
    case "setting.change": return !(SETTING_CATALOG[item.args.key] as SettingEntry | undefined)?.consent;
    case "automation.change": return item.args.change !== "delete";
    case "workflow.change": return item.args.change !== "remove";
    case "line.change": return !item.args.archive;
    default: return true;
  }
}

type ArgSpec = { type?: string; enum?: readonly string[]; maxLength?: number; maxItems?: number; items?: ArgSpec;
  properties?: Record<string, ArgSpec> };

/** One value filled to its spec: a missing one gets its empty value ("" / 0 / false / []), a wrong one is named in `problems`. */
// i18n-ignore-start: answers to the model
function fillArg(spec: ArgSpec, value: unknown, path: string, problems: string[]): unknown {
  const missing = value === undefined || value === null;
  if (spec.enum) {
    if (missing) { if (spec.enum.includes("")) return ""; problems.push(`${path} 缺少（可选：${spec.enum.join(" / ")}）`); return spec.enum[0]; }
    const text = String(value);
    if (!spec.enum.includes(text)) problems.push(`${path}「${text}」不是可选值（${spec.enum.filter(Boolean).join(" / ")}）`);
    return text;
  }
  switch (spec.type) {
    case "string": return missing ? "" : String(value).slice(0, spec.maxLength ?? 60_000);
    case "number": case "integer": {
      if (missing || value === "") return 0;
      const number = Number(value);
      if (!Number.isFinite(number)) { problems.push(`${path} 应为数字`); return 0; }
      return spec.type === "integer" ? Math.round(number) : number;
    }
    case "boolean": return value === true || value === "true";
    case "array": {
      if (missing) return [];
      if (!Array.isArray(value)) { problems.push(`${path} 应为列表`); return []; }
      return value.slice(0, spec.maxItems ?? 100).map((item, index) => spec.items ? fillArg(spec.items, item, `${path}[${index}]`, problems) : item);
    }
    case "object": {
      const raw = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
      if (!missing && raw !== value) problems.push(`${path} 应为对象`);
      const known = spec.properties ?? {};
      for (const key of Object.keys(raw)) if (!(key in known)) problems.push(`${path}.${key} 不是这个动作的字段（字段：${Object.keys(known).join("、")}）`);
      return Object.fromEntries(Object.entries(known).map(([key, sub]) => [key, fillArg(sub, raw[key], path ? `${path}.${key}` : key, problems)]));
    }
    default: return value;
  }
}
// i18n-ignore-end

/**
 * One `act` / `propose` call as an action of the registry: the args filled to the action's fields (fields left out are empty, so the
 * model writes only what it uses), or the problem in words the model fixes from — the tool answers with it at once, in the same turn.
 */
export function actionFromCall(raw: unknown): { item: ProposedAction; problem: "" } | { item?: undefined; problem: string } {
  const call = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  // i18n-ignore-start: answers to the model
  if (!isActionId(call.action)) return { problem: `没有名为「${String(call.action ?? "")}」的动作；用 action_help 查可用的动作` };
  const problems: string[] = [];
  const args = fillArg({ type: "object", properties: ACTIONS[call.action].args as Record<string, ArgSpec> }, call.args ?? {}, "", problems);
  if (problems.length) return { problem: `${call.action} 的字段有误：${problems.join("；")}（用 action_help 查这个动作的字段）` };
  // i18n-ignore-end
  return { item: { action: call.action, summary: String(call.summary ?? "").trim().slice(0, 200), args } as ProposedAction, problem: "" };
}

/** What one turn's tool calls collected: the actions in call order (each marked done at once or waiting), a question back, a correction. */
export type TurnCalls = { actions: Array<{ item: ProposedAction; direct: boolean }>; ask?: { question: string; options: string[] }; corrects: boolean };

/**
 * The turn as the web shows it: the model's prose is the reply; the actions are the ones its calls left (already checked one by one when
 * called); a question back is a card whose options send their label as the person's next line. A turn with nothing to show is refused.
 */
export function turnFromCalls(reply: unknown, calls: TurnCalls): ConciergeTurn {
  const text = typeof reply === "string" ? reply.trim() : "";
  if (!text && !calls.actions.length && !calls.ask?.question) throw new Error("CONCIERGE_EMPTY");
  const actions = calls.actions.slice(0, CONCIERGE_MAX_ACTIONS);
  return { reply: text, confidence: "high", actions: actions.map((entry) => entry.item), corrects: calls.corrects,
    direct: actions.flatMap((entry, index) => entry.direct ? [index] : []),
    clarify: calls.ask?.question ? { question: calls.ask.question, options: calls.ask.options.slice(0, 4).map((label) => ({ label, actions: [] })) } : { question: "", options: [] } };
}

/** The candidate actions a clarify option names are not shown as cards of their own: they run only when that option is chosen. */
export function cardActionIndexes(turn: ConciergeTurn): number[] {
  const candidates = new Set(turn.clarify.options.flatMap((option) => option.actions));
  return turn.actions.map((_, index) => index).filter((index) => !candidates.has(index));
}

/** A flat template criterion as the stored shape, or undefined when its measure lacks what that kind needs. */
export function templateCriterion(raw: TemplateCriterion, index: number): import("./index").SuccessCriterion | undefined {
  const base = { id: `c${index + 1}`, statement: raw.statement.trim(), required: raw.required, evidenceOf: raw.evidenceOf };
  switch (raw.measure) {
    case "count": return raw.unit && raw.number > 0 ? { ...base, measure: { kind: "count", unit: raw.unit, atLeast: raw.number } } : undefined;
    case "threshold": return raw.unit && (raw.comparator === "gte" || raw.comparator === "lte")
      ? { ...base, measure: { kind: "threshold", unit: raw.unit, comparator: raw.comparator, value: raw.number } } : undefined;
    case "artifact": return raw.mustExist ? { ...base, measure: { kind: "artifact", mustExist: raw.mustExist } } : undefined;
    case "judgement": return raw.rubric && raw.failsWhen ? { ...base, measure: { kind: "judgement", rubric: raw.rubric, failsWhen: raw.failsWhen } } : undefined;
  }
}

/** The words on the card for one action: its verb (in the person's language) and the model's one-line summary. */
export const actionLabel = (item: ProposedAction, locale?: Locale): string => tFor(locale)(ACTIONS[item.action].label);

/**
 * What the web knows right now, handed to the worker with each turn (docs/one-input.md §3.2). Only the short `snapshot` goes into the
 * prompt; the model reads the rest through the lookup tools, so a turn stays small however much the account holds, and every lookup
 * sees the state of the moment the person pressed send.
 */
export type ConciergePack = {
  now: string; today: string; timeZone: string;
  /** `stepId`: on a task, the step the person is looking at (a picked block on Today's day panel); absent, the first open step. */
  page: { kind: string; entityId: string; title: string; stepId?: string };
  /** `description` is the interview's reading of the line (`lines.profiles`), "" before one exists. */
  lines: Array<{ id: string; label: string; goals: string[]; hard: boolean; description: string; domain?: string }>;
  tasks: Array<{ id: string; title: string; line: string; project: string; state: string; dueDate: string; notBefore: string; usualMinutes: number;
    nextBlock: string;
    /** Why it has no time on the calendar this week, in the plan page's words (「在等：…」「已过截止日…」); absent when it has. */
    unplaced?: string;
    /** `asksPersonForMaterial`: a step that waits for material only the person has (a file to upload, or 「没有」). */
    steps: Array<{ id: string; title: string; status: string; minutes: number; executor: string; asksPersonForMaterial?: boolean }> }>;
  proposals: Array<{ id: string; title: string; line: string }>;
  milestones: Array<{ id: string; title: string; line: string; status: string; deadline: string; weight: number }>;
  asks: Array<{ id: string; kind: string; title: string; why: string; urgency: string;
    options: Array<{ id: string; label: string; fields: Array<{ id: string; label: string; required: boolean }> }> }>;
  /** `id`: the block's own id (`scheduled:…`), for `block.outcome` and the block settings. */
  plan: Array<{ day: string; start: string; end: string; title: string; kind: string; id?: string }>;
  /** Per day of the next seven: the person's available hours minus fixed arrangements (what work can use), and what work already holds. */
  capacity: Array<{ day: string; availableMinutes: number; scheduledMinutes: number }>;
  /** The weekly pattern the plan uses, one band per item (「周一 周二 09:00–12:00 高」), so `availability.set` can change part of it. */
  weeklyPattern?: string[];
  ops: Array<{ id: string; label: string; at: string }>;
  agentResults: Array<{ taskId: string; title: string; summary: string }>;
  materials: Array<{ id: string; fileName: string; project: string }>;
  /** The person's projects (courses, papers, accounts), by line. */
  projects: Array<{ id: string; name: string; line: string }>;
  facts: string[];
  /** The person's standing preferences and their earlier corrections of how the box read them, newest and weightiest first. */
  preferences: string[];
  energy: { level: string; at: string } | null;
  forecast: Array<{ milestoneId: string; title: string; deadline: string; usualFinish: string; cautiousFinish: string; atRisk: boolean }>;
  /** The person's automations (what runs by itself) and how many mailboxes are connected (docs/personal-agent.md). */
  automations?: Array<{ name: string; trigger: string; status: string; lineId?: string; id?: string }>;
  mailboxes?: number;
  /** The person's grown workflows by id, with how their last run ended. */
  workflows?: Array<{ id: string; summary: string; status: string; lastRun: string }>;
  /** The connected mailboxes by id, with their two switches. */
  mailAccounts?: Array<{ id: string; address: string; triage: boolean; bookkeeping: boolean }>;
  /** Every setting of the catalog that has one value per account, with its current value (`list_settings`). */
  settings?: Array<{ key: string; current: string }>;
  /**
   * Getting around (docs/one-input.md 「生活与日程」): whether a home and a work or school address are set (a map then estimates travel),
   * the default travel minutes, the places whose minutes the person gave, and the reminders still to be said.
   */
  life?: { home: boolean; work: boolean; defaultMinutes: number; places: string[]; reminders: string[] };
  /** 「我的设计」: what may be changed and what is set now (one line), and the Skills a note may be written for. */
  design?: string; designSkills?: string[];
  /** Entries set in 我的设计, as `knob:<id>` / `skill:<id>` (for `design.pause`). */
  designEntries?: string[];
  /** What the system learned about the person (Settings → 个性化), with ids, for `preference.change`; `lapsed` ones can be restored. */
  learned?: Array<{ id: string; text: string; lapsed: boolean }>;
  /** 「给 Crossline 的话」: the version in force and the earlier ones, newest first (`get_instructions`). */
  instructions?: { version: number; text: string; versions: Array<{ version: number; at: string; text: string; revertOf?: number }> };
  /** The person's current note per Skill (「我的设计」) with its earlier versions, newest first (`find_system_part`). */
  /** Each Skill's short name (`SKILL_NEEDS` labels), passed in: provider-conformance imports this module, so it is not imported here. */
  designLabels?: Record<string, string>;
  designNotes?: Array<{ id: string; text: string; paused: boolean; history: Array<{ at: string; text: string }> }>;
};

export function conciergeRefs(pack: ConciergePack): ConciergeRefs {
  return {
    tasks: new Map(pack.tasks.map((task) => [task.id, new Set(task.steps.map((step) => step.id))])),
    asks: new Map(pack.asks.map((ask) => [ask.id, new Set(ask.options.map((option) => option.id))])),
    ops: new Set(pack.ops.map((op) => op.id)), lines: new Set(pack.lines.map((line) => line.id)),
    milestones: new Set(pack.milestones.map((item) => item.id)), draftMilestones: new Set(pack.milestones.filter((item) => item.status === "draft").map((item) => item.id)),
    proposals: new Set(pack.proposals.map((item) => item.id)), agentResults: new Set(pack.agentResults.map((item) => item.taskId)), today: pack.today,
    documents: new Set(pack.materials.map((item) => item.id)), projects: new Set(pack.projects.map((item) => item.id)),
    automations: new Set((pack.automations ?? []).flatMap((item) => item.id ? [item.id] : [])), mailboxes: new Set((pack.mailAccounts ?? []).map((item) => item.id)),
    workflows: new Set((pack.workflows ?? []).map((item) => item.id)),
    blocks: new Set(pack.plan.flatMap((block) => block.id ? [block.id] : [])), designSkills: new Set(pack.designSkills ?? []),
    ...(pack.designEntries ? { designEntries: new Set(pack.designEntries) } : {}),
    ...(pack.learned ? { preferences: new Set(pack.learned.map((item) => item.id)) } : {})
  };
}

/* i18n-ignore-start: the lookups' descriptions and answers are read by the model */
const QUERY = { type: "object", properties: { query: { type: "string", description: "关键词（标题、课程、项目或主线）；空字符串列出全部" } }, required: ["query"], additionalProperties: false };
const ID = { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false };
const NONE = { type: "object", properties: {}, additionalProperties: false };
/** `act` / `propose`: one action of the registry. `args` holds only the fields used; the rest are filled empty (`actionFromCall`). */
const ACT_INPUT = { type: "object", properties: {
  action: { type: "string", enum: ACTION_IDS },
  summary: { type: "string", description: "一行：对象与变化（「ECE 555 作业 2 截止改为 10/16 周五」）" },
  args: { type: "object", description: "这个动作的字段（字段名与取值用 action_help 查）；没用到的可以省略" } },
  required: ["action", "summary", "args"], additionalProperties: false };

/** The lookups (read-only). `read_material` is answered by the worker from the stored file text; the rest from the pack. */
export const CONCIERGE_TOOL_SPECS = [
  { name: "find_tasks", description: "按关键词查打开的任务（含待批准提案）：id、标题、主线、项目、状态、截止、下一个时段；没排进日历的写明原因（unplaced）", inputSchema: QUERY },
  { name: "get_task", description: "一个任务的详情：步骤（id、标题、状态、时长、执行者；asksPersonForMaterial 为在等本人提供的材料）、截止、最早开始、没排进日历的原因（unplaced）", inputSchema: ID },
  { name: "find_milestones", description: "按关键词查里程碑：id、标题、主线、状态（draft 为草稿）、截止、重要性", inputSchema: QUERY },
  { name: "list_asks", description: "所有待决事项：id、标题、原因、紧急程度、选项 id 与需要填写的字段", inputSchema: NONE },
  { name: "get_plan", description: "未来 7 天的日程与排程块（日期、起止、标题、类型），以及每天的可用分钟（可用时段扣除固定安排）与已排任务分钟", inputSchema: { type: "object",
    properties: { day: { type: "string", description: "YYYY-MM-DD；空字符串为全部 7 天" } }, required: ["day"], additionalProperties: false } },
  { name: "list_recent_ops", description: "最近 24 小时本人的可撤销操作：id、标签、时间，最新在前", inputSchema: NONE },
  { name: "list_agent_results", description: "等待本人审阅的助手成果：taskId、标题、摘要", inputSchema: NONE },
  { name: "get_forecast", description: "已批准里程碑的完成预测：通常与保守完成日、是否有风险", inputSchema: NONE },
  { name: "find_materials", description: "按关键词查已上传的文件：id、文件名、项目", inputSchema: QUERY },
  { name: "list_projects", description: "本人的项目（课程、论文、账户等）：id、名称、主线", inputSchema: NONE },
  { name: "read_material", description: "读一个文件的文本（从 offset 起约 6000 字）", inputSchema: { type: "object",
    properties: { id: { type: "string" }, offset: { type: "integer" } }, required: ["id", "offset"], additionalProperties: false } },
  { name: "get_profile_facts", description: "本人确认过的情况（背景、课程评分、目标等），按关键词筛选", inputSchema: QUERY },
  { name: "find_system_part", description: "改系统某一部分怎么做事时先查：按关键词（中文或英文：访谈、步骤、任务、日历、邮件、订正、语气…）找负责这件事的环节，返回 id、名称、它负责什么、本人现有指令与历次版本；没有匹配时列出全部环节。改它用 design.change kind=skill id=该环节 id", inputSchema: QUERY },
  { name: "get_instructions", description: "「给 Crossline 的话」：现行版本号与全文，以及历次版本（版本号、时间、全文；revertOf 为恢复自哪一版），最新在前", inputSchema: NONE },
  { name: "list_settings", description: "可用 setting.change 修改的全部设置：键名、名称、针对的对象、可选值、是否隐私同意，以及当前值；另列自动化、邮箱、工作流的 id，以及系统学到的偏好（learned：id、内容、是否已失效）", inputSchema: NONE },
  { name: "ledger_query", description: "查总账：某月（YYYY-MM，空为本月）按分类、商户、账户、种类（expense 支出含退款冲减 / income / refund）筛选的已记账合计（按币种）与最多 30 笔明细。回答花了多少钱只用它的数字",
    inputSchema: { type: "object", properties: { month: { type: "string" }, category: { type: "string" }, merchant: { type: "string" }, account: { type: "string" }, kind: { type: "string" } },
      required: ["month", "category", "merchant", "account", "kind"], additionalProperties: false } },
  { name: "settings_overview", description: "设置总览（/setup 逐项过设置时用）：每个整账号设置的键名、名称、它管什么、可选值、当前值、所在设置分区，以及是否隐私同意；密码、密钥、登录不在其中，那些只给 settings.open",
    inputSchema: NONE },
  { name: "action_help", description: "一个动作怎么填：它做什么、每个字段的含义与可选值。第一次用某个动作前先查", inputSchema: { type: "object",
    properties: { action: { type: "string", enum: ACTION_IDS } }, required: ["action"], additionalProperties: false } },
  { name: "act", description: "直接做一件可以撤销的事（记录、改计划、加日程、建任务、改普通设置…）：回复显示时立刻执行，本人看到「已执行 · 撤销」。系统判定不能直接做的（批准/验收/提交、删除、隐私同意、改「给 Crossline 的话」与规则）会自动改为等本人按按钮。字段有误时返回原因，改正后再调用",
    inputSchema: ACT_INPUT },
  { name: "propose", description: "提出一件等本人按按钮才执行的事：对外或不可撤销的、本人的决定（批准、验收、提交证据）、隐私同意、改「给 Crossline 的话」与规则，以及你没把握、想让本人先看一眼的。卡片显示在回复下方",
    inputSchema: ACT_INPUT },
  { name: "ask_person", description: "问本人一个只有本人知道、且决定接下来怎么做的问题，附 2–4 个具体选项（本人点选项就等于回答，也可以直接打字）。问完就结束这一轮，等回答",
    inputSchema: { type: "object", properties: { question: { type: "string" }, options: { type: "array", maxItems: 4, items: { type: "string" } } },
      required: ["question", "options"], additionalProperties: false } },
  { name: "corrects_previous", description: "本人这句话是在更正你上一轮的理解（「不是作业 2，是作业 3」）：撤回上一张卡里还没执行的项，并记住这次更正。随后照更正后的意思重新做", inputSchema: NONE },
  { name: "mail_search", description: "搜本人已接入的邮箱（只读）：最新在前，发件人、主题、日期与开头几行。没接入邮箱时会说明", inputSchema: { type: "object",
    properties: { text: { type: "string", description: "主题或正文里的词" }, from: { type: "string", description: "发件人地址或名字的一部分" }, sinceDays: { type: "integer" } },
    required: ["text", "from", "sinceDays"], additionalProperties: false } },
  { name: "mail_read", description: "读一封邮件全文（只读，不会标为已读）", inputSchema: ID }
] as const;

/**
 * Which part of Crossline owns a behaviour (the owner, 2026-11-18: 「确保用户可以通过和小帮手对话修改系统对应部分的提示词，做好 routing」):
 * every Skill a note can go to, with its label, what it does (its SKILL.md description) and the person's note on it. A query that matches
 * nothing lists them all, so the model still routes by reading (a Chinese wish against an English description).
 */
function systemParts(pack: ConciergePack, query: string) {
  const ids = pack.designSkills?.length ? pack.designSkills : Object.keys(SKILL_CATALOGUE);
  const parts = ids.map((id) => {
    const note = pack.designNotes?.find((item) => item.id === id);
    return { id, label: pack.designLabels?.[id] ?? id, does: (SKILL_CATALOGUE[id] ?? "").slice(0, 320),
      ...(note ? { note: note.text, paused: note.paused, history: note.history.slice(0, 5) } : {}) };
  });
  const hit = parts.filter((part) => matches(query, part.id, part.label, part.does, part.note ?? ""));
  return hit.length ? hit : parts.map(({ history: _history, ...part }) => ({ ...part, does: part.does.slice(0, 200) }));
}

const matches = (query: string, ...texts: string[]) => {
  const q = query.trim().toLowerCase();
  return !q || texts.some((text) => text.toLowerCase().includes(q)) || q.split(/\s+/).every((word) => texts.some((text) => text.toLowerCase().includes(word)));
};

/**
 * The settings walk of `/setup` (the owner's complaint 14, 2026-12-01): every one-value-per-account setting with what it governs, its
 * choices and its value now, grouped by the settings section it lives in. Credentials and sign-ins are not settings here: only a link.
 */
export function settingsOverview(pack: ConciergePack): Array<{ key: string; label: string; does: string; values: string; current: string; section: string; consent?: true }> {
  const current = new Map((pack.settings ?? []).map((item) => [item.key, item.current]));
  return SETTING_KEYS.filter((key) => !SETTING_CATALOG[key].target).map((key) => {
    const entry: SettingEntry = SETTING_CATALOG[key];
    const spec = entry.value;
    const values = spec.type === "enum" ? Object.entries(spec.values).map(([value, label]) => `${value}=${label}`).join(" / ")
      : spec.type === "number" ? `${spec.min}–${spec.max} ${spec.unit}` : spec.type;
    return { key, label: entry.label, does: entry.consequence, values, current: current.get(key) ?? "", section: entry.section, ...(entry.consent ? { consent: true as const } : {}) };
  });
}

/** Answers one lookup from the pack, as compact JSON. `read_material` is not answered here (the caller has the file text). */
export function answerFromPack(pack: ConciergePack, name: string, args: Record<string, unknown>): string {
  const query = String(args.query ?? "");
  const id = String(args.id ?? "");
  const json = (value: unknown) => JSON.stringify(value);
  switch (name) {
    case "find_tasks": return json([...pack.tasks.map(({ steps: _steps, ...task }) => task), ...pack.proposals.map((item) => ({ ...item, project: "", state: "awaiting_plan_approval" }))]
      .filter((task) => matches(query, task.title, task.line, task.project)).slice(0, 30));
    case "get_task": { const task = pack.tasks.find((item) => item.id === id); return task ? json(task) : `没有 id 为 ${id} 的打开任务`; }
    case "find_milestones": return json(pack.milestones.filter((item) => matches(query, item.title, item.line)).slice(0, 30));
    case "list_asks": return json(pack.asks);
    case "get_plan": return json({ blocks: pack.plan.filter((block) => !args.day || block.day === args.day),
      capacity: pack.capacity.filter((day) => !args.day || day.day === args.day) });
    case "list_recent_ops": return json(pack.ops);
    case "list_agent_results": return json(pack.agentResults);
    case "get_forecast": return json(pack.forecast);
    case "find_materials": return json(pack.materials.filter((item) => matches(query, item.fileName, item.project)).slice(0, 30));
    case "list_projects": return json(pack.projects);
    case "get_profile_facts": return json(pack.facts.filter((fact) => matches(query, fact)).slice(0, 40));
    case "get_instructions": return json(pack.instructions ?? { version: 0, text: "", versions: [] });
    case "find_system_part": return json(systemParts(pack, query));
    case "settings_overview": return json(settingsOverview(pack));
    case "action_help": return isActionId(args.action) ? json({ action: args.action, does: ACTION_DOCS[args.action],
      fields: ACTIONS[args.action].args, ...(mayActDirectly({ action: args.action, summary: "", args: {} } as ProposedAction) ? {} : { needs: "propose（本人按按钮）" }) })
      : `没有名为 ${String(args.action ?? "")} 的动作；可用：${ACTION_IDS.join("、")}`;
    case "list_settings": return json({ catalog: settingCatalogLines(), current: pack.settings ?? [], mailboxes: pack.mailAccounts ?? [],
      automations: (pack.automations ?? []).map(({ id, name, status }) => ({ id, name, status })), workflows: pack.workflows ?? [], learned: pack.learned ?? [] });
    default: return `没有名为 ${name} 的查询`;
  }
}
/* i18n-ignore-end */
