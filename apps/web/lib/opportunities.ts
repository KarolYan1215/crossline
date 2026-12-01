import "server-only";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DAY_PART_LABEL, LESS_REASONS, LESS_REASON_LABEL, RUNTIME_OWNER_SETTING, SCOUT_STATS_SETTING, WEEKDAY_LABEL, eligibilityAnswer, exploreAccount,
  nextDeadline, prepStartFor, readScoutStats, taskTitleOf, workLeavesMachine, externalOf, watchYield, OPPORTUNITY_TYPE_LABEL, SLOT_LABEL, STOP_LABEL, bestRelevance, isSensitiveSlot,
  kitDrafts, opportunityTypeOf, previewFields, isReading, OPPORTUNITY_TYPE_LABEL as TYPE_LABEL, WATCH_TUNING_SETTING, type OpportunityType, type AccessContext, type Ask, type AskField, type AskFormTrack, type AskOption, type AskTag, type ApplicationSlot,
  type FormRunState, type FormStop, type PreviewRow, type StoredFormRun,
  type LessEntry, type LessReason, type OpportunityOutcome, type StoredWatch, type WatchTarget
} from "@crossline/core";
import {
  addPersonWatch, assistantAvailable, decideWatch, nodeComputeOn, editWatch, isScoutFind, lessLog, lessOpportunity, opportunityCosts, outcomesOf, queueFormRun,
  readFormRuns, readWatchList, readWatchTuning, recordApplicationResult, recordEligibilityAnswer, recordOpportunityOutcome, setWatchState,
  applicationProfile, closeFormPreview, openFormPreview, readFormPreviews, readKit, saveProfileFact,
  surfacedOpportunities, undoLessEntry, watchOf, type StoredOpportunity, type WatchEdit
} from "@crossline/db";
import { appNow, getStore, planToday, saveGoalSettings, saveMilestoneEdit } from "./crossline";
import { QUIET_UNDONE_SETTING, recordOp } from "./undo";
import { requestAutoBackplan } from "./approvals";
import { identityLines } from "./lines";
import { localeFor } from "./locale";
import { tFor } from "./i18n";
import { answerClash, clashOptions, holdEventTime, judgeOpportunity, spaceLines } from "./opportunity-space";

/**
 * The web side of the opportunity agent (docs/opportunity-agent.md §5, §8, §17): the cards for proposed watches (盯住 / 不要), for each
 * opportunity the person qualifies for or might (报名 / 申请 / 加入计划 / 少来 / 不要 / 以后再说), a registration's progress while the form
 * filler works on it, the result of an application once its deadline passed — and what each answer writes. Then the watches on the line
 * card, the settings table and the weekly review's 视野外. Everything exists only in the machine owner's workspace and accounts that paired their own computer (the worker runs
 * watches only there), so no card appears anywhere else.
 */

const DAY = 86_400_000;
const daysUntil = (today: string, day: string) => Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY);
const short = (text: string, length = 40) => text.length > length ? `${text.slice(0, length)}…` : text;
const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

/**
 * The machine owner's workspace, the hosted beta's included, and any account that paired its own computer as a compute node
 * (docs/compute-node.md 方案 C): where the worker runs watches and the form filler works (§0).
 */
export const opportunityOwner = (ctx: AccessContext): boolean =>
  getStore().getSetting(ctx.workspaceId, RUNTIME_OWNER_SETTING) === "1" || assistantAvailable(getStore(), ctx.workspaceId) || nodeComputeOn(getStore(), ctx.workspaceId);

/** Where a watch looks, in the person's words. */
export function targetLabel(target: WatchTarget, t: ReturnType<typeof tFor>): string {
  switch (target.tool) {
    case "ats_board": return t("{{provider}} 岗位 {{board}}", { provider: target.provider, board: target.board });
    case "deadline_list": return t("截止库 {{list}}：{{query}}", { list: target.list, query: target.query });
    case "devpost": return t("Devpost：{{query}}", { query: target.query });
    case "events_site": return t("{{site}}：{{query}}", { site: target.site, query: target.query });
    case "web_fetch": return target.url;
    case "mail_search": return target.from ? t("邮件 {{from}}：{{query}}", { from: target.from, query: target.query }) : t("邮件：{{query}}", { query: target.query });
    case "web_search": return t("网页检索：{{query}}", { query: target.query });
    case "site_read": return `${target.host}${target.path}`;
    case "arxiv": return t("arXiv 新论文：{{query}}", { query: target.query });
  }
}
const whereOf = (watch: StoredWatch, t: ReturnType<typeof tFor>) =>
  (watch.targets ?? []).map((target) => targetLabel(target, t)).slice(0, 4).join(", ") || t("网页检索：{{query}}", { query: short(watch.query, 60) });

/**
 * How long a proposed watch is asked about (W-228, 2026-11-05). Left unanswered that long it stops asking and stays a proposal on the
 * opportunities page — never declined for the person, since 「不要」 is remembered as a preference.
 */
export const WATCH_ASK_DAYS = 14;

/**
 * Watches the line's derivation proposed are kept at once and listed in the top bar's undo menu for a day (§7.3, round 1 A3, 2026-11-21). Before,
 * each was a 盯住 / 不要 card (W-228 folded two or more into one). An undo retires the watch, remembered as 「不要」, which the next
 * derivation reads. The scout's and exploration's still wait for 视野外 in the weekly review; one older than `WATCH_ASK_DAYS` stays a
 * proposal on the opportunities page, as before.
 */
export function autoTrackWatches(ctx: AccessContext, now = appNow()): string[] {
  const store = getStore();
  const t = tFor(localeFor(ctx));
  const since = new Date(now.getTime() - WATCH_ASK_DAYS * DAY).toISOString();
  const kept = readWatchList(store, ctx.workspaceId).filter((watch) => watch.state === "proposed" && (watch.origin === "derived" || watch.origin === "migrated")
    && !watch.explore && watch.createdAt >= since)
    .filter((watch) => decideWatch(store, ctx.workspaceId, ctx.principalId, watch.id, "active", now, ""));
  if (!kept.length) return [];
  // The undo's lesson is the 「不要」 preference `decideWatch` writes, so the op is not `bySystem` (that would write a second one).
  recordOp(ctx, kept.length === 1 ? t("开始盯「{{title}}」", { title: kept[0]!.title }) : t("开始盯 {{count}} 个机会来源", { count: kept.length }),
    { kind: "watch.retire", ids: kept.map((watch) => watch.id) });
  return kept.map((watch) => watch.id);
}

/** A registration's progress in the person's words (§17.9 gap): what the offer card shows while the form filler works on it. */
export const FORM_PROGRESS: Record<FormRunState, string> = {
  queued: "填写中", filling: "填写中", waiting_person: "等本人", ready_to_submit: "等本人", stopped: "等本人", submitted: "已提交", confirmed: "已确认"
};
/** How long a confirmed registration stays on the card, so the person sees it went through. */
const CONFIRMED_SHOWN_MS = DAY;

/** The reasons under 少来, as the one-tap choice field. */
const lessReasonField = (t: ReturnType<typeof tFor>): AskField => ({ id: "reason", label: t("原因"), kind: "choice", required: false,
  choices: LESS_REASONS.map((reason) => ({ id: reason, label: t(LESS_REASON_LABEL[reason]) })) });

/**
 * The chips of an offer (§18): its type, then up to three lines it serves with code's relevance (0–100) and the classifier's reason on
 * hover. A row read before tags existed shows its one line without a number.
 */
export function offerTags(row: Pick<StoredOpportunity, "kind" | "title" | "type" | "lines" | "lineId">, names: ReadonlyMap<string, string>, t: ReturnType<typeof tFor>): AskTag[] {
  const tags: AskTag[] = [{ kind: "type", label: t(OPPORTUNITY_TYPE_LABEL[opportunityTypeOf(row)]) }];
  const lines = row.lines?.length ? row.lines : [{ lineId: row.lineId, relevance: -1, reason: "", migrated: true as const }];
  for (const tag of lines.slice(0, 3)) {
    if (!tag.lineId) continue;
    tags.push({ kind: "line", label: names.get(tag.lineId) ?? tag.lineId, line: tag.lineId, ...(tag.migrated || tag.relevance < 0 ? {} : { score: Math.round(tag.relevance * 100) }),
      ...(tag.reason ? { title: tag.reason } : {}) });
  }
  return tags;
}
const lineNames = (ctx: AccessContext) => new Map(identityLines(ctx).map((line) => [line.id, line.label]));

/** An opportunity whose preparation starts or deadline falls this many days ahead is not left for the weekly review. */
export const OFFER_LEAD_DAYS = 7;

export function opportunityOfferAsks(ctx: AccessContext, now = new Date()): Ask[] {
  const locale = localeFor(ctx);
  const t = tFor(locale);
  const sep = locale === "en" ? " " : "";
  const store = getStore();
  const today = planToday(ctx, now);
  const names = lineNames(ctx);
  // A row whose 报名 was pressed shows as its per-field preview until 开始代填 or 先不报 (§18.3).
  const previewing = new Set(readFormPreviews(store, ctx.workspaceId).map((item) => item.opportunityId));
  // Judged on read from the worker's caches (§17.6): what can no longer be reached is not shown at all. Most relevant first (§18).
  const offers = surfacedOpportunities(store, ctx.workspaceId, today).filter((row) => row.inbox && !previewing.has(row.id))
    .flatMap((row) => { const verdict = judgeOpportunity(ctx, row, now, locale); return verdict.state === "infeasible" ? [] : [{ row, verdict }]; })
    .map(({ row, verdict }): Ask => {
    const deadline = nextDeadline(row, today);
    const watch = row.watch;
    const left = deadline ? daysUntil(today, deadline) : undefined;
    const start = prepStartFor(deadline, watch?.leadDays ?? 0);
    const quote = row.deadlines.find((item) => item.day === deadline)?.quote;
    // The reader's fit (2026-11-25): a partial match says what is missing and what the agent can prepare, so one look decides it.
    const fit = row.verdict.state === "eligible" ? row.verdict.fit : undefined;
    const facts = fit ? "" : row.verdict.state === "eligible" && row.terms.length ? t("资格：按记录全部符合。") : "";
    const sepList = locale === "en" ? "; " : "；";
    const gaps = fit?.partialRequirements.length ? t("还差：{{items}}。", { items: fit.partialRequirements.slice(0, 3).join(sepList) }) : "";
    // A bar the reader judged the person cannot clear (the owner, 2026-11-26): shown, said first, and the person decides.
    const unmet = fit && !fit.reachable ? t("不满足：{{why}}。", { why: (fit.why || t("有本人无法达到的硬门槛")).replace(/[。.！!？?；;，,\s]+$/u, "") }) : "";
    const prepare = fit?.agentCanPrepare.length ? t("可代为准备：{{items}}。", { items: fit.agentCanPrepare.slice(0, 3).join(sepList) }) : "";
    const questions = row.verdict.state === "unknown" ? row.verdict.questions : [];
    // News and a paper have no deadline, place or eligibility: the card says only why it is worth reading and where it came from.
    const reading = isReading(row.type);
    const reason = row.reason || (row.lines ?? []).slice().sort((a, b) => b.relevance - a.relevance)[0]?.reason || "";
    const parts = reading ? [
      reason ? t("为什么值得看：{{reason}}。", { reason: reason.replace(/[。.！!？?；;，,\s]+$/u, "") }) : "",
      watch ? t("来自监视项「{{title}}」。", { title: watch.title }) : isScoutFind(row) ? t("每周侦察发现。") : ""
    ].filter(Boolean) : [
      unmet,
      row.reason ? t("为什么值得看：{{reason}}。", { reason: row.reason.replace(/[。.！!？?；;，,\s]+$/u, "") }) : "",
      watch ? t("来自监视项「{{title}}」。", { title: watch.title }) : isScoutFind(row) ? t("每周侦察发现。") : "",
      deadline ? t("截止 {{day}}（原文：{{quote}}）。", { day: deadline, quote: short(quote ?? "", 80) }) : t("页面没写截止。"),
      // A start on the deadline itself (no watch, so no lead time) says nothing the deadline sentence did not (found in the walkthrough).
      start && start > today && start !== deadline ? t("最晚 {{day}} 开始准备。", { day: start }) : "",
      row.cost ? t("费用：{{amount}} {{currency}}。", { amount: row.cost.amount, currency: row.cost.currency }) : "",
      row.location && !row.place ? t("地点：{{place}}。", { place: row.location }) : "",
      ...spaceLines(row, verdict, locale),
      facts, gaps, prepare,
      questions.length ? t("还差 {{count}} 条资格要本人确认，答案会记进资料，下次不再问。", { count: questions.length }) : "",
      row.materials.length ? t("需要：{{items}}。", { items: row.materials.slice(0, 4).join(locale === "en" ? ", " : "、") }) : "",
      row.consents.length ? t("报名即同意：{{items}}。", { items: row.consents.slice(0, 3).join(locale === "en" ? "; " : "；") }) : ""
    ].filter(Boolean);
    const answerFields: AskField[] = questions.map((question, index) => ({ id: `q${index}`, label: question.question, kind: "text", required: true }));
    // News and a paper are read or not (§7.3): 有用 / 少来这类, nothing to apply for.
    const options: AskOption[] = reading ? [
      { id: "useful", label: t("有用"), recommended: true, detail: t("记下，以后多找这类") },
      { id: "less_kind", label: t("少来这类"), detail: t("这类隔久一点再看") },
      { id: "less", label: t("少来，说原因"), detail: t("按原因调整，周报里可撤销"), fields: [lessReasonField(t), { id: "note", label: t("一句话"), kind: "text", required: false }] }
    ] : [
      ...(answerFields.length ? [{ id: "answer", label: t("回答资格问题"), recommended: true, fields: answerFields }] : []),
      row.kind === "event"
        ? { id: "register", label: t("报名"), detail: t("交给代填：免费活动填完自动提交，其余停在提交前等本人"), recommended: !answerFields.length }
        : { id: "apply", label: t("申请"), detail: t("写一个已批准的里程碑「提交申请」，按截止倒推准备；准备做完后问要不要代填"), recommended: !answerFields.length },
      { id: "plan", label: t("加入计划"), detail: t("只写截止与准备，不代填") },
      ...clashOptions(ctx, row, verdict, locale),
      { id: "less_kind", label: t("少来这类"), detail: t("这类机会隔久一点再看") },
      { id: "less", label: t("少来，说原因"), detail: t("按原因调整，周报里可撤销"), fields: [lessReasonField(t), { id: "note", label: t("一句话"), kind: "text", required: false }] },
      { id: "decline", label: t("不要"), detail: t("记成偏好，同类降权"), fields: [{ id: "note", label: t("原因"), kind: "text", required: false }] },
      { id: "later", label: t("以后再说"), detail: start ? t("最晚开始日前一周再问") : t("一周后再问") }
    ];
    // Gathered in the weekly review's 「机会与动态」 (§7.3); one whose preparation or deadline is within the week is on 待确认 as before.
    const soon = (start && start <= addDays(today, OFFER_LEAD_DAYS)) || (deadline && deadline <= addDays(today, OFFER_LEAD_DAYS));
    return {
      id: `opp:${row.id}`, kind: "opportunity_offer", entityId: row.id, line: row.lineId, ...(reading || !soon ? { inReview: true as const } : {}),
      urgency: left !== undefined && left <= 2 ? "now" : left !== undefined && left <= 7 ? "soon" : "later",
      ...(deadline ? { dueDay: deadline } : {}), raisedAt: row.foundAt,
      fingerprint: `${row.updatedAt}|${row.verdict.state}|${verdict.state}|${verdict.state === "conflict" ? verdict.clashes.map((clash) => clash.blockId).join(",") : ""}`,
      important: Boolean(watch?.basis.milestoneIds.length) || (row.lines ?? []).some((tag) => tag.anchors.some((anchor) => anchor !== "goal") && tag.relevance >= 0.75),
      // Equal urgency is ordered by relevance to the lines' long-term goals (§18).
      importance: Math.round(bestRelevance(row) * 100), tags: offerTags(row, names, t),
      preview: { kind: "file", href: row.url, label: row.organizer || new URL(row.url).hostname },
      title: row.organizer ? t("{{title}}（{{organizer}}）", { title: row.title, organizer: short(row.organizer, 30) }) : row.title,
      why: parts.join(sep), options
    };
  });
  return [...offers, ...formPreviewAsks(ctx), ...formProgressAsks(ctx, now), ...applicationResultAsks(ctx, now)];
}

const SOURCE_LABEL: Record<PreviewRow["source"], string> = { profile: "资料", kit_answer: "资料包短答", kit_document: "资料包文件", consent: "报名即同意" };
/** A missing profile item the person can fill in on the preview card itself; a sensitive one only in settings (it goes to the secret store). */
const slotField = (slot: ApplicationSlot) => `slot_${slot}`;

/**
 * The per-field preview before a sign-up (§18.3, Muse-style: the agent comes back before the sensitive step). After 报名, what the form
 * filler expects to use — each profile item, document and short answer from the 申请资料包, the consents the 报名 covers — with what is
 * missing. Missing ordinary items can be typed in here; 开始代填 saves them to the profile and queues the run.
 */
export function formPreviewAsks(ctx: AccessContext): Ask[] {
  const t = tFor(localeFor(ctx));
  const store = getStore();
  const previews = readFormPreviews(store, ctx.workspaceId);
  if (!previews.length) return [];
  const profile = applicationProfile(store, ctx.workspaceId);
  const kit = readKit(store, ctx.workspaceId);
  const names = lineNames(ctx);
  return previews.flatMap(({ opportunityId, at }): Ask[] => {
    const row = store.listOpportunities(ctx.workspaceId, { id: opportunityId })[0];
    if (!row || (row.decision && row.decision !== "later")) return [];
    const rows = previewFields(row, profile, kit);
    const missing = rows.filter((item) => item.state === "missing");
    const fields: AskField[] = missing.flatMap((item) => item.slot && !isSensitiveSlot(item.slot)
      ? [{ id: slotField(item.slot), label: t(SLOT_LABEL[item.slot]), kind: "text" as const, required: false }] : []);
    const free = row.kind === "event" && row.cost?.amount === 0;
    return [{
      id: `opppre:${row.id}`, kind: "opportunity_offer", entityId: row.id, line: row.lineId, urgency: "soon", raisedAt: at, important: true,
      fingerprint: `${kit.version}|${rows.map((item) => `${item.key}:${item.state}`).join(",")}`, tags: offerTags(row, names, t),
      title: t("报名「{{title}}」前核对：代填会用这些", { title: short(row.title, 60) }),
      why: [t("{{ready}} 项已备好，{{missing}} 项缺。", { ready: rows.length - missing.length, missing: missing.length }),
        t("表单要打开网站后才看得到；遇到缺的项、登录、验证码或付款会停下等本人。"),
        free ? t("免费活动：每项都来自资料且读回一致、没有文书和上传时自动提交，否则停在提交前。") : t("停在提交前，由本人核对后提交。")].join(""),
      formPreview: { kitVersion: kit.version, rows: rows.map((item) => ({ key: item.key, label: item.slot ? t(SLOT_LABEL[item.slot]) : item.label,
        ...(item.value ? { value: item.value } : {}), state: item.state, source: t(SOURCE_LABEL[item.source]) })) },
      options: [
        { id: "start", label: t("开始代填"), recommended: true, detail: fields.length ? t("填在下面的会先存进资料") : t("在独立窗口里填，进度和截图出现在这张卡上"),
          ...(fields.length ? { fields } : {}) },
        { id: "kit", label: t("改资料包"), href: "/settings#apply" },
        { id: "cancel_preview", label: t("先不报"), detail: t("回到机会卡") }
      ]
    }];
  });
}

/** A run's steps as the card draws them (§18.3): queued → filling → the person's check → submitted → receipt → calendar. */
export function formTrack(run: StoredFormRun, t: ReturnType<typeof tFor>): AskFormTrack {
  const order = ["queued", "filling", "person", "submitted", "receipt", "calendar"] as const;
  const at: Record<FormRunState, (typeof order)[number]> = { queued: "queued", filling: "filling", waiting_person: "person", ready_to_submit: "person", stopped: "filling",
    submitted: "receipt", confirmed: "calendar" };
  const current = order.indexOf(at[run.state]);
  const calendarDone = run.state === "confirmed" && Boolean(run.calendarEventId);
  const label: Record<(typeof order)[number], string> = { queued: t("排队"), filling: run.state === "filling" ? t("填写第 {{page}} 页", { page: run.pageNo || 1 }) : t("填写"),
    person: run.submittedBy === "system" ? t("自动提交") : t("本人核对"), submitted: t("提交"), receipt: t("回执"), calendar: t("进日历") };
  const steps = order.map((id, index) => ({ id, label: label[id],
    state: (index < current || (id === "calendar" && calendarDone)) ? "done" as const
      : index === current ? (run.state === "waiting_person" || run.state === "stopped" ? "stuck" as const : "now" as const) : "todo" as const }));
  const detail = [
    run.state === "waiting_person" && run.stoppedFor ? (run.stoppedFor === "missing_slot" && run.missingSlot ? t("缺「{{slot}}」", { slot: t(SLOT_LABEL[run.missingSlot]) }) : t(STOP_LABEL[run.stoppedFor])) : "",
    ...(run.state === "ready_to_submit" ? (run.heldBecause ?? []).slice(0, 3).map((reason) => t("没有自动提交：{{reason}}", { reason: t(reason) })) : []),
    run.confirmation?.quote ? t("回执：{{quote}}", { quote: short(run.confirmation.quote, 120) }) : "",
    run.state === "confirmed" ? (run.calendarEventId ? t("已放进日历：{{day}}", { day: run.opportunity.startsAt?.day ?? "" }) : t("页面没写时间，没有放进日历")) : "",
    run.state === "submitted" ? t("等报名网站的确认邮件，48 小时没来会问本人") : "",
    run.kitVersion !== undefined ? t("用了资料包 v{{version}}", { version: run.kitVersion }) : ""
  ].filter(Boolean);
  return { steps, shots: run.screenshots.length, live: run.state === "queued" || run.state === "filling", detail,
    ...(run.screenshots.length ? { shot: { href: `/api/forms/${encodeURIComponent(run.id)}/shot?n=-1&v=${run.screenshots.length}`, label: t("最新截图（第 {{n}} 张）", { n: run.screenshots.length }) } } : {}) };
}

/**
 * The offer card after 报名 (§17.9 gap A/B): the same opportunity, now saying how far the form filler got — 填写中 / 等本人 / 已提交 /
 * 已确认 — with a link to the run on 报名资料卡. Shown until the registration is confirmed, then one more day.
 */
export function formProgressAsks(ctx: AccessContext, now = new Date()): Ask[] {
  const t = tFor(localeFor(ctx));
  const store = getStore();
  const runs = new Map<string, ReturnType<typeof readFormRuns>[number]>();
  for (const run of readFormRuns(store, ctx.workspaceId)) if (!runs.has(run.opportunityId)) runs.set(run.opportunityId, run);
  return store.listOpportunities(ctx.workspaceId).filter((row) => row.decision === "register").flatMap((row): Ask[] => {
    const run = runs.get(row.id);
    if (!run) return [];
    if (run.state === "confirmed" && now.getTime() - Date.parse(run.confirmation?.at ?? run.updatedAt) > CONFIRMED_SHOWN_MS) return [];
    const progress = t(FORM_PROGRESS[run.state]);
    const waiting = run.state === "waiting_person" || run.state === "ready_to_submit" || run.state === "stopped";
    return [{
      id: `oppform:${run.id}`, kind: "opportunity_offer", entityId: row.id, line: row.lineId, urgency: waiting ? "soon" : "later",
      raisedAt: run.queuedAt, fingerprint: `${run.id}|${run.state}|${run.updatedAt}`,
      title: t("报名「{{title}}」：{{progress}}", { title: short(row.title, 60), progress }),
      why: run.state === "confirmed" ? t("已收到确认：{{quote}}", { quote: short(run.confirmation?.quote ?? "", 120) })
        : waiting ? t("代填停在第 {{page}} 页，要本人看一下。", { page: run.pageNo }) : t("代填在第 {{page}} 页。", { page: run.pageNo }),
      formTrack: formTrack(run, t), tags: offerTags(row, lineNames(ctx), t),
      options: [{ id: "open", label: t("看代填进度"), href: "/settings#apply" }]
    }];
  });
}

/**
 * After an application's deadline, what came of it (§17.4): 录取 / 没过 — the outcome that most moves the watch's yield. Asked for
 * applications the person sent or planned, until a result is recorded or four months pass.
 */
export function applicationResultAsks(ctx: AccessContext, now = new Date()): Ask[] {
  const t = tFor(localeFor(ctx));
  const store = getStore();
  const today = planToday(ctx, now);
  return store.listOpportunities(ctx.workspaceId).filter((row) => row.kind === "application" && (row.decision === "apply" || row.decision === "plan")).flatMap((row): Ask[] => {
    const last = row.deadlines.map((item) => item.day).sort().at(-1);
    if (!last || last >= today || daysUntil(last, today) > 120) return [];
    const outcomes = outcomesOf(store, ctx.workspaceId, row.id);
    if (outcomes.has("accepted") || outcomes.has("rejected")) return [];
    return [{
      id: `oppresult:${row.id}`, kind: "opportunity_result", entityId: row.id, line: row.lineId, urgency: "later",
      raisedAt: `${last}T00:00:00.000Z`, fingerprint: `${row.id}|${last}`,
      title: t("「{{title}}」结果出来了吗？", { title: short(row.title, 60) }),
      why: t("截止 {{day}} 已过。结果会记到找到它的监视项上，下次更准。", { day: last }),
      options: [{ id: "accepted", label: t("通过了") }, { id: "rejected", label: t("没过"), detail: t("没过也说明这类找对了") }]
    }];
  });
}

export function answerApplicationResult(ctx: AccessContext, ask: Ask, optionId: string): { ok: true } | { ok: false; code: string } {
  if (optionId !== "accepted" && optionId !== "rejected") return { ok: false, code: "ASK_OPTION_UNKNOWN" };
  recordApplicationResult(getStore(), ctx.workspaceId, ctx.principalId, ask.entityId, optionId);
  return { ok: true };
}

/** A milestone 「提交 X 申请」 on the line, approved by the person's click (§9): deadline the opportunity's own, then the backplan. */
function writeApplicationMilestone(ctx: AccessContext, row: StoredOpportunity, today: string): { ok: true } | { ok: false; code: string } {
  const t = tFor(localeFor(ctx));
  const store = getStore();
  const deadline = nextDeadline(row, today);
  const watch = row.needId ? watchOf(store, ctx.workspaceId, row.needId) : undefined;
  // Rolling admission: the latest start plus about two weeks of preparation, marked as such.
  const due = deadline ?? addDays(today, Math.max(14, watch?.leadDays ?? 14));
  const title = row.kind === "event" ? t("报名 {{title}}", { title: short(row.title, 80) }) : t("提交 {{title}} 申请", { title: short(row.title, 80) });
  const saved = saveMilestoneEdit(ctx, { identityId: row.lineId, projectId: "", title, status: "approved", successCriteria: [{
    id: "submitted", statement: row.kind === "event" ? t("报名成功并收到确认") : t("提交成功并收到回执"), required: true, evidenceOf: "outcome",
    measure: { kind: "judgement", rubric: t("有提交确认页或确认邮件"), failsWhen: t("截止前没有提交") } }] });
  if (!saved.ok) return saved;
  store.saveMilestoneAnchor({ workspaceId: ctx.workspaceId, milestoneId: saved.id, stage: 1, deadline: due, baseline: "",
    target: deadline ? row.url : t("滚动录取，越早越好：{{url}}", { url: row.url }), stakeholders: row.organizer ? [row.organizer] : [],
    sourceFactIds: watch?.basis.factIds ?? [], dependsOn: [], updatedAt: new Date().toISOString() });
  saveGoalSettings(ctx, saved.id, { confirmedDeadline: due, sourceQuote: row.deadlines.find((item) => item.day === deadline)?.quote ?? "" });
  store.appendEvent({ ownerId: ctx.principalId, workspaceId: ctx.workspaceId, idempotencyKey: `opportunity.milestone:${row.id}`, type: "opportunity.changed",
    entityId: row.id, payload: { milestoneId: saved.id, deadline: due, rolling: !deadline, change: "milestone_written" } });
  requestAutoBackplan(ctx);
  return { ok: true };
}

const isLessReason = (value: string | undefined): value is LessReason => (LESS_REASONS as readonly string[]).includes(value ?? "");

export async function answerOpportunityOffer(ctx: AccessContext, ask: Ask, optionId: string, values: Record<string, string>, now = new Date()): Promise<{ ok: true } | { ok: false; code: string }> {
  const store = getStore();
  const row = store.listOpportunities(ctx.workspaceId, { id: ask.entityId })[0];
  if (!row) return { ok: false, code: "OPPORTUNITY_NOT_FOUND" };
  const today = planToday(ctx, now);
  const t = tFor(localeFor(ctx));
  const at = now.toISOString();
  const record = (decision: string) => store.appendEvent({ ownerId: ctx.principalId, workspaceId: ctx.workspaceId, idempotencyKey: `opportunity.decided:${row.id}:${at}`,
    type: "person.decided", entityId: row.id, payload: { decision, title: row.title, lineId: row.lineId, subject: "opportunity" } });
  const outcome = (value: OpportunityOutcome) => recordOpportunityOutcome(store, ctx.workspaceId, row.id, value, at);
  switch (optionId) {
    case "answer": {
      if (row.verdict.state !== "unknown") return { ok: false, code: "OPPORTUNITY_NOTHING_TO_ANSWER" };
      const terms = row.verdict.questions.map((question) => row.terms.find((term) => term.dim === question.dim && (term.dim !== "other" || question.question.includes(term.rule))) ?? row.terms.find((term) => term.dim === question.dim));
      for (const [index, term] of terms.entries()) {
        const value = values[`q${index}`] ?? "";
        const answer = term ? eligibilityAnswer(term, value) : undefined;
        if (!answer) return { ok: false, code: "OPPORTUNITY_ANSWER_UNREADABLE" };
        recordEligibilityAnswer(store, ctx.workspaceId, answer.slot, answer.value, row.id, now);
      }
      return { ok: true };
    }
    case "register": {
      // 报名 first shows what the form filler will use, field by field (§18.3); nothing is queued until 开始代填.
      openFormPreview(store, ctx.workspaceId, row.id, at);
      store.appendEvent({ ownerId: ctx.principalId, workspaceId: ctx.workspaceId, idempotencyKey: `opportunity.form.previewed:${row.id}:${at}`, type: "opportunity.changed",
        entityId: row.id, payload: { title: row.title, change: "form_previewed" } });
      return { ok: true };
    }
    case "cancel_preview":
      return closeFormPreview(store, ctx.workspaceId, row.id) ? { ok: true } : { ok: false, code: "OPPORTUNITY_PREVIEW_NOT_FOUND" };
    case "start": {
      if (!readFormPreviews(store, ctx.workspaceId).some((item) => item.opportunityId === row.id)) return { ok: false, code: "OPPORTUNITY_PREVIEW_NOT_FOUND" };
      // Items typed on the preview card are the person's confirmed profile, reused by every later form.
      for (const [key, value] of Object.entries(values)) {
        const slot = key.startsWith("slot_") ? key.slice(5) as ApplicationSlot : undefined;
        if (slot && slot in SLOT_LABEL && !isSensitiveSlot(slot) && value.trim()) saveProfileFact(store, ctx.workspaceId, slot, value, `opportunity:${row.id}`);
      }
      if (!store.decideOpportunity(ctx.workspaceId, row.id, "register", at)) return { ok: false, code: "OPPORTUNITY_NOT_FOUND" };
      // The form-filling track's queue: one run for this opportunity's registration host, started by the worker's form pass.
      const { terms: _terms, verdict: _verdict, decision: _decision, decidedAt: _decidedAt, laterUntil: _laterUntil, confirmedBy: _confirmedBy, updatedAt: _updatedAt,
        feasibility: _feasibility, ...opportunity } = row;
      // The kit's short answers go along as approved drafts; a run that uses one never submits by itself (autoSubmitProblems).
      const kit = readKit(store, ctx.workspaceId);
      const drafts = kitDrafts(kit);
      queueFormRun(store, ctx.workspaceId, { opportunity, choice: "register", at, ...(Object.keys(drafts).length ? { drafts, kitVersion: kit.version } : {}) });
      closeFormPreview(store, ctx.workspaceId, row.id);
      outcome("planned");
      await holdEventTime(ctx, row, now);
      record("register");
      return { ok: true };
    }
    case "apply":
    case "plan": {
      const written = writeApplicationMilestone(ctx, row, today);
      if (!written.ok) return written;
      store.decideOpportunity(ctx.workspaceId, row.id, optionId, at);
      outcome("planned");
      await holdEventTime(ctx, row, now);
      record(optionId);
      return { ok: true };
    }
    case "less_kind":
    case "less": {
      const reason = optionId === "less" && isLessReason(values.reason) ? values.reason : undefined;
      const note = optionId === "less" ? values.note?.trim() ?? "" : "";
      if (optionId === "less" && !reason && !note) return { ok: false, code: "OPPORTUNITY_LESS_EMPTY" };
      const entry = lessOpportunity(store, ctx.workspaceId, ctx.principalId, { opportunityId: row.id, scope: reason ? "item" : "kind",
        ...(reason ? { reason } : {}), ...(note ? { note } : {}) }, now);
      if (!entry) return { ok: false, code: "OPPORTUNITY_NOT_FOUND" };
      store.decideOpportunity(ctx.workspaceId, row.id, "decline", at);
      return { ok: true };
    }
    case "useful": {
      store.decideOpportunity(ctx.workspaceId, row.id, "read", at);
      outcome("useful");
      record("useful");
      return { ok: true };
    }
    case "decline": {
      store.decideOpportunity(ctx.workspaceId, row.id, "decline", at);
      store.addPreference({ workspaceId: ctx.workspaceId, source: "opportunity_declined", scope: row.lineId, weight: 0.5, refId: row.id,
        text: values.note?.trim() ? t("不要「{{title}}」（{{organizer}}）：{{note}}", { title: short(row.title, 60), organizer: row.organizer, note: values.note.trim() })
          : t("不要「{{title}}」（{{organizer}}）", { title: short(row.title, 60), organizer: row.organizer }) });
      outcome("declined");
      record("decline");
      return { ok: true };
    }
    case "later": {
      const watch = row.needId ? watchOf(store, ctx.workspaceId, row.needId) : undefined;
      const start = prepStartFor(nextDeadline(row, today), watch?.leadDays ?? 0);
      const weekBefore = start ? addDays(start, -7) : undefined;
      const until = weekBefore && weekBefore > today ? weekBefore : addDays(today, 7);
      store.decideOpportunity(ctx.workspaceId, row.id, "later", at, until);
      outcome("later");
      record("later");
      return { ok: true };
    }
    case "adjust": case "adjust_move": case "adjust_skip": case "adjust_self": case "adjust_note":
      return answerClash(ctx, row, judgeOpportunity(ctx, row, now, localeFor(ctx)), optionId, values, now);
    default: return { ok: false, code: "ASK_OPTION_UNKNOWN" };
  }
}

const DRAFTS_MAX = 6;
const DRAFT_CHARS = 8_000;
type ApplyReady = { row: StoredOpportunity; milestoneId: string; deadline?: string | undefined; prepared: string[]; drafts: Record<string, { text: string; version: string }> };

/**
 * Applications whose preparation is done (§9 「材料齐了，⑥ 才开始」): the opportunity the person chose to apply for, its milestone's work
 * all accepted but a submission step (the person's, `workLeavesMachine`), no form run yet, its deadline not passed, not handed in by the
 * person themselves. Filling then starts only on the person's press: no tracker or agent studied starts filling an application when
 * materials are ready, and a tailored résumé or essay going out unseen is what Simplify's own help warns against.
 */
function applicationsReady(ctx: AccessContext, today: string): ApplyReady[] {
  const store = getStore();
  const runs = new Set(readFormRuns(store, ctx.workspaceId).map((run) => run.opportunityId));
  const orders = store.listWorkOrders(ctx.workspaceId);
  const claims = store.listEvidenceClaims(ctx.workspaceId);
  return store.listOpportunities(ctx.workspaceId).flatMap((row): ApplyReady[] => {
    if (row.decision !== "apply" || row.confirmedBy || runs.has(row.id)) return [];
    if (row.deadlines.length && !nextDeadline(row, today)) return [];
    if (store.listEvents(ctx.workspaceId, { type: "opportunity.changed", change: "apply_self", entityId: row.id }).length) return [];
    const written = store.listEvents(ctx.workspaceId, { type: "opportunity.changed", change: "milestone_written", entityId: row.id })[0];
    const milestoneId = (written?.payload as { milestoneId?: string } | undefined)?.milestoneId;
    if (!milestoneId) return [];
    const work = orders.filter((order) => order.milestoneId === milestoneId && order.state !== "archived");
    const preparation = work.filter((order) => !workLeavesMachine(taskTitleOf(order), externalOf(order)));
    if (!preparation.length || preparation.some((order) => order.state !== "accepted")) return [];
    // Approved drafts for long answers: the accepted preparation's own text files (the person's or the assistant's), never anything else.
    const drafts: ApplyReady["drafts"] = {};
    for (const order of preparation) for (const claim of claims) {
      if (Object.keys(drafts).length >= DRAFTS_MAX) break;
      if (claim.workOrderId !== order.id || claim.reviewStatus !== "accepted" || claim.kind !== "file" || !claim.uri.startsWith("file://") || !/\.(txt|md|markdown)$/i.test(claim.uri)) continue;
      try {
        const text = readFileSync(fileURLToPath(claim.uri), "utf8").trim().slice(0, DRAFT_CHARS);
        if (text) drafts[`d${Object.keys(drafts).length + 1}`] = { text, version: `${path.basename(fileURLToPath(claim.uri))} · ${taskTitleOf(order).slice(0, 40)}` };
      } catch { /* a file removed from disk is no draft */ }
    }
    return [{ row, milestoneId, deadline: nextDeadline(row, today), prepared: preparation.map((order) => taskTitleOf(order)), drafts }];
  });
}

export function opportunityApplyReadyAsks(ctx: AccessContext, now = new Date()): Ask[] {
  const locale = localeFor(ctx);
  const t = tFor(locale);
  const sep = locale === "en" ? " " : "";
  const today = planToday(ctx, now);
  return applicationsReady(ctx, today).map(({ row, deadline, prepared, drafts }): Ask => {
    const left = deadline ? daysUntil(today, deadline) : undefined;
    const count = Object.keys(drafts).length;
    return {
      id: `oppready:${row.id}`, kind: "opportunity_apply_ready", entityId: row.id, line: row.lineId, important: true,
      urgency: left !== undefined && left <= 2 ? "now" : left !== undefined && left <= 7 ? "soon" : "later",
      ...(deadline ? { dueDay: deadline } : {}), raisedAt: row.decidedAt ?? row.updatedAt, fingerprint: `${prepared.length}|${count}`,
      preview: { kind: "file", href: row.url, label: row.organizer || new URL(row.url).hostname },
      title: t("「{{title}}」的申请准备做完了，要代填吗？", { title: short(row.title, 60) }),
      why: [t("已完成：{{items}}。", { items: prepared.slice(0, 4).join(locale === "en" ? ", " : "、") }),
        deadline ? t("截止 {{day}}。", { day: deadline }) : t("滚动录取，越早越好。"),
        count ? t("{{count}} 份文稿会作为长回答的草稿交给代填。", { count }) : t("没有可用的文稿，长回答处会停下由本人填写。")].join(sep),
      options: [
        { id: "fill", label: t("代填申请"), recommended: true, detail: t("打开报名网站的窗口填好，停在提交前，由本人核对后提交") },
        { id: "self", label: t("我自己去交"), detail: t("不代填，这条不再问") }
      ]
    };
  });
}

export function answerOpportunityApplyReady(ctx: AccessContext, ask: Ask, optionId: string, now = new Date()): { ok: true } | { ok: false; code: string } {
  const store = getStore();
  const ready = applicationsReady(ctx, planToday(ctx, now)).find((item) => item.row.id === ask.entityId);
  if (!ready) return { ok: false, code: "OPPORTUNITY_NOT_READY" };
  if (optionId === "self") {
    store.appendEvent({ ownerId: ctx.principalId, workspaceId: ctx.workspaceId, idempotencyKey: `opportunity.apply_self:${ready.row.id}`, type: "opportunity.changed",
      entityId: ready.row.id, payload: { milestoneId: ready.milestoneId, change: "apply_self" } });
    return { ok: true };
  }
  if (optionId !== "fill") return { ok: false, code: "ASK_OPTION_UNKNOWN" };
  const { terms: _terms, verdict: _verdict, decision: _decision, decidedAt: _decidedAt, laterUntil: _laterUntil, confirmedBy: _confirmedBy, updatedAt: _updatedAt, ...opportunity } = ready.row;
  // The accepted preparation's texts first, then the 申请资料包's short answers (§18.3) while there is room.
  const kit = readKit(store, ctx.workspaceId);
  const fromKit = Object.entries(kitDrafts(kit)).slice(0, Math.max(0, DRAFTS_MAX - Object.keys(ready.drafts).length));
  const drafts = { ...ready.drafts, ...Object.fromEntries(fromKit) };
  queueFormRun(store, ctx.workspaceId, { opportunity, choice: "apply", at: now.toISOString(), ...(Object.keys(drafts).length ? { drafts } : {}),
    ...(fromKit.length ? { kitVersion: kit.version } : {}) });
  return { ok: true };
}

export type OpportunityWeek = { found: number; eligible: number; unknown: number; ineligible: number; registered: number; applied: number;
  /** Each registration or application handed to the form filler that is still under way, or ended this week, with its state. */
  forms: Array<{ id: string; title: string; state: FormRunState; stoppedFor?: FormStop | undefined }>; ruledOut: Array<{ id: string; title: string; why: string }> };

/** The week's discovery for the weekly review (§8): found, signed up, applied, ruled out with the reasons, and where each form run stands. */
export function loadOpportunityWeek(ctx: AccessContext, now = new Date()): OpportunityWeek {
  const store = getStore();
  const since = new Date(now.getTime() - 7 * DAY).toISOString();
  const rows = store.listOpportunities(ctx.workspaceId);
  // News and papers are read, not eligible or ineligible: they are counted in 「机会与动态」, not here (found in the walkthrough).
  const week = rows.filter((row) => row.foundAt >= since && !isReading(opportunityTypeOf(row)));
  const decidedThisWeek = rows.filter((row) => (row.decidedAt ?? "") >= since);
  const runs = new Map(readFormRuns(store, ctx.workspaceId).map((run) => [run.opportunityId, run]));
  return {
    found: week.length, eligible: week.filter((row) => row.verdict.state === "eligible").length, unknown: week.filter((row) => row.verdict.state === "unknown").length,
    ineligible: week.filter((row) => row.verdict.state === "ineligible").length,
    registered: decidedThisWeek.filter((row) => row.decision === "register").length, applied: decidedThisWeek.filter((row) => row.decision === "apply").length,
    forms: [...runs.values()].filter((run) => (run.state !== "confirmed" && run.state !== "stopped") || run.updatedAt >= since)
      .map((run) => ({ id: run.id, title: run.opportunity.title, state: run.state, ...(run.state === "waiting_person" ? { stoppedFor: run.stoppedFor } : {}) })),
    ruledOut: week.flatMap((row) => row.verdict.state === "ineligible"
      ? [{ id: row.id, title: row.title, why: row.verdict.failed.map((item) => `${item.rule}（${item.why}）`).join("；") }] : []) // i18n-ignore: the page's own words joined
  };
}

// ── Watches as the person sees and edits them (§17.9 UI) ────────────────────────────────────────────────────────────

export type WatchRow = { id: string; lineId: string; title: string; why: string; query: string; judge: string; where: string; origin: StoredWatch["origin"];
  explore: boolean; state: StoredWatch["state"]; everyDays: number; runs: number; surfaced: number; yield: number; cost: number;
  lastRunAt?: string; lastYieldAt?: string; retiredBy?: "person" | "system";
  /** A concluded watch (2026-12-01): who ended it and why; `nextCheckAt` and `cadenceReason` the model's schedule for an active one. */
  conclusion?: { by: "result" | "deadline" | "person"; text: string }; nextCheckAt?: string; cadenceReason?: string };

function watchRow(watch: StoredWatch, t: ReturnType<typeof tFor>): WatchRow {
  return { id: watch.id, lineId: watch.lineId, title: watch.title, why: watch.why, query: watch.query, judge: watch.judge, where: whereOf(watch, t), origin: watch.origin,
    explore: watch.explore, state: watch.state, everyDays: watch.everyDays, runs: watch.stats.runs, surfaced: watch.stats.surfaced,
    yield: Math.round(watchYield(watch.stats) * 100) / 100, cost: Math.round(watch.stats.cost),
    ...(watch.stats.lastRunAt ? { lastRunAt: watch.stats.lastRunAt } : {}), ...(watch.stats.lastYieldAt ? { lastYieldAt: watch.stats.lastYieldAt } : {}),
    ...(watch.retiredBy ? { retiredBy: watch.retiredBy } : {}),
    ...(watch.state === "concluded" && watch.conclusion ? { conclusion: { by: watch.conclusion.by, text: watch.conclusion.text } } : {}),
    ...(watch.nextCheckAt ? { nextCheckAt: watch.nextCheckAt } : {}), ...(watch.cadenceReason && watch.cadenceReason !== "-" ? { cadenceReason: watch.cadenceReason } : {}) };
}

/** Each line's watches for its card (active, paused, proposed; retired ones are in settings). Empty outside the owner's workspace. */
export function loadLineWatches(ctx: AccessContext): Record<string, WatchRow[]> {
  if (!opportunityOwner(ctx)) return {};
  const t = tFor(localeFor(ctx));
  const out: Record<string, WatchRow[]> = {};
  for (const watch of readWatchList(getStore(), ctx.workspaceId)) {
    if (watch.state === "retired" || watch.state === "concluded" || (watch.state === "proposed" && (watch.explore || watch.origin === "scout"))) continue;
    (out[watch.lineId] ??= []).push(watchRow(watch, t));
  }
  return out;
}

export type LessRow = { id: string; at: string; title: string; reason?: string; note?: string; changes: string[]; undone: boolean };
const lessRow = (entry: LessEntry, t: ReturnType<typeof tFor>): LessRow => ({ id: entry.id, at: entry.at, title: entry.title,
  ...(entry.reason ? { reason: t(LESS_REASON_LABEL[entry.reason]) } : {}), ...(entry.note ? { note: entry.note } : {}), changes: entry.changes, undone: Boolean(entry.undoneAt) });

export type OpportunitySettings = { watches: WatchRow[]; retired: WatchRow[]; weekCost: number; exploreShare: number; scout: { runs: number; cost: number; lastRunAt?: string };
  less: LessRow[]; badTimes: string[]; knownHosts: string[] };

/** Settings → 机会代理: every watch, this week's cost and exploration share, retired watches to restore, 少来 adjustments to undo. */
export function loadOpportunitySettings(ctx: AccessContext, now = new Date()): OpportunitySettings | undefined {
  if (!opportunityOwner(ctx)) return undefined;
  const store = getStore();
  const t = tFor(localeFor(ctx));
  const list = readWatchList(store, ctx.workspaceId);
  if (!list.length && !store.listOpportunities(ctx.workspaceId).length) return undefined;
  const week = exploreAccount(opportunityCosts(store, ctx.workspaceId, new Date(now.getTime() - 7 * DAY).toISOString()));
  const scout = readScoutStats(store.getSetting(ctx.workspaceId, SCOUT_STATS_SETTING));
  const tuning = readWatchTuning(store, ctx.workspaceId);
  return {
    watches: list.filter((watch) => watch.state !== "retired" && watch.state !== "concluded").map((watch) => watchRow(watch, t)),
    // Ended ones with the switched-off ones: both restorable, a concluded one shows why it ended.
    retired: list.filter((watch) => watch.state === "retired" || watch.state === "concluded").map((watch) => watchRow(watch, t)),
    weekCost: Math.round(week.total), exploreShare: Math.round(week.share * 100) / 100,
    scout: { runs: scout.runs, cost: Math.round(scout.cost), ...(scout.lastRunAt ? { lastRunAt: scout.lastRunAt } : {}) },
    less: lessLog(store, ctx.workspaceId).slice(-30).reverse().map((entry) => lessRow(entry, t)),
    badTimes: tuning.badTimes.map((item) => `${t(WEEKDAY_LABEL[item.weekday] ?? "")}${t(DAY_PART_LABEL[item.part])}`),
    knownHosts: tuning.knownHosts
  };
}

export type OutOfView = { finds: Array<{ id: string; title: string; organizer: string; url: string; lineId: string; deadline?: string; tags?: AskTag[]; reason?: string;
  /** Why it is here and not in the inbox: a scout find not yet urgent, or one no line holds at the push threshold (§18). */
  because?: "scout" | "relevance" }>;
  watches: WatchRow[]; less: LessRow[] };

/**
 * The weekly review's 视野外 (§17.3): what the scout found that did not have to reach the inbox, the places it proposes to watch, and
 * this week's 少来 adjustments, each undoable. Empty outside the owner's workspace.
 */
export function loadOutOfView(ctx: AccessContext, now = new Date()): OutOfView {
  if (!opportunityOwner(ctx)) return { finds: [], watches: [], less: [] };
  const store = getStore();
  const t = tFor(localeFor(ctx));
  const today = planToday(ctx, now);
  const since = new Date(now.getTime() - 7 * DAY).toISOString();
  const names = lineNames(ctx);
  return {
    finds: surfacedOpportunities(store, ctx.workspaceId, today).filter((row) => !row.inbox).map((row) => {
      const deadline = nextDeadline(row, today);
      return { id: row.id, title: row.title, organizer: row.organizer, url: row.url, lineId: row.lineId, ...(deadline ? { deadline } : {}),
        tags: offerTags(row, names, t), ...(row.reason ? { reason: row.reason } : {}), because: isScoutFind(row) && bestRelevance(row) >= 0.6 ? "scout" as const : "relevance" as const };
    }),
    watches: readWatchList(store, ctx.workspaceId).filter((watch) => watch.state === "proposed" && (watch.explore || watch.origin === "scout")).map((watch) => watchRow(watch, t)),
    less: lessLog(store, ctx.workspaceId).filter((entry) => entry.at >= since).reverse().map((entry) => lessRow(entry, t))
  };
}

// ── What the routes do ──────────────────────────────────────────────────────────────────────────────────────────────

type Result = { ok: true } | { ok: false; code: string };
const NOT_OWNER: Result = { ok: false, code: "OPPORTUNITY_NOT_OWNER" };
const NOT_FOUND: Result = { ok: false, code: "OPPORTUNITY_WATCH_NOT_FOUND" };
const text = (value: unknown, max: number) => typeof value === "string" ? value.trim().slice(0, max) : undefined;

export function changeWatch(ctx: AccessContext, id: string, body: Record<string, unknown>, now = new Date()): Result {
  if (!opportunityOwner(ctx)) return NOT_OWNER;
  const store = getStore();
  const action = body.action;
  if (action === "decide") {
    const decision = body.decision === "active" ? "active" : body.decision === "retired" ? "retired" : undefined;
    if (!decision) return { ok: false, code: "OPPORTUNITY_WATCH_ACTION_UNKNOWN" };
    return decideWatch(store, ctx.workspaceId, ctx.principalId, id, decision, now, text(body.note, 200) ?? "") ? { ok: true } : NOT_FOUND;
  }
  if (action === "state") {
    // `concluded`: the person's 「不用了」 (2026-12-01), the matter is over for them.
    const state = body.state === "active" || body.state === "paused" || body.state === "retired" || body.state === "concluded" ? body.state : undefined;
    if (!state) return { ok: false, code: "OPPORTUNITY_WATCH_ACTION_UNKNOWN" };
    return setWatchState(store, ctx.workspaceId, ctx.principalId, id, state, now, text(body.note, 200) ?? "") ? { ok: true } : NOT_FOUND;
  }
  if (action === "edit") {
    const edit: WatchEdit = {};
    const title = text(body.title, 120), query = text(body.query, 600), judge = text(body.judge, 600);
    if (title) edit.title = title;
    if (query) edit.query = query;
    if (judge !== undefined) edit.judge = judge;
    if (typeof body.everyDays === "number" && Number.isFinite(body.everyDays)) edit.everyDays = body.everyDays;
    if (!Object.keys(edit).length) return { ok: false, code: "OPPORTUNITY_WATCH_EDIT_EMPTY" };
    return editWatch(store, ctx.workspaceId, ctx.principalId, id, edit, now) ? { ok: true } : NOT_FOUND;
  }
  return { ok: false, code: "OPPORTUNITY_WATCH_ACTION_UNKNOWN" };
}

export function addWatch(ctx: AccessContext, body: Record<string, unknown>, now = new Date()): Result & { id?: string } {
  if (!opportunityOwner(ctx)) return NOT_OWNER;
  const lineId = text(body.lineId, 64), title = text(body.title, 120), query = text(body.query, 600);
  if (!lineId || !title || !query) return { ok: false, code: "OPPORTUNITY_WATCH_FIELDS_REQUIRED" };
  if (!identityLines(ctx).some((line) => line.id === lineId)) return { ok: false, code: "OPPORTUNITY_LINE_UNKNOWN" };
  const added = addPersonWatch(getStore(), ctx.workspaceId, ctx.principalId, { lineId, title, query,
    ...(typeof body.everyDays === "number" && Number.isFinite(body.everyDays) ? { everyDays: body.everyDays } : {}) }, now);
  return { ok: true, id: added.id };
}

export function undoLess(ctx: AccessContext, id: string, now = new Date()): Result {
  if (!opportunityOwner(ctx)) return NOT_OWNER;
  return undoLessEntry(getStore(), ctx.workspaceId, ctx.principalId, id, now) ? { ok: true } : { ok: false, code: "OPPORTUNITY_LESS_NOT_FOUND" };
}

/** How many found-and-shown news items or papers of one type, none of them useful in a month, make it quiet. */
export const UNUSED_READING_MIN = 4;
const READING_TYPES: OpportunityType[] = ["news", "paper"];

/**
 * News or papers nobody found useful for a month come less (§7.3 「某类一个月没人点有用，自动降频」): the type joins the quiet types
 * (`holdBack`: only a find at `QUIET_TYPE_RELEVANCE` still comes), undoable from the top bar's undo menu for a day and listed in Settings. One marked useful
 * in the month makes it loud again.
 */
export function quietUnusedReading(ctx: AccessContext, now = appNow()): OpportunityType[] {
  const store = getStore();
  const t = tFor(localeFor(ctx));
  const since = new Date(now.getTime() - 30 * DAY).toISOString();
  const types = new Map(store.listOpportunities(ctx.workspaceId).map((row) => [row.id, opportunityTypeOf(row)]));
  const counts = new Map<OpportunityType, { shown: number; useful: number }>();
  for (const event of store.listEvents(ctx.workspaceId, { type: "opportunity.changed", change: "outcome" })) {
    if (event.createdAt < since) continue;
    const type = types.get(event.entityId);
    const outcome = (event.payload as { outcome?: string }).outcome;
    if (!type || !READING_TYPES.includes(type) || (outcome !== "surfaced" && outcome !== "useful")) continue;
    const count = counts.get(type) ?? { shown: 0, useful: 0 };
    if (outcome === "surfaced") count.shown += 1; else count.useful += 1;
    counts.set(type, count);
  }
  const tuning = readWatchTuning(store, ctx.workspaceId);
  const quiet = tuning.quietTypes ?? [];
  const autoId = (type: OpportunityType) => `auto-unread:${type}`;
  let undone: Record<string, string> = {};
  try { undone = JSON.parse(store.getSetting(ctx.workspaceId, QUIET_UNDONE_SETTING) ?? "{}") as Record<string, string>; } catch { /* none */ }
  const add = READING_TYPES.filter((type) => !quiet.some((item) => item.type === type) && !((undone[autoId(type)] ?? "") >= since)
    && (counts.get(type)?.shown ?? 0) >= UNUSED_READING_MIN && !(counts.get(type)?.useful ?? 0));
  const loud = quiet.filter((item) => item.id.startsWith("auto-unread:") && (counts.get(item.type)?.useful ?? 0) > 0).map((item) => item.id);
  if (!add.length && !loud.length) return [];
  store.setSetting(ctx.workspaceId, WATCH_TUNING_SETTING, JSON.stringify({ ...tuning,
    quietTypes: [...quiet.filter((item) => !loud.includes(item.id)), ...add.map((type) => ({ id: autoId(type), type }))] }));
  if (add.length) recordOp(ctx, t("一个月没标「有用」，少来{{types}}", { types: add.map((type) => t(TYPE_LABEL[type])).join(localeFor(ctx) === "en" ? ", " : "、") }),
    { kind: "opportunity.unquiet", ids: add.map(autoId) });
  return add;
}
