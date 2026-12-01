import { spawn } from "node:child_process";
import { ATTENTION_SNAPSHOT, MAIL_LOG_SETTING, readMailLog, isSystemReport, pushPolicyOf, AVAILABILITY_PROPOSED_SETTING, AVAILABILITY_SETTING, BRIEF_TIME_SETTING, QUIET_HOURS_SETTING, inQuiet, inferWorkState, isClock, quietHoursOf, monthDay, resolveAvailability, tFor, type ActivitySegment, type AvailabilityWindow, type Locale } from "@crossline/core";
import { readWatchList, surfacedOpportunities, type CrosslineStore } from "@crossline/db";
import { opportunityAgentOn } from "./opportunities";
import { ownerOf } from "./owner";
import { ACTIVITY_DETAIL_CONSENT } from "./activity-recorder";
import { localeOf } from "./locale";
import { unconfirmedWorkYesterday } from "./time-drafts";

/**
 * Desktop notifications, in the rhythm the person chose: one morning brief, and single messages only when
 * something would otherwise be missed today — never a stream. The reasoning is alarm fatigue: clinicians
 * shown 100–200 alerts a day override about nine in ten, so a notification has to be rare to be read.
 * Work-block starts are not notified here; the Crossline calendar's own reminders cover those.
 */
export type NotifyLevel = "off" | "less" | "normal" | "more";
export const NOTIFY_LEVEL_SETTING = "notify.level";
const URGENT_PER_DAY: Record<NotifyLevel, number> = { off: 0, less: 0, normal: 2, more: 5 };
/** The web writes its snapshot every ten minutes; one older than half an hour means the web is not running. */
const ATTENTION_FRESH_MS = 30 * 60_000;

export type PlannedNotification = { key: string; title: string; body: string; path: string; kind: "brief" | "urgent";
  /** The urgent items one batched notification stands for: each is recorded as sent with it (kind `covered`, not counted again). */
  covers?: string[] };

export type NotifyInput = {
  /** Local date and clock (`YYYY-MM-DD`, `HH:MM`) and weekday (0 = Sunday) in the person's zone. */
  today: string; clock: string; weekday: number;
  level: NotifyLevel;
  windows: AvailabilityWindow[];
  /** The person's quiet hours (`notify.quietHours`): nothing urgent is sent inside them. Omitted = none. */
  quiet?: { from: string; to: string };
  /** When the morning brief goes out (`notify.briefTime`); omitted = the day's first available hour. */
  briefAt?: string;
  /** Keys already sent (each key carries its own day where it should repeat daily). */
  sent: Set<string>;
  /** Single (non-brief) messages already sent today: the daily cap counts them. */
  urgentSentToday: number;
  pending: number;
  dueSoon: Array<{ id: string; title: string; deadline: string; daysLeft: number }>;
  gateRefusals: Array<{ id: string; title: string; message: string }>;
  /** Work blocks that ended last night after the quiet hours began and were never confirmed (the brief says how many). */
  unconfirmedLastNight?: number;
  /** Yesterday's 拟计时 drafts not yet decided (the brief says only how many; no message of their own). */
  unconfirmedWork?: number;
  /**
   * What the system did or found since the last brief and only listed, never pushed (`isSystemReport`): the brief's one line is the
   * collected push of all of them (the owner's answers of 2026-11-20, A3–A4).
   */
  reports?: number;
  /**
   * Mail the triage judged worth knowing and asking nothing (`notice: know`, 2026-12-01) since yesterday's brief: its one home is this
   * line (never pushed on its own, never on Today). Titles, newest last.
   */
  mailToKnow?: string[];
  /**
   * The web's open asks (`lib/asks.ts`), when its snapshot is fresh. They then replace the three lists above as the
   * source of urgent messages — one definition of "needs you" for the badge, the brief and the desktop — and only an
   * ask that would cost a deadline within two days (`urgency: "now"`) interrupts.
   */
  asks?: Array<{ id: string; title: string; urgency: "now" | "soon" | "later"; path: string }>;
  /** The workspace's language: every message is written in it (omitted = Chinese). */
  locale?: Locale;
  /**
   * The opportunity agent (docs/opportunity-agent.md §7): offers found since yesterday that wait on the person and needs whose preparation
   * starts today, said in the brief. `closingToday` is no longer pushed (2026-11-20: opportunities are never pushed; one the person chose
   * to do is a task, and its own schedule reminds).
   */
  opportunities?: { fresh: Array<{ id: string; title: string; deadline?: string | undefined }>; prepToday: Array<{ id: string; title: string }>;
    closingToday: Array<{ id: string; title: string }> };
};

const inWindow = (input: NotifyInput) => input.windows.some((window) => window.days.includes(input.weekday)
  && window.start <= input.clock && input.clock < window.end);
const firstStart = (input: NotifyInput) => input.windows.filter((window) => window.days.includes(input.weekday))
  .map((window) => window.start).sort()[0];

/** Which notifications are due now. Pure: the clock, the settings and what was already sent decide everything. */
export function planNotifications(input: NotifyInput): PlannedNotification[] {
  if (input.level === "off") return [];
  const t = tFor(input.locale);
  const sep = input.locale === "en" ? "; " : "；";
  const out: PlannedNotification[] = [];
  const start = input.briefAt ?? firstStart(input);
  const briefKey = `brief:${input.today}`;
  // A morning brief belongs to the morning: from the first available hour for four hours. Turned on at 20:00 for the
  // first time (the day this was deployed), it used to send "today's" brief in the evening.
  const [h, m] = (start ?? "00:00").split(":").map(Number);
  const briefEnd = `${String(Math.min(23, h! + 4)).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  if (start && input.clock >= start && input.clock < briefEnd && !input.sent.has(briefKey)) {
    // 「到了吗」 is a decision, and a decision's one home is 待确认 (P10, 2026-11-20): counted in 「N 项待决定」, not said again here.
    const lines = [
      ...input.dueSoon.map((item) => item.daysLeft === 0 ? t("今天到期：{{title}}", { title: item.title })
        : t("{{count}} 天后到期：{{title}}", { count: item.daysLeft, title: item.title })),
      ...(input.asks ?? []).filter((ask) => ask.urgency === "now" && !ask.id.startsWith("wait:")).map((ask) => t("待决：{{title}}", { title: ask.title }))
    ].slice(0, 3);
    const found = input.opportunities?.fresh ?? [];
    // One count, not titles (§7.3, 2026-11-21): opportunities, news and papers are gathered in the weekly review's 「机会与动态」.
    const offers = found.length ? [t("新机会与动态 {{count}} 条，见周复盘", { count: found.length })] : [];
    const prep = (input.opportunities?.prepToday ?? []).slice(0, 1).map((item) => t("今天该开始准备：{{title}}", { title: item.title }));
    const known = input.mailToKnow ?? [];
    const mail = known.length ? [t("值得知道的邮件 {{count}} 封：{{titles}}", { count: known.length,
      titles: known.slice(-2).join(input.locale === "en" ? "; " : "、") + (known.length > 2 ? "…" : "") })] : [];
    out.push({ key: briefKey, kind: "brief", path: "/", title: t("今天的 Crossline"),
      body: [...lines, ...offers, ...prep, ...mail, input.unconfirmedLastNight ? t("昨晚 {{count}} 块待确认", { count: input.unconfirmedLastNight }) : "",
        input.unconfirmedWork ? t("昨天有 {{count}} 段没确认的工作时间", { count: input.unconfirmedWork }) : "",
        input.pending ? t("{{count}} 项待决定", { count: input.pending }) : "",
        input.reports ? t("系统做了 {{count}} 件事，在提醒里可看、可撤销", { count: input.reports }) : ""].filter(Boolean).join(sep) || t("今日无到期事项。") });
  }
  if (!inWindow(input) || (input.quiet && inQuiet(input.clock, input.quiet))) return out;
  const due = input.dueSoon.filter((item) => item.daysLeft <= 1).map((item) => ({ key: `due:${item.id}:${input.today}`, kind: "urgent" as const, path: "/milestones",
    title: item.daysLeft === 0 ? t("今天到期：{{title}}", { title: item.title }) : t("明天到期：{{title}}", { title: item.title }),
    body: t("截止 {{deadline}}。", { deadline: input.locale === "en" ? monthDay("en", item.deadline) : item.deadline }) }));
  const urgent: PlannedNotification[] = (input.asks
    ? [...input.asks.filter((ask) => ask.urgency === "now").map((ask) => ({ key: `ask:${ask.id}:${input.today}`, kind: "urgent" as const, path: ask.path,
      title: ask.title, body: t("关系到两天内的截止。打开 Crossline 选一个答案，或者让它明天再问。") })), ...due]
    : [
      ...due,
      // A gate *run* that did not happen (logged out, quota): not a verdict on the work, and no longer titled as one.
      ...input.gateRefusals.map((item) => ({ key: `gate:${item.id}`, kind: "urgent" as const, path: "/approvals",
        title: t("验收没跑成：{{title}}", { title: item.title }), body: item.message.slice(0, 120) }))
    ]).filter((item) => !input.sent.has(item.key));
  const left = Math.max(0, URGENT_PER_DAY[input.level] - input.urgentSentToday);
  if (urgent.length < 2 || !left) return [...out, ...urgent.slice(0, left)];
  // Several at once go out as one (2026-11-05, docs/hosted-hardening.md §5): two pushes a minute apart each said one thing and used the
  // day's whole allowance, and the third waited for the next morning. One message lists the first three and opens 待确认, where all are.
  const covers = urgent.map((item) => item.key);
  const shown = urgent.slice(0, 3).map((item) => item.title);
  return [...out, { key: `urgent:${input.today}:${covers.length}:${covers[0]}`, kind: "urgent", path: "/approvals", covers,
    title: t("{{count}} 件事等着决定", { count: urgent.length }),
    body: [...shown, ...(urgent.length > 3 ? [t("还有 {{count}} 件", { count: urgent.length - 3 })] : [])].join(sep) }];
}

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Shows one Windows toast through the WinRT API already on the machine — no package to install. Clicking it
 * opens the page it names in the browser. The script is passed encoded, so nothing in a title can break out
 * of it as PowerShell.
 */
export function showToast(title: string, body: string, url: string): Promise<boolean> {
  if (process.platform !== "win32") return Promise.resolve(false);
  const template = `<toast activationType="protocol" launch="${xml(url)}"><visual><binding template="ToastGeneric"><text>${xml(title)}</text><text>${xml(body)}</text></binding></visual></toast>`;
  const script = [
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null",
    "$doc = New-Object Windows.Data.Xml.Dom.XmlDocument",
    `$doc.LoadXml([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(template, "utf8").toString("base64")}')))`,
    "$toast = [Windows.UI.Notifications.ToastNotification]::new($doc)",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($toast)"
  ].join("\n");
  return new Promise((resolve) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { stdio: "ignore", windowsHide: true });
    child.on("error", () => resolve(false));
    child.on("exit", (code) => resolve(code === 0));
  });
}

/**
 * The local edition's reminders through its own tray (the owner's decision of 2026-12-01): Web Push needs https, which a loopback app never
 * has, and a PowerShell toast opens its page in the default browser instead of Crossline's window. The worker writes the launcher's notice
 * line (`@crossline:notify`, apps/launcher/src/supervise.ts `noticeFrom`) and the tray shows a balloon whose click brings the window back
 * on the page. The path keeps only what `noticeFrom` accepts (no query or fragment); what is shown and when is still `notifyPass`'s
 * (push policy, quiet hours, the daily cap).
 */
export function trayNoticeLine(title: string, body: string, url: string): string {
  let page = "/";
  try { page = new URL(url, "http://127.0.0.1").pathname; } catch { /* a bad address opens the app's start page */ }
  if (!/^\/[A-Za-z0-9/_-]*$/.test(page) || page.startsWith("//") || page.length > 120) page = "/";
  const cut = (text: string, max: number) => text.length <= max ? text : `${text.slice(0, max - 1)}…`;
  return `@crossline:notify ${JSON.stringify({ title: cut(title.trim() || "Crossline", 60), text: cut(body.trim() || title.trim() || "Crossline", 200), path: page })}`;
}
export const showTrayNotice = async (title: string, body: string, url: string): Promise<boolean> => {
  process.stdout.write(`${trayNoticeLine(title, body, url)}\n`);
  return true;
};

const localParts = (now: Date, zone: string) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" }).formatToParts(now).map((part) => [part.type, part.value]));
  return { today: `${parts.year}-${parts.month}-${parts.day}`, clock: `${parts.hour}:${parts.minute}`,
    weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(String(parts.weekday)) };
};

/**
 * Whether the person is away from this computer now, by the screen record of the last quarter hour (`inferWorkState`), read only with
 * the detail consent the record exists under. Unknown is not away.
 */
export function awayFromScreen(store: CrosslineStore, workspaceId: string, now: Date): boolean {
  if (store.getSetting(workspaceId, ACTIVITY_DETAIL_CONSENT) !== "granted") return false;
  const segments: ActivitySegment[] = store.listActivitySegments(workspaceId, new Date(now.getTime() - 20 * 60_000).toISOString())
    .map((segment) => ({ start: segment.start, end: segment.end, app: segment.app, category: segment.category as ActivitySegment["category"], idle: segment.idle }));
  return inferWorkState({ segments, now: now.toISOString(), calendar: [] }).state === "away";
}

/**
 * One pass for one workspace. Each message goes to the desktop (`deliver`) and, when `push` is given, to the person's subscribed
 * phones; it is recorded as sent if either reached them, so a laptop that is closed does not make the phone ask again later. While
 * the screen record says the person is away from the computer (2026-10-20), a message goes to the phone only, and to the desktop
 * only if no phone took it — a toast on an empty desk is a message they find late and twice.
 */
export async function notifyPass(store: CrosslineStore, workspaceId: string, now: Date,
  deliver: (title: string, body: string, url: string) => Promise<boolean> = showToast, baseUrl = process.env.CROSSLINE_WEB_BASE_URL || "http://127.0.0.1:3210",
  push?: (workspaceId: string, message: { title: string; body: string; path: string; tag: string; start?: string; step?: string; snooze?: string; confirm?: string }) => Promise<boolean>): Promise<string[]> {
  const level = (store.getSetting(workspaceId, NOTIFY_LEVEL_SETTING) as NotifyLevel | undefined) ?? "normal";
  let zone = process.env.CROSSLINE_TIME_ZONE?.trim() || "America/Chicago";
  try { zone = (JSON.parse(store.getSetting(workspaceId, "schedule.preferences") ?? "null") as { timeZone?: string } | null)?.timeZone || zone; } catch { /* default */ }
  const { windows } = resolveAvailability({ saved: store.getSetting(workspaceId, AVAILABILITY_SETTING),
    proposed: store.getSetting(workspaceId, AVAILABILITY_PROPOSED_SETTING), facts: store.listProfileFacts(workspaceId) });
  const { today, clock, weekday } = localParts(now, zone);
  const away = Boolean(push) && awayFromScreen(store, workspaceId, now);
  const both = async (title: string, body: string, url: string, message: Parameters<NonNullable<typeof push>>[1]): Promise<boolean> => {
    const toPhone = () => push ? push(workspaceId, message).catch(() => false) : Promise.resolve(false);
    if (away) return await toPhone() || deliver(title, body, url);
    const [desktop, phone] = await Promise.all([deliver(title, body, url), toPhone()]);
    return desktop || phone;
  };
  const sentEvents = store.listEvents(workspaceId, { type: "notification.sent" });
  const sent = new Set(sentEvents.map((event) => String((event.payload as { key?: string }).key ?? "")));
  const urgentSentToday = sentEvents.filter((event) => (event.payload as { kind?: string; day?: string }).kind === "urgent"
    && (event.payload as { day?: string }).day === today).length;
  const anchors = new Map(store.listMilestoneAnchors(workspaceId).map((anchor) => [anchor.milestoneId, anchor.deadline]));
  const daysLeft = (deadline: string) => Math.round((Date.parse(`${deadline}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  const accepted = new Set(store.listWorkOrders(workspaceId).filter((order) => order.state === "accepted").map((order) => order.milestoneId));
  const since = new Date(now.getTime() - 24 * 3_600_000).toISOString();
  const orders = new Map(store.listWorkOrders(workspaceId).map((order) => [order.id, order.intent]));
  // The web's view of what is waiting, when it is recent; otherwise the worker's own narrower reading.
  let attention: { at: string; pending: number; asks: NonNullable<NotifyInput["asks"]> } | undefined;
  try { attention = JSON.parse(store.getSetting(workspaceId, ATTENTION_SNAPSHOT) || "null") ?? undefined; } catch { attention = undefined; }
  if (attention && now.getTime() - Date.parse(attention.at) > ATTENTION_FRESH_MS) attention = undefined;
  const locale = localeOf(store, workspaceId);
  const briefAt = store.getSetting(workspaceId, BRIEF_TIME_SETTING) ?? "";
  const planned = planNotifications({ today, clock, weekday, level, windows, sent, urgentSentToday, locale,
    quiet: quietHoursOf(store.getSetting(workspaceId, QUIET_HOURS_SETTING)), ...(isClock(briefAt) ? { briefAt } : {}),
    ...(attention ? { asks: attention.asks } : {}),
    // Without the web's view, what waits on the person counted here: proposals, drafts, and things awaited that are due (「到了吗」, whose
    // one home is 待确认 — P10, 2026-11-20 — so it is counted, not said on its own or pushed).
    pending: attention?.pending ?? store.listWorkOrders(workspaceId).filter((order) => order.state === "awaiting_plan_approval").length
      + store.listMilestones(workspaceId).filter((milestone) => milestone.status === "draft").length
      + store.listWaitingItems(workspaceId, { state: "open" }).filter((item) => item.followUpAt <= today).length,
    dueSoon: store.listMilestones(workspaceId).filter((milestone) => milestone.status === "approved" && anchors.get(milestone.id) && !accepted.has(milestone.id))
      .map((milestone) => ({ id: milestone.id, title: milestone.title, deadline: anchors.get(milestone.id)!, daysLeft: daysLeft(anchors.get(milestone.id)!) }))
      .filter((item) => item.daysLeft >= 0 && item.daysLeft <= 3).sort((a, b) => a.daysLeft - b.daysLeft),
    gateRefusals: store.listEvents(workspaceId, { type: "milestone_gate.changed", change: "blocked" }).filter((event) => event.createdAt >= since)
      .map((event) => ({ id: event.eventId, title: orders.get(event.entityId) ?? tFor(locale)("一项作业"), message: String((event.payload as { message?: string }).message ?? "") })),
    unconfirmedLastNight: unconfirmedLastNight(store, workspaceId, today),
    unconfirmedWork: unconfirmedWorkYesterday(store, workspaceId, today, zone),
    reports: store.listRecentNudges(workspaceId, new Date(now.getTime() - 24 * 3_600_000).toISOString())
      .filter((message) => isSystemReport((message.payload.nudge as { kind?: string } | undefined)?.kind)).length,
    mailToKnow: readMailLog(store.getSetting(workspaceId, MAIL_LOG_SETTING)).filter((entry) => entry.notice === "know" && entry.at >= since)
      .map((entry) => entry.title.slice(0, 40)),
    ...(opportunityAgentOn(store, workspaceId) ? { opportunities: opportunityNotices(store, workspaceId, today, now) } : {})
  });
  const delivered: string[] = [];
  for (const item of planned) {
    if (!await both(item.title, item.body, `${baseUrl}${item.path}`, { title: item.title, body: item.body, path: item.path, tag: item.key })) continue;
    store.appendEvent({ ownerId: ownerOf(store, workspaceId), workspaceId, idempotencyKey: `notify:${item.key}`, type: "notification.sent", entityId: workspaceId,
      payload: { key: item.key, kind: item.kind, day: today, title: item.title } });
    for (const key of item.covers ?? [])
      store.appendEvent({ ownerId: ownerOf(store, workspaceId), workspaceId, idempotencyKey: `notify:${key}`, type: "notification.sent", entityId: workspaceId,
        payload: { key, kind: "covered", day: today, by: item.key } });
    delivered.push(item.key);
  }
  // The system's own messages (docs/one-input.md §4) go to the desktop and phone only while no page is in front of the person; a page
  // shows them itself. A completion check goes out whatever page is open (the web marks it pending regardless). Each is sent once,
  // within the hour it was said, and its message records that it went out.
  const visibleAt = store.getSetting(workspaceId, "presence.visibleAt");
  const pageShown = Boolean(visibleAt) && now.getTime() - Date.parse(visibleAt!) <= PRESENCE_FRESH_MS;
  for (const message of store.listRecentNudges(workspaceId, new Date(now.getTime() - 3_600_000).toISOString())) {
    const nudge = message.payload.nudge as { delivery?: string; fingerprint?: string; kind?: string; replaces?: string; desktopOnly?: boolean; href?: string;
      listOnly?: boolean } | undefined;
    const text = (message.payload.card as { clarify?: { question?: string } } | undefined)?.clarify?.question ?? "";
    if (nudge?.delivery !== "pending" || !text) continue;
    // Only what needs the person now interrupts them (2026-11-20, A1–A4): the rest stays in the bell and the 小帮手, counted into the
    // brief's one line. `listOnly`: a block the calendar app already reminds about.
    if (pushPolicyOf(nudge.kind) === "list" || nudge.listOnly) {
      store.updateConversationPayload(workspaceId, message.id, { ...message.payload, nudge: { ...nudge, delivery: "listed" } });
      continue;
    }
    const confirm = nudge.kind === "block_confirm";
    if (pageShown && !confirm) continue;
    const body = text.split("\n").slice(0, 3).join(" ").slice(0, 200);
    // A completion check opens its confirm page, where the answer is written by a POST (a link in a notification never writes); no
    // 「开始计时」 on it — the block is over. A nudge whose button starts a task (a block coming up, a latest start) carries that task, so
    // the phone's 「开始计时」 starts the timer in one tap.
    const ops = confirm ? [] : ((message.payload.card as { actions?: Array<{ action?: string; args?: { type?: string; workOrderId?: string; stepId?: string; text?: string } }> } | undefined)?.actions ?? [])
      .filter((action) => action.action === "task.op");
    const starter = ops.find((action) => action.args?.type === "start")?.args;
    const start = starter?.workOrderId;
    // The block's own step, so 「开始计时」 on the phone times what the block is about (W-258, 2026-11-11).
    const step = starter?.stepId || undefined;
    // 「推迟 10 分钟」 on a block's prompt (2026-11-11 §3): the block it snoozes, the notification's second button.
    const snoozer = ops.find((action) => action.args?.type === "snooze")?.args;
    const snooze = start && snoozer?.workOrderId === start && snoozer.text ? snoozer.text : undefined;
    // The evening wrap-up opens its own page (a link that writes nothing, like the confirm page).
    const wrap = nudge.kind === "day_wrap";
    // A nudge about one thing (a decision settled by itself) opens the page that shows it (its own `href`, a path of this app).
    const own = nudge.href?.startsWith("/") && !nudge.href.startsWith("//") ? nudge.href : undefined;
    const path = confirm ? `/confirm/${encodeURIComponent(message.id)}` : wrap ? "/wrap" : start ? `/workbench/${encodeURIComponent(start)}` : own ?? "/";
    // Said again after a snooze: the first prompt's tag, so the phone replaces that notification instead of adding a second.
    const tag = nudge.replaces ?? nudge.fingerprint ?? message.id;
    const url = `${baseUrl}${confirm || wrap || (own && !start) ? path : "/"}`;
    // A block's start after 「少问这类」 goes to the desktop only (the owner's decision of 2026-11-11).
    if (!await (nudge.desktopOnly ? deliver("Crossline", body, url) : both("Crossline", body, url, { title: "Crossline", body, path, tag, ...(start ? { start } : {}), ...(start && step ? { step } : {}),
      ...(snooze ? { snooze } : {}),
      // A completion check carries its message: the phone answers 做了 / 没做 in place (docs/plans/closed-loop-1030.md §2).
      ...(confirm ? { confirm: message.id } : {}) }))) continue;
    store.updateConversationPayload(workspaceId, message.id, { ...message.payload, nudge: { ...nudge, delivery: "pushed" } });
    delivered.push(`nudge:${nudge.fingerprint ?? message.id}`);
  }
  return delivered;
}

/** The quiet hours begin at 23:00; a block ending within the confirm window before them is not asked about either. */
const NIGHT_FROM = "22:30";

/**
 * Last night's work blocks nobody was asked about: they ended after the evening's questions stopped, and no confirmation was written.
 * Read from what the web's nudge pass saw under way (`nudge.blocks:<day>`), since the schedule itself is derived and keeps no past.
 */
export function unconfirmedLastNight(store: CrosslineStore, workspaceId: string, today: string): number {
  const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  let seen: Record<string, { id: string; end: string; began?: boolean }> = {};
  try { seen = JSON.parse(store.getSetting(workspaceId, `nudge.blocks:${yesterday}`) ?? "{}"); } catch { return 0; }
  const confirmed = new Set(store.listEvents(workspaceId, { type: "work_order.changed", change: "block_confirmed" })
    .filter((event) => (event.payload as { day?: string }).day === yesterday).map((event) => String((event.payload as { blockId?: string }).blockId)));
  // The evening wrap-up (docs/rituals.md) holds every block whose task is not due by the next day; a day not wrapped up leaves all of them
  // unconfirmed, so the brief counts all of them, not only the ones that ended in the quiet hours.
  const wrapped = Boolean(store.getSetting(workspaceId, `wrap.done:${yesterday}`));
  return Object.values(seen).filter((block) => block.began && (!wrapped || block.end >= NIGHT_FROM) && !confirmed.has(block.id)).length;
}

/** A page seen this recently is in front of the person; the web's `PRESENCE_FRESH_MS`, kept equal. */
const PRESENCE_FRESH_MS = 10 * 60_000;

/**
 * What the brief and the single messages say about opportunities: offers waiting on the person, preparation starting, closing today.
 * Only what may reach the person (`surfacedOpportunities`: not ruled out, not infeasible, not held back by a 「少来」); a scout find comes
 * to the brief only when it must be prepared soon, the rest waits for the weekly review's 视野外 (§17.3).
 */
export function opportunityNotices(store: CrosslineStore, workspaceId: string, today: string, now: Date): NonNullable<NotifyInput["opportunities"]> {
  const since = new Date(now.getTime() - 24 * 3_600_000).toISOString();
  const open = surfacedOpportunities(store, workspaceId, today).filter((row) => row.inbox);
  const deadlineOf = (row: (typeof open)[number]) => row.deadlines.map((item) => item.day).filter((day) => day >= today).sort()[0];
  return {
    fresh: open.filter((row) => row.foundAt >= since).map((row) => ({ id: row.id, title: row.title, deadline: deadlineOf(row) })),
    prepToday: readWatchList(store, workspaceId).filter((watch) => watch.state === "active" && watch.prepStartsOn === today).map((watch) => ({ id: watch.id, title: watch.title })),
    closingToday: open.filter((row) => deadlineOf(row) === today).map((row) => ({ id: row.id, title: row.title }))
  };
}
