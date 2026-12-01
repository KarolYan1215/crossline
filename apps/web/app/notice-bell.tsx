"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { pollWhileVisible } from "./ui/visible-poll";
import { LEDGER_CHANGED } from "./plan-refresh";
import type { NoticesBody, NoticeView } from "./notice-kinds";
import { useLocale, useT } from "./locale-context";
import { intlLocale, tFor, type Locale } from "../lib/i18n";
import "./notice-bell.css";
import { Bell } from "lucide-react";
import { ICON } from "./ui/icon-button";
import { pushPolicyOf } from "@crossline/core";

/** The last reminder that popped up, so one reminder pops once, not again on every page while it is unread. */
const TOASTED_KEY = "crossline.notice.toasted";
const TOAST_MS = 8_000;
/** Asks the 小帮手 to open its panel (a reminder whose buttons act is handled there). */
export const OPEN_HELPER_EVENT = "crossline:open-helper";

const readKey = () => { try { return localStorage.getItem(TOASTED_KEY) ?? ""; } catch { return ""; } };
const writeKey = (value: string) => { try { localStorage.setItem(TOASTED_KEY, value); } catch { /* private browsing */ } };

/** 「10:32」 today, 「昨天 10:32」, else 「10/25 10:32」. Exported for its test. */
export function noticeTime(at: string, now = new Date(), locale?: Locale): string {
  const when = new Date(at);
  const clock = when.toLocaleTimeString(intlLocale(locale), { hour: "2-digit", minute: "2-digit", hour12: false });
  const day = (date: Date) => date.toLocaleDateString("en-CA");
  if (day(when) === day(now)) return clock;
  if (day(when) === day(new Date(now.getTime() - 86_400_000))) return tFor(locale)("昨天 {{clock}}", { clock });
  return `${when.getMonth() + 1}/${when.getDate()} ${clock}`;
}

/**
 * The newest unread reminder that has not popped yet, if it is one that may interrupt whatever the person is doing (`pushPolicyOf`
 * 「always」). Everything else waits behind the red dot (2026-11-20, A4: 「铃铛不弹出」). Since 2026-12-01 no kind is `always`: the one
 * that was, account-security mail, is pushed only when it asks the person to act within a day, and the push is its one home. Exported for its test.
 */
export function toastCandidate(body: NoticesBody, toasted: string): NoticeView | undefined {
  const newest = body.items[0];
  return newest && newest.at > body.readAt && newest.id !== toasted && pushPolicyOf(newest.kind) === "always" ? newest : undefined;
}

/** Today's messages, then earlier ones (this browser's day), each newest first; an empty group is left out. Exported for its test. */
export function noticeGroups(items: NoticeView[], now = new Date()): Array<{ today: boolean; items: NoticeView[] }> {
  const day = (date: Date) => date.toLocaleDateString("en-CA");
  const today = items.filter((item) => day(new Date(item.at)) === day(now));
  const earlier = items.filter((item) => day(new Date(item.at)) !== day(now));
  return [{ today: true, items: today }, { today: false, items: earlier }].filter((group) => group.items.length > 0);
}

/**
 * One message: what happened, and only ways to go somewhere — the page it links to, or the 小帮手 for one that also carries buttons that
 * act. The bell decides nothing itself (docs/plans/page-drafts-1028/scenarios.md conclusion 6).
 */
function NoticeItem({ item, onDone }: { item: NoticeView; onDone: () => void }) {
  const t = useT();
  return <>
    <p>{item.text}</p>
    {(item.links.length > 0 || item.actionable) && <div className="notice-links">
      {item.links.map((link) => <a key={link.href + link.label} href={link.href} onClick={onDone}>{link.label}</a>)}
      {item.actionable && <button type="button" onClick={() => { window.dispatchEvent(new Event(OPEN_HELPER_EVENT)); onDone(); }}>{t("在小帮手里处理")} →</button>}
    </div>}
  </>;
}

/**
 * The bell at the top right (2026-10-27, the owner: 「不需要用户输入的提醒放到右上角一个提醒按钮，有新来的提醒弹窗，有未读的红点」): every
 * message the system says to the person that asks nothing — a mail to check in the bank's app, an errand's departure reminder, work that
 * finished, the day's tidy-up. A red dot while anything is unread; only account-security mail pops up under the bell (2026-11-20); opening
 * the bell marks everything read. What asks for an answer stays with the 小帮手 and 待决事项.
 */
export function NoticeBell() {
  const t = useT();
  const locale = useLocale();
  const [body, setBody] = useState<NoticesBody | null>(null);
  const [open, setOpen] = useState(false);
  const [toast, setToast] = useState<NoticeView | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const read = async () => {
      const response = await fetch("/api/notices", { cache: "no-store" }).catch(() => undefined);
      const next = await response?.json().catch(() => undefined) as (NoticesBody & { ok?: boolean }) | undefined;
      if (!next?.ok) return;
      setBody(next);
      const fresh = toastCandidate(next, readKey());
      if (!fresh) return;
      writeKey(fresh.id);
      setToast(fresh);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setToast(null), TOAST_MS);
    };
    const stop = pollWhileVisible(read, 60_000);
    // The account's data moved (`PlanRefresh`): what the system just did is in the list now, not at the next minute.
    const onChanged = () => void read();
    window.addEventListener(LEDGER_CHANGED, onChanged);
    return () => { stop(); window.removeEventListener(LEDGER_CHANGED, onChanged); };
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", close); };
  }, [open]);
  const unread = body?.unread ?? 0;
  const toggle = () => {
    setToast(null);
    if (open) { setOpen(false); return; }
    setOpen(true);
    const newest = body?.items[0]?.at;
    if (!newest || !unread) return;
    setBody((current) => current ? { ...current, unread: 0, readAt: newest } : current);
    void fetch("/api/notices", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ readAt: newest }) }).catch(() => {});
  };
  return <div className="notice-bell" ref={root}>
    <button type="button" className="notice-bell-button" aria-expanded={open} aria-haspopup="dialog"
      aria-label={unread ? t("提醒，{{count}} 条未读", { count: unread }) : t("提醒")} title={t("提醒")} onClick={toggle} {...(unread ? { "data-unread": "" } : {})}>
      <Bell {...ICON} />
      {unread > 0 && <span className="notice-dot">{unread > 9 ? "9+" : unread}</span>}
    </button>
    {open && <div className="notice-panel" role="dialog" aria-label={t("提醒")}>
      <header className="notice-panel-head"><h2>{t("提醒")}</h2><small>{t("系统做过的事和发过的提醒；要拍板的在待确认")}</small></header>
      {!body?.items.length ? <p className="muted">{t("近 7 天没有提醒。")}</p>
        : noticeGroups(body.items).map((group) => <section key={group.today ? "today" : "earlier"} className="notice-group">
          <h3>{group.today ? t("今天") : t("更早")}</h3>
          <ol>{group.items.map((item) => <li key={item.id} {...(item.at > (body.readAt ?? "") && unread ? { "data-unread": "" } : {})}>
            <time dateTime={item.at}>{noticeTime(item.at, new Date(), locale)}</time>
            <NoticeItem item={item} onDone={() => setOpen(false)} />
          </li>)}</ol>
        </section>)}
      <a className="notice-panel-foot" href="/approvals" onClick={() => setOpen(false)}>{t("去待确认 →")}</a>
    </div>}
    {/* On the page's top layer: inside the header it sat under the banners that follow it. */}
    {toast && !open && createPortal(<div className="notice-toast" role="status" aria-live="polite">
      <button type="button" className="notice-toast-close" aria-label={t("关闭")} onClick={() => setToast(null)}>×</button>
      <button type="button" className="notice-toast-body" onClick={toggle}>{toast.text}</button>
    </div>, document.body)}
  </div>;
}
