import { ASK_QUADRANTS, askQuadrant, type Ask, type AskKind, type AskQuadrant } from "@crossline/core";
import { tFor, type Locale } from "../../lib/i18n";
import { shortDate } from "../task/format";

/**
 * What the 待确认 page and Today's stack need to say about an ask beyond what the ask itself carries: what happens once it is
 * answered, what happens if nobody answers, and where the thing it is about can be opened. Pure, so the card can be tested without a
 * browser and the wording stays in one place.
 */

/** Per kind, the effect of an answer and of silence, in the app's own terms (read off `lib/asks.ts`'s handlers). Chinese keys, translated on the way out. */
const OUTCOMES: Record<AskKind, { answered: string; unanswered: string }> = {
  backplan_input: { answered: "重新倒推该里程碑的步骤，或撤回尚未开始的自动步骤。", unanswered: "该里程碑没有新的自动步骤，排程只含已有工作。" },
  waiting_due: { answered: "到了：依赖它的工作排进日历；推迟：到新日期再问。", unanswered: "依赖它的工作继续留在日历之外。" },
  capture_blocked: { answered: "按补充的说明重新分析，生成任务提案。", unanswered: "这条收集保持未分析，不进入排程。" },
  materials_blocked: { answered: "重新准备材料，或不等材料直接开始。", unanswered: "任务停在准备材料阶段，不会开始。" },
  gate_insufficient: { answered: "重新排上补做，补交后重新判定。", unanswered: "任务保持未通过，不计入里程碑进度。" },
  gate_failed: { answered: "重新运行验收判定。", unanswered: "已提交的证据保持待判定。" },
  acceptance_gap: { answered: "按回答结束、补做或记进偏好。", unanswered: "任务按已完成算，缺口留在记录里。" },
  milestone_risk: { answered: "按所选方式调整时间、截止或标准；接受风险后 7 天内不再问。", unanswered: "排程不变，预测完成日仍贴近或晚于截止。" },
  agent_blocked: { answered: "任务转为本人处理，或带着补充的信息重试。", unanswered: "助手的这部分工作保持中断。" },
  calendar_publish_failed: { answered: "重新写入 Crossline 日历。", unanswered: "Crossline 日历停在上次写入的排程。" },
  calendar_sync_failed: { answered: "在设置中恢复日历连接。", unanswered: "排程继续使用最后一次读到的日程。" },
  codex_signed_out: { answered: "重新登录后，后台分析与准备恢复。", unanswered: "需要模型的后台工作保持暂停。" },
  ledger_duplicate: { answered: "按两笔计入，或在总账里逐笔合并。", unanswered: "一周后按两笔计入汇总。" },
  replica_conflict: { answered: "按现在的状态再做一次，或丢掉这条。", unanswered: "离线时的这条操作一直不做，现在的状态不变。" },
  wealth_balances: { answered: "填的余额记为今天的数，净值曲线与构成随之更新。", unanswered: "净值按各账户上次的余额计算，并标出多久没更新。" },
  missed_block: { answered: "按所选方式顺延、改期、补记或归档。", unanswered: "已按顺延处理，截止前的余量可能变小。" },
  source_project: { answered: "文件归入所选项目，其中的日程与截止带上项目名。", unanswered: "文件中的日程保持无项目名。" },
  calendar_line_unclear: { answered: "该日程按所选主线着色，同名日程相同。", unanswered: "该日程保持无色。" },
  interview_open: { answered: "回到访谈继续下一轮。", unanswered: "长期目标与里程碑草稿按现有信息设计。" },
  interview_question: { answered: "本轮问题答完后一并交给访谈，进入下一轮。", unanswered: "访谈停在本轮，下一轮不会开始。" },
  event_merge: { answered: "合并后只显示一个，以后每次同样重叠都按合并处理；选不合并则不再问。", unanswered: "两个都留在日历上，显示为时间冲突。" },
  event_propose: { answered: "写入 Crossline 日历，提前 10 分钟提醒。", unanswered: "日历中不出现该日程；排程照样避开这段时间。" },
  mail_event: { answered: "去：记为固定日程，排程避开这段时间，并写入已开启的日历；不去：不再提起。", unanswered: "不写入日历，排程也不为它留时间。" },
  exam_time: { answered: "按这个时间成为固定日程，排程避开这段时间。", unanswered: "那天只列为全天提醒，不当任务排。" },
  step_question: { answered: "任务的步骤按回答重新安排。", unanswered: "步骤保持现有安排。" },
  skill_question: { answered: "回答记为本人确认的事实；问的工作若要等它，会按回答重做。", unanswered: "按卡片上写的假设继续，之后不会重复问。" },
  relation_check: { answered: "记录这条飞轮关系是否兑现，计入兑现率。", unanswered: "这条关系的兑现情况不计入。" },
  background_paused: { answered: "查看额度；恢复后自动补上，排程与提醒一直照常。", unanswered: "排程、日历与提醒照常；分析与拆步骤等额度恢复后自动补上。" },
  locked_conflict: { answered: "挪开锁定块，或保留两件事的重叠。", unanswered: "锁定块与新日程继续重叠。" },
  outcome_check: { answered: "完成情况或结果记入任务与里程碑进度；说了出结果的日期就到那天再问。", unanswered: "任务保持已验收，完成情况不计入里程碑进度。" },
  progress_check: { answered: "这一步的进度按回答记下，排程按剩下的部分安排。", unanswered: "进度保持原样，不影响别的事。" },
  milestone_risk_review: { answered: "接受则它的任务提前 1–2 天排完；也可调整截止或降低标准。", unanswered: "排程不变，不为这项风险提前。" },
  prep_question: { answered: "助手按回答把这项准备做完，结果放进要用它的任务的「已备好」。", unanswered: "这项准备不开始；要用它的任务照常排，开始时材料可能不全。" },
  travel_minutes: { answered: "日程前后按这个时间留出路上时间，同一地点不再问。", unanswered: "按 30 分钟留出路上时间。" },
  interview_settings: { answered: "这些设置按访谈中说的生效，之后可在设置页改。", unanswered: "设置保持现状。" },
  milestone_overdue: { answered: "补做则截止不变、剩下的工作照常排；改日期则按新截止排；放弃则里程碑和未开始的任务归档。", unanswered: "截止停在已过的日期，剩下的工作按已过期排。" },
  overdue_task: { answered: "给了日期就按它重新排；不能补交则任务归档，可从已归档恢复。", unanswered: "截止停在已过的日期，这个任务不再排进日程。" },
  risk_digest: { answered: "审查过的里程碑，任务提前 1–2 天排完；这周不再提醒，风险变高时再说。", unanswered: "排程不变；下周汇总再列一次。" },
  weekly_commit: { answered: "推的从下周一起排，砍的归档（可恢复），一次撤销可全部恢复。", unanswered: "排程照旧，本周的工作可能排不完。" },
  opportunity_offer: { answered: "报名进代填队列；申请或加入计划写一个已批准的里程碑并倒推准备；少来按原因调整，周报里可撤销；不要记成偏好。", unanswered: "截止前留在这里，过了截止自动消失。" },
  gate_check: { answered: "判断记为对或改成所选，周回顾计入推翻次数；停放的里程碑按所选开、继续停或归档。", unanswered: "判断保持原样，只作记录，不改任务状态。" },
  opportunity_result: { answered: "结果记到找到它的监视项上，监视项的产出按结果算。", unanswered: "四个月后不再问。" },
  opportunity_apply_ready: { answered: "代填打开报名网站填好，停在提交前等本人提交；自己去交则不再问。", unanswered: "不代填，截止前留在这里。" }
};

/** What an answer does and what silence does. An option's own detail is preferred over the kind's sentence when it is the recommended one. */
export function askOutcome(ask: Pick<Ask, "kind" | "options">, locale?: Locale): { answered: string; unanswered: string } {
  const t = tFor(locale);
  // News and papers (offered with 有用) have no deadline: unread, they leave the weekly review after three weeks (READING_SHOWN_DAYS).
  const reading = ask.kind === "opportunity_offer" && ask.options.some((option) => option.id === "useful");
  const fallback = reading ? { answered: OUTCOMES.opportunity_offer.answered, unanswered: "留在周复盘，三周没看自动消失。" }
    : OUTCOMES[ask.kind] ?? { answered: "按所选处理。", unanswered: "相关工作保持现状。" };
  const recommended = ask.options.find((option) => option.recommended && !option.href && option.detail);
  // The option's label and detail were written by the server in the page's language; only the frame is said here.
  return { answered: recommended ? t("推荐「{{label}}」：{{detail}}", { label: recommended.label, detail: recommended.detail }) : t(fallback.answered),
    unanswered: t(fallback.unanswered) };
}

export type AskSource = { label: string; href: string };

const WORK_ORDER_KINDS = new Set<AskKind>(["materials_blocked", "gate_insufficient", "gate_failed", "acceptance_gap", "missed_block", "locked_conflict", "step_question"]);
const MILESTONE_KINDS = new Set<AskKind>(["backplan_input", "milestone_risk", "milestone_risk_review", "milestone_overdue"]);

/**
 * The first 「…」 or 《…》 in a title — or, in an English title, the first “…” or "…" — the name of the thing the ask is about. Titles are
 * written by `lib/asks.ts` in the page's language and quote the names in them.
 */
export function quotedName(title: string): string | undefined {
  return /[「《][^」》]+[」》]|“[^”]+”|"[^"]+"/.exec(title)?.[0];
}

/**
 * Where the thing an ask is about can be opened: the task, the milestone, the file, the interview. An option that already links to the
 * same page is not repeated, and the preview's own link is left to the preview.
 */
export function askSources(ask: Pick<Ask, "kind" | "entityId" | "title" | "options" | "preview">, locale?: Locale): AskSource[] {
  const t = tFor(locale);
  const quoted = quotedName(ask.title);
  // 「任务「X」」 / "Task “X”": the name follows the word, with a space in English.
  const named = (word: string) => quoted ? `${t(word)}${locale === "en" ? " " : ""}${quoted}` : t(word);
  const id = encodeURIComponent(ask.entityId);
  const sources: AskSource[] = [];
  if (WORK_ORDER_KINDS.has(ask.kind)) sources.push({ label: ask.kind === "step_question" ? t("任务") : named("任务"), href: `/workbench/${id}` });
  // A folded card (`entityId: "batch"`, several milestones) has no one milestone to open; its preview links the page.
  if (MILESTONE_KINDS.has(ask.kind) && ask.entityId !== "batch") sources.push({ label: named("里程碑"), href: `/milestones?open=${id}` });
  if (ask.kind === "source_project") sources.push({ label: named("文件"), href: `/api/source-documents/${id}/file` });
  if (ask.kind === "capture_blocked") sources.push({ label: t("收集"), href: "/workbench" });
  if (ask.kind === "interview_question") sources.push({ label: t("访谈"), href: "/onboarding" });
  if (ask.kind === "relation_check") sources.push({ label: t("飞轮关系"), href: "/milestones" });
  const taken = new Set([...ask.options.map((option) => option.href).filter(Boolean), ask.preview?.href]);
  return sources.filter((source) => !taken.has(source.href));
}

/** One card per id: the ledger can raise the same question twice (two file dates with one TBD item), and two cards for one answer mislead. */
export function uniqueAsks(asks: Ask[]): Ask[] {
  const seen = new Set<string>();
  return asks.filter((ask) => !seen.has(ask.id) && Boolean(seen.add(ask.id)));
}

/** The asks of each quadrant, in the order they came (already ranked by urgency and importance). */
export function byQuadrant(asks: Ask[]): Record<AskQuadrant, Ask[]> {
  const groups = Object.fromEntries(ASK_QUADRANTS.map((quadrant) => [quadrant, [] as Ask[]])) as Record<AskQuadrant, Ask[]>;
  for (const ask of asks) groups[askQuadrant(ask)].push(ask);
  return groups;
}

/**
 * The request body for `POST /api/asks/answer`. A single option also goes as `optionId`, which the route has always taken; `seconds` is
 * how long the card was on screen (`useVisibleSeconds`).
 */
export function answerBody(askId: string, optionIds: string[], values: Record<string, string>, note: string, seconds?: number): Record<string, unknown> {
  const text = note.trim();
  return { askId, optionIds, ...(optionIds.length === 1 ? { optionId: optionIds[0] } : {}), values, ...(text ? { note: text } : {}),
    ...(seconds === undefined ? {} : { seconds }) };
}

/** The person's words for a refused answer. */
export function answerProblem(code: string | undefined, locale?: Locale): string {
  const t = tFor(locale);
  switch (code) {
    case "ASK_FIELD_REQUIRED": return t("还有必填项未填写");
    case "ASK_FIELD_DATE_INVALID": return t("日期格式不对");
    case "ASK_FIELD_TOO_LONG": return t("内容过长");
    case "ASK_SINGLE_CHOICE": return t("这一题只能选一项");
    case "ASK_NOTE_NOT_TAKEN": return t("这一题需要从选项中选择");
    case "ASK_OPTION_UNKNOWN": return t("先选一项");
    // Gone because it was answered, or because another answer settled what it was about (a risk card after the weekly digest): either way
    // nothing is left to do (docs/plans/closed-loop-1030.md §5).
    case "ASK_NOT_FOUND": return t("情况已变化，这条不用处理了");
    case "ASK_DATE_INVALID": return t("日期要是今天或以后");
    default: return t("未保存，请重试");
  }
}

/**
 * The days the decisions that can wait come into the week, counted per day over the coming weeks, for the small chart on 待确认.
 * Days before `today` count on `today`; beyond `days` they are folded into the last bar.
 */
export function entryHistogram(entries: string[], today: string, days = 28): Array<{ day: string; count: number }> {
  const start = Date.parse(`${today}T12:00:00Z`);
  const bars = Array.from({ length: days }, (_, index) => ({ day: new Date(start + index * 86_400_000).toISOString().slice(0, 10), count: 0 }));
  for (const entry of entries) {
    const offset = Math.round((Date.parse(`${entry}T12:00:00Z`) - start) / 86_400_000);
    if (Number.isNaN(offset)) continue;
    bars[Math.max(0, Math.min(days - 1, offset))]!.count += 1;
  }
  return bars;
}

/** 「10/17」 / "Oct 17". */
export const shortDay = (day: string, locale?: Locale) => shortDate(locale, day);

/** How many rows of a folded card are shown before 「另有 N 个」. */
export const ASK_ITEMS_SHOWN = 5;

/** A folded card's rows: the first few, and how many more there are (none once expanded). */
export function itemsShown<T>(items: T[], expanded: boolean, limit = ASK_ITEMS_SHOWN): { shown: T[]; more: number } {
  if (expanded || items.length <= limit) return { shown: items, more: 0 };
  return { shown: items.slice(0, limit), more: items.length - limit };
}
