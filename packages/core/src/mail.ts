/**
 * The person's mailbox as Crossline sees it (docs/personal-agent.md, 2026-10-19): accounts read over IMAP, read-only, the password in
 * the worker's secret store and never in the ledger. New mail is sorted once by a cheap model run (`crossline-inbox-triage:mail`): something
 * the person has to do or a date becomes a line in their inbox — planned like anything they type — a reply from someone they were
 * waiting on brings that wait forward, and the rest is left alone. What is kept is the sender, subject, date and opening lines of the
 * newest messages, and what was done with each; never the full text, which is read from the server when a run needs it.
 */
import { tFor, type Locale } from "./i18n";
import { MAIL_MEET_SHAPE, type MailMeetReading } from "./mail-events";
import { BOOKABLE_EVENTS, INCOME_CATEGORIES, MONEY_EVENTS, MONEY_INSTRUMENTS, SPEND_CATEGORIES, type MoneyReading } from "./money-events";

export const MAIL_ACCOUNTS_SETTING = "mail.accounts";
/** What the sorting did with each recent message, newest last (at most `MAIL_LOG_KEEP`). */
export const MAIL_LOG_SETTING = "mail.log";
export const MAIL_LOG_KEEP = 120;
/** New mail is looked at this often. */
export const MAIL_CHECK_MINUTES = 15;
/** Lines one pass may put in the inbox: a flood of mail must not become a flood of tasks. */
export const MAIL_INBOX_PER_PASS = 5;

export type MailAccount = {
  id: string; address: string; label: string; host: string; port: number;
  /** New mail is sorted (inbox lines, waits brought forward). Off: only read when the assistant or an automation asks. */
  triage: boolean;
  /** A bank or shop mail's amount becomes a wealth record (docs/domain-lines.md). On unless set to false; needs `triage`. */
  bookkeeping?: boolean;
  addedAt: string; uidValidity?: string; lastUid?: number; lastCheckedAt?: string;
  lastError?: { code: string; message: string; at: string };
  /** When the sent folder was last looked for and not found (no special-use flag, no usual name): answers there cannot close drafts. */
  noSentFolder?: string;
};
/** `needs_reply`: sorted as `reply` with no wait behind it — the sender expects an answer from the person (a draft may follow). */
/**
 * `known`: the ledger already has it (the task or time item named in the title). `unlisted`: a to-do that serves none of the person's
 * milestones or lines — not created, not shown anywhere but here (the owner, round 1: 「都不要」).
 */
export type MailLogKind = MailTriageKind | "needs_reply" | "known" | "unlisted";
export type MailLogEntry = { accountId: string; uid: number; from: string; subject: string; date: string; kind: MailLogKind; title: string; at: string;
  /** The message's own key (`mailMessageKey`): the same mail in a second mailbox is not sorted again. Absent on entries written before. */
  key?: string;
  /**
   * How much of the person's attention it got (`MailNotice`, 2026-12-01). `know` entries are what the morning brief's mail line reads;
   * absent on entries written before (read as `log`).
   */
  notice?: MailNotice };

/**
 * How much of the person's attention a mail is worth (the owner's decision of 2026-12-01: 「大部分异常登录、陌生扣款也不要报告；只报告要我做事的，
 * 或真有用的信息；默认只记录」). The model judges it per mail; code only maps it to a home (`mailHome`):
 * - `act`: a person or organisation asks the person, in this mail, to do something only they can do (reply, decide, pay, submit, attend,
 *   confirm a change they did not make) and leaving it costs them — pushed at once (2026-12-01, 「要我处理的当场推送」).
 * - `know`: nothing to do, but genuinely useful to the person's own lines and milestones — one line in the next morning brief, never pushed.
 * - `log`: everything else, the default — kept in the mail log only: an app's automatic reminder of something already known, receipts and
 *   confirmations (evidence), ordinary login, charge, statement and renewal notices, everything miscellaneous.
 */
export type MailNotice = "act" | "know" | "log";
export const MAIL_NOTICES: readonly MailNotice[] = ["act", "know", "log"];

/**
 * One key for a message wherever it arrives (docs/mail-bookkeeping.md §4.3, layer 0): its Message-ID, else its sender, subject, minute
 * and opening. The same mail forwarded to a second connected mailbox, or re-sent by the provider, is one message.
 */
export function mailMessageKey(message: { messageId?: string | undefined; fromAddress?: string | undefined; subject: string; date: string; snippet?: string | undefined }): string {
  const id = (message.messageId ?? "").trim().replace(/^<|>$/g, "").toLowerCase();
  const basis = id ? `id:${id}` : `h:${(message.fromAddress ?? "").toLowerCase()}|${message.subject.trim()}|${message.date.slice(0, 16)}|${(message.snippet ?? "").slice(0, 200)}`;
  // Two 32-bit FNV-1a passes (forwards and backwards) and the length: no crypto here, since core also runs in the browser.
  let forward = 0x811c9dc5, backward = 0x811c9dc5;
  for (let index = 0; index < basis.length; index += 1) {
    forward = Math.imul(forward ^ basis.charCodeAt(index), 0x01000193) >>> 0;
    backward = Math.imul(backward ^ basis.charCodeAt(basis.length - 1 - index), 0x01000193) >>> 0;
  }
  return `${id ? "m" : "h"}${forward.toString(36)}${backward.toString(36)}${basis.length.toString(36)}`;
}

/** The name a sender goes by: 「PayPal」 from `PayPal <service@paypal.com>`, the address when there is no other name. */
export const senderName = (from: string): string => {
  const first = from.split(",")[0]?.trim() ?? "";
  const named = /^(.*?)\s*<([^>]*)>?$/.exec(first);
  return (named?.[1]?.replace(/^"|"$/g, "").trim() || named?.[2]?.trim() || first).slice(0, 60);
};

export function readMailAccounts(raw: string | null | undefined): MailAccount[] {
  try { const parsed = JSON.parse(raw ?? "[]") as MailAccount[]; return Array.isArray(parsed) ? parsed.filter((item) => item && typeof item.id === "string") : []; }
  catch { return []; }
}
export function readMailLog(raw: string | null | undefined): MailLogEntry[] {
  try { const parsed = JSON.parse(raw ?? "[]") as MailLogEntry[]; return Array.isArray(parsed) ? parsed : []; } catch { return []; }
}

/**
 * Where the person makes the password a mailbox needs, for providers that have one page for it (2026-10-19, the owner's request: send a
 * Gmail user straight there). `authuser` picks the typed account when the browser is signed in to several; Google shows its own account
 * chooser otherwise. The app-password page exists only once two-step verification is on, hence the second address.
 */
export type AppPasswordPage = { provider: string; url: string; setupUrl: string; setupLabel: string; hint: string };
export function appPasswordPage(address: string, locale?: Locale): AppPasswordPage | undefined {
  const t = tFor(locale);
  const trimmed = address.trim().toLowerCase();
  const domain = trimmed.split("@")[1] ?? "";
  if (domain !== "gmail.com" && domain !== "googlemail.com") return undefined;
  const account = /^[^\s@]+@[^\s@]+$/.test(trimmed) ? `?authuser=${encodeURIComponent(trimmed)}` : "";
  return { provider: "Gmail", url: `https://myaccount.google.com/apppasswords${account}`,
    setupUrl: `https://myaccount.google.com/signinoptions/twosv${account}`, setupLabel: t("还没开两步验证？先开启"),
    hint: t("Gmail 不收 Google 登录密码。在打开的页面里起个名字（如 Crossline）并创建，把显示的 16 位密码粘贴到上面，空格可以带着。") };
}

/**
 * `opportunity`: an event, competition, programme or opening the person could sign up or apply for (docs/opportunity-agent.md §6).
 * `travel`: a booking confirmation (flight, train, hotel) of a future trip, read into `trip` with the mail's own sentence (§17.6 c).
 * `reminder`: something the mail only asks the person to look at or check (an unusual charge, a payment received, a provider's notice),
 * said once as a reminder and never planned as a task. The triage Skill judges it in any language (2026-11-22; it used to be a Chinese
 * title-verb regex over `todo`).
 */
export type MailTriageKind = "todo" | "reminder" | "date" | "event" | "reply" | "transaction" | "opportunity" | "travel" | "info" | "ignore";
export const MAIL_TRIAGE_KIND_LABEL: Record<MailTriageKind | "needs_reply" | "known" | "unlisted", string> = { todo: "待办", reminder: "提醒", date: "日期", event: "活动", reply: "回复了等待项", transaction: "记账",
  opportunity: "机会", travel: "行程", info: "知悉", ignore: "略过", needs_reply: "需要回复", known: "已在账本里", unlisted: "未列入" };
/** Where a booking takes the person: city and country, the first and last day there, and the sentence of the mail that says so. */
export type MailTrip = { city: string; country: string; from: string; to: string; quote: string };
/**
 * `money` is filled for any mail about money (docs/mail-bookkeeping.md §4.1): which event it is, and the amount, currency, merchant, day,
 * order numbers and card digits exactly as the mail shows them. Code books only the events where money moved, and checks every field
 * against the mail's own text (`moneyEventFromMail`); `event` "" and the rest empty when the mail is not about money.
 */
export type MailTriage = { items: Array<{ uid: number; kind: MailTriageKind; title: string; waitingId: string; why: string; money: MoneyReading;
  /** `MailNotice`; optional only for answers recorded before 2026-12-01 (`noticeOf` reads those). */
  notice?: MailNotice;
  /**
   * Read against the ledger brief (docs/plans/near-term-and-mail-bar-1120.md §3.2), for `todo`, `date` and `event`; empty for the other kinds.
   * `serves`: the milestone id it bears on, `line:<id>` for a line's long-term goal, or `none`. `known`: the id of the open or done task or
   * the time item it already is. `courseStaff`: sent by an instructor, TA or course office of the person's course. `due`: the day it is due,
   * YYYY-MM-DD, or empty. Optional only for answers recorded before 2026-11-20.
   */
  serves?: string; known?: string; courseStaff?: boolean; due?: string;
  /** Filled for `travel`, empty strings otherwise; optional here only for answers recorded before it existed. */
  trip?: MailTrip;
  /** Filled for `event` (a talk, info session, activity or meeting at a set time; `mail-events.ts`), empty otherwise; optional for older answers. */
  meet?: MailMeetReading }> };

export const MAIL_TRIAGE_SCHEMA = {
  type: "object", additionalProperties: false, required: ["items"], properties: {
    items: { type: "array", maxItems: 40, items: { type: "object", additionalProperties: false,
      required: ["uid", "kind", "notice", "title", "waitingId", "why", "serves", "known", "courseStaff", "due", "money", "trip", "meet"], properties: {
      uid: { type: "integer", minimum: 1 },
      kind: { type: "string", enum: ["todo", "reminder", "date", "event", "reply", "transaction", "opportunity", "travel", "info", "ignore"] },
      notice: { type: "string", enum: [...MAIL_NOTICES] },
      title: { type: "string", maxLength: 140 },
      waitingId: { type: "string", maxLength: 128 },
      why: { type: "string", maxLength: 800 },
      serves: { type: "string", maxLength: 140 },
      known: { type: "string", maxLength: 200 },
      courseStaff: { type: "boolean" },
      due: { type: "string", maxLength: 10 },
      money: { type: "object", additionalProperties: false,
        required: ["event", "amount", "amountLabel", "currency", "merchant", "category", "occurredOn", "refs", "last4", "instrument"], properties: {
        event: { type: "string", enum: [...MONEY_EVENTS] },
        amount: { type: "number", minimum: 0 },
        amountLabel: { type: "string", maxLength: 40 },
        currency: { type: "string", maxLength: 8 },
        merchant: { type: "string", maxLength: 60 },
        category: { type: "string", enum: ["", ...SPEND_CATEGORIES, ...INCOME_CATEGORIES] },
        occurredOn: { type: "string", maxLength: 10 },
        refs: { type: "array", maxItems: 4, items: { type: "string", maxLength: 60 } },
        last4: { type: "string", maxLength: 4 },
        instrument: { type: "string", enum: [...MONEY_INSTRUMENTS] } } },
      trip: { type: "object", additionalProperties: false, required: ["city", "country", "from", "to", "quote"], properties: {
        city: { type: "string", maxLength: 80 }, country: { type: "string", maxLength: 60 },
        from: { type: "string", maxLength: 10 }, to: { type: "string", maxLength: 10 }, quote: { type: "string", maxLength: 1200 } } },
      meet: MAIL_MEET_SHAPE } } } }
} as const;

/**
 * Keeps only answers that can be acted on: a known message, a title for what goes in the inbox, an open wait for a reply. A `reply` with
 * an empty `waitingId` is a message whose sender expects the person's answer and is waiting on nobody's wait (it may get a draft).
 */
// Repair messages to the triage Skill, not interface text.
/* i18n-ignore-start */
/** The ids the ledger brief named (`ledger-brief.ts`): `serves` and `known` must be one of them. */
export type TriageLedgerIds = { milestones: ReadonlySet<string>; lines: ReadonlySet<string>; known: ReadonlySet<string> };
const ADDS: readonly MailTriageKind[] = ["todo", "date", "event"];
/**
 * The one semantic floor code keeps (the owner, round 2: 「保留保底」): a mail from course staff with a due day is never dropped as
 * information or as serving nothing — it is a task, a date, an event, or something the ledger already has.
 */
export const courseStaffFloorBroken = (item: Pick<MailTriage["items"][number], "kind" | "serves" | "known" | "courseStaff" | "due">) =>
  item.courseStaff === true && /^\d{4}-\d{2}-\d{2}$/.test(item.due ?? "") && !item.known && (!ADDS.includes(item.kind) || item.serves === "none");

export function validateMailTriage(value: unknown, uids: number[], waitingIds: string[], ledger?: TriageLedgerIds): MailTriage {
  const answer = value as MailTriage | undefined;
  if (!answer || !Array.isArray(answer.items)) throw Object.assign(new Error("MAIL_TRIAGE_INVALID"), { detail: "items 必须是数组" });
  const problems: string[] = [];
  const seen = new Set<number>();
  for (const item of answer.items) {
    if (!uids.includes(item.uid)) problems.push(`uid ${item.uid} 不是这次给出的邮件`);
    else if (seen.has(item.uid)) problems.push(`uid ${item.uid} 重复`);
    seen.add(item.uid);
    if ((item.kind === "todo" || item.kind === "reminder" || item.kind === "date") && !item.title.trim()) problems.push(`uid ${item.uid} 是${MAIL_TRIAGE_KIND_LABEL[item.kind]}却没有 title`);
    if (item.kind === "reply" && item.waitingId && !waitingIds.includes(item.waitingId)) {
      problems.push(`uid ${item.uid} 的 waitingId「${item.waitingId}」不是正在等的事项（需要本人回复、不是在等的回信时 waitingId 留空）`);
    }
    if (item.money && BOOKABLE_EVENTS.includes(item.money.event) && !(item.money.amount > 0)) problems.push(`uid ${item.uid} 的 money.event 是 ${item.money.event} 却没有 amount`);
    if (item.kind === "event") {
      const meet = item.meet;
      if (!item.title.trim() || !meet || !/^\d{4}-\d{2}-\d{2}$/.test(meet.date) || !/^\d{2}:\d{2}$/.test(meet.start) || !meet.quote.trim()) {
        problems.push(`uid ${item.uid} 是活动却缺 meet：title、date（YYYY-MM-DD）、start（HH:MM）和邮件原文 quote 都要有；没有具体时间的不是活动`);
      }
    }
    if (ledger && ADDS.includes(item.kind)) {
      const serves = item.serves ?? "";
      const line = serves.startsWith("line:") ? serves.slice(5) : "";
      if (serves !== "none" && !ledger.milestones.has(serves) && !(line && ledger.lines.has(line))) {
        problems.push(`uid ${item.uid} 的 serves「${serves}」不是账本简报里进行中的里程碑 id，也不是 line:<主线 id>；都对不上就写 none`);
      }
      if (item.known && !ledger.known.has(item.known)) problems.push(`uid ${item.uid} 的 known「${item.known}」不是账本简报里的任务或时间项 id；不是已有的就留空`);
    }
    if (item.due && !/^\d{4}-\d{2}-\d{2}$/.test(item.due)) problems.push(`uid ${item.uid} 的 due 要写成 YYYY-MM-DD，没有截止就留空`);
    if (ledger && courseStaffFloorBroken(item)) {
      problems.push(`uid ${item.uid} 是课程教师发的、有截止日（${item.due}）的邮件：只能是 todo、date 或 event，serves 不能是 none；账本里已经有了就把那一项的 id 写进 known`);
    }
    if (item.kind === "event" && ledger && !["must", "likely", "optional"].includes(item.meet?.attend ?? "")) {
      problems.push(`uid ${item.uid} 是活动却缺 meet.attend（must、likely 或 optional）`);
    }
    if (item.kind === "travel") {
      const trip = item.trip;
      if (!trip?.city.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(trip.from) || !/^\d{4}-\d{2}-\d{2}$/.test(trip.to) || trip.to < trip.from || !trip.quote.trim()) {
        problems.push(`uid ${item.uid} 是行程却缺 trip：city、from 与 to（YYYY-MM-DD，to 不早于 from）和邮件原文 quote 都要有`);
      }
    }
  }
  if (problems.length) throw Object.assign(new Error("MAIL_TRIAGE_INVALID"), { detail: problems.slice(0, 6).join("；") });
  return answer;
}
/* i18n-ignore-end */

/** The notice of an answer; one recorded before 2026-12-01 has none, and is read as what reached the person then. */
export const noticeOf = (item: Pick<MailTriage["items"][number], "kind" | "notice">): MailNotice =>
  item.notice ?? (["todo", "date", "reply", "reminder"].includes(item.kind) ? "act" : "log");

/**
 * Where a sorted mail goes (2026-12-01). `capture`: a line in the inbox, planned like anything typed. `draft`: a reply draft and one message.
 * `nudge`: one message in the bell and the 小帮手. `brief`: one line in the next morning brief. `log`: the mail log only. `path`: the kind's
 * own path (an event, a reply to a wait, a transaction, a trip, an opportunity, ignore).
 * `urgent`: the person is told at once, pushed (the owner, 2026-12-01: 「要我处理的当场推送，只是杂项和 app 提醒不要推送」) — every mail whose
 * notice is `act`, whatever its due day. Reminders and evidence (an app's automatic reminder, a receipt, a confirmation) are the model's
 * `log`, never `act`. A mail from course staff with a due day is always a capture, whatever the notice: scheduled silently when it is not
 * `act` (the owner's 「保留保底」).
 */
export type MailHome = "capture" | "draft" | "nudge" | "brief" | "log" | "path";
export function mailHome(item: Pick<MailTriage["items"][number], "kind" | "notice" | "waitingId" | "courseStaff" | "due">): { home: MailHome; urgent: boolean } {
  const act = noticeOf(item) === "act";
  const quiet = noticeOf(item) === "know" ? "brief" : "log";
  const dated = /^\d{4}-\d{2}-\d{2}$/.test(item.due ?? "");
  switch (item.kind) {
    case "todo": case "date":
      return act ? { home: "capture", urgent: true } : { home: item.courseStaff === true && dated ? "capture" : quiet, urgent: false };
    case "reply":
      return item.waitingId ? { home: "path", urgent: false } : act ? { home: "draft", urgent: true } : { home: quiet, urgent: false };
    case "reminder":
      return act ? { home: "nudge", urgent: true } : { home: quiet, urgent: false };
    case "info":
      return { home: quiet, urgent: false };
    default:
      return { home: "path", urgent: false };
  }
}

/**
 * Mail that needs the person's reply (docs/personal-agent.md §3.1, 2026-10-19): a cheap run drafts an answer, the draft is kept as a file in
 * the account's own folder under the data directory — the only place the text of either message is kept — and the person is told who wrote,
 * about what, why it wants an answer and what the draft says, with buttons to open or copy it, mark it answered or not needing one. Nothing
 * is ever sent: there is no sending path anywhere in Crossline, and the draft says so in its first line. The ledger keeps only metadata
 * (`MAIL_REPLIES_SETTING` and `mail.reply.*` events).
 */
export const MAIL_REPLY_DRAFTS_SETTING = "mail.replyDrafts";
/** The drafts written, newest last (metadata only; the text is in the file named by `file`). */
export const MAIL_REPLIES_SETTING = "mail.replies";
export const MAIL_REPLIES_KEEP = 60;
/** At most this many drafts a day for each mailbox: a flood of mail must not become a flood of drafts and messages. */
export const MAIL_DRAFTS_PER_ACCOUNT_DAY = 5;
/** The nudge kind of these messages: 「少问这类」 mutes it for a week, like any other kind. */
export const MAIL_REPLY_NUDGE_KIND = "mail_reply";
/** The line every draft starts with (and the reason a copy of the body leaves it out), in the draft's language (`draftNote`). */
export const MAIL_DRAFT_NOTE = "由助手起草，需本人确认后自行发送。Crossline 不会发送这封邮件。";
export const draftNote = (locale?: Locale) => tFor(locale)(MAIL_DRAFT_NOTE);

export const replyDraftsOn = (raw: string | null | undefined) => raw !== "off";

export type MailReplyDraft = {
  id: string; accountId: string; uid: number; uidValidity: string; messageId: string;
  from: string; fromAddress: string; subject: string; date: string;
  /** Why it wants an answer (the drafter's words, short). */
  why: string;
  /** What the draft says, two to four short lines (shown in the message; the draft itself is only in the file). */
  points: string[];
  /** The day the sender asked for an answer by, YYYY-MM-DD, or "". */
  replyBy: string;
  /** The draft file's name inside the account's drafts folder. */
  file: string;
  createdAt: string;
  /** When the person was told (absent while quiet hours or a busy moment held it back). */
  notifiedAt?: string;
  remindedAt?: string;
  /** The conversation messages that told the person, so closing the draft closes their buttons too. */
  messageIds?: string[];
};
export type MailReplyClosure = { how: "replied" | "dismissed"; by: "person" | "sent_found"; at: string };

export function readMailReplies(raw: string | null | undefined): MailReplyDraft[] {
  try { const parsed = JSON.parse(raw ?? "[]") as MailReplyDraft[]; return Array.isArray(parsed) ? parsed.filter((item) => item && typeof item.id === "string") : []; }
  catch { return []; }
}

export type MailReplyDraftAnswer = { needsReply: boolean; why: string; subject: string; body: string; points: string[]; replyBy: string };
export const MAIL_REPLY_DRAFT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["needsReply", "why", "subject", "body", "points", "replyBy"], properties: {
    needsReply: { type: "boolean" },
    why: { type: "string", maxLength: 800 },
    subject: { type: "string", maxLength: 200 },
    body: { type: "string", maxLength: 16000 },
    points: { type: "array", maxItems: 4, items: { type: "string", maxLength: 400 } },
    replyBy: { type: "string", maxLength: 10 } }
} as const;

/** Words a draft may not use about itself: it is never sent by anyone but the person, so it never says it was. */
const CLAIMS_SENT = /已(为你|替你|代你)?(发送|发出|回复了)|I have sent|has been sent/i;
// Repair messages to the drafter Skill, not interface text.
/* i18n-ignore-start */
export function validateMailReplyDraft(value: unknown): MailReplyDraftAnswer {
  const answer = value as MailReplyDraftAnswer | undefined;
  if (!answer || typeof answer.needsReply !== "boolean") throw Object.assign(new Error("MAIL_REPLY_DRAFT_INVALID"), { detail: "needsReply 必须是布尔值" });
  const problems: string[] = [];
  if (!answer.why.trim()) problems.push("why 不能为空");
  if (answer.replyBy && !/^\d{4}-\d{2}-\d{2}$/.test(answer.replyBy)) problems.push(`replyBy「${answer.replyBy}」须是 YYYY-MM-DD 或空`);
  if (answer.needsReply) {
    if (!answer.body.trim()) problems.push("需要回复时 body 不能为空");
    if (!answer.points.some((point) => point.trim())) problems.push("需要回复时 points 至少一条");
    if (CLAIMS_SENT.test(answer.body) || answer.points.some((point) => CLAIMS_SENT.test(point))) problems.push("草稿不能说已经发送：它只由本人确认后自己发");
  }
  if (problems.length) throw Object.assign(new Error("MAIL_REPLY_DRAFT_INVALID"), { detail: problems.join("；") });
  return { ...answer, points: answer.points.map((point) => point.trim()).filter(Boolean).slice(0, 4) };
}

const BODY_MARK = "正文：";
/* i18n-ignore-end */
/** The body's heading in an English draft; `draftBodyOf` reads either, so a draft written before a switch still copies. */
const BODY_MARK_EN = "Body:";
/** The draft file: the note first, then whom it answers and the subject, then the body to copy. In the workspace's language. */
export function draftFileText(draft: Pick<MailReplyDraft, "from" | "subject" | "date">, answer: Pick<MailReplyDraftAnswer, "subject" | "body">, locale?: Locale): string {
  const t = tFor(locale);
  const subject = answer.subject.trim() || (/^(re|回复)[:：]/i.test(draft.subject) ? draft.subject : `Re: ${draft.subject}`);
  return [`> ${draftNote(locale)}`, "", t("回复：{{from}}（{{day}} 来信「{{subject}}」）", { from: draft.from, day: draft.date.slice(0, 10), subject: draft.subject || t("无主题") }),
    t("主题：{{subject}}", { subject }), "", locale === "en" ? BODY_MARK_EN : BODY_MARK, "", answer.body.trim(), ""].join("\n");
}
/** What 「复制草稿」 puts on the clipboard: the body alone, without the note and the heading lines. */
export function draftBodyOf(fileText: string): string {
  for (const mark of [BODY_MARK, BODY_MARK_EN]) {
    const at = fileText.indexOf(`\n${mark}\n`);
    if (at >= 0) return fileText.slice(at + mark.length + 2).trim();
  }
  return fileText.trim();
}

/**
 * Why a message about a draft is held back now, or undefined when it may be said: the nudges' own rules (docs/one-input.md §5) — never
 * at night (before 08:00 or from 23:00 on the person's clock), never while they are busy (the timer runs, a calendar event is under way,
 * they answered something in the last twenty minutes), nothing at the 「关闭」 level, nothing while 「少问这类」 holds.
 */
export function mailReplyQuiet(input: { clock: string; timerRunning: boolean; inMeeting: boolean; answeredRecently: boolean; level: string; muted: boolean }): string | undefined {
  if (input.level === "off") return "notify_off";
  if (input.muted) return "muted";
  if (input.clock < "08:00" || input.clock >= "23:00") return "night";
  if (input.timerRunning || input.inMeeting || input.answeredRecently) return "busy";
  return undefined;
}

/** The nudge a `reminder` mail becomes: said once, never planned (on the real account each check-a-notice mail had become a task, 2026-10-27). */
export const MAIL_CHECK_NUDGE_KIND = "mail_check";


