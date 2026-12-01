"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { nextBlock } from "./panel-model";
import { minuteInZone, monthOf, shiftDay, shiftMonth, weekDays, weekdayOf, withSittings, type TimelineDeadline, type TimelineItem } from "./model";
import { DayTimeline, MonthView, WeekView, type LineLabels } from "./views";
import { startFromBlock, startableBlock } from "./block-start";
import { ImpactCard, useImpact } from "../task/impact";
import { DayQuickActions, type QuickProposal, type Suggestion } from "./quick-actions";
import { useReturnState } from "../ui/return-state";
import type { TaskDetail } from "../../lib/task-detail";
import { useLocale, useT } from "../locale-context";
import { intlLocale, weekdayShort } from "../../lib/i18n";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { ICON, IconButton } from "../ui/icon-button";
import { CALENDAR_ANCHOR, CALENDAR_DAY } from "../today/calendar-events";
import { PHONE_MAX } from "../ui/layout-model";

export type CalendarView = "day" | "week" | "month";
/** The tab names are keys, translated where shown. */
const VIEWS: Array<[CalendarView, string]> = [["day", "日"], ["week", "周"], ["month", "月"]];

/**
 * Day, week and month over one list of items. The three views are the same data at three scales, with one selection: pick a block
 * and the panel beside the day shows its task and what can be done with it (a pick in the week opens that day).
 */
export function CalendarPanel({ items: planItems, deadlines, today, nowIso, timeZone, labels, quietByWeekday, proposals, initialView = "day", taskDetails, suggestions, emptyNote }: {
  items: TimelineItem[]; deadlines: TimelineDeadline[]; today: string; nowIso: string; timeZone: string; labels: LineLabels;
  /** Unavailable stretches by weekday (0 is Sunday), from the person's availability. */
  quietByWeekday?: Record<number, Array<[string, string]>>; initialView?: CalendarView;
  /** Waiting proposals, for the day view's quick actions. */
  proposals?: QuickProposal[] | undefined;
  /** Details of the tasks behind the blocks, read with the page (Today); a task not here is read when its block is picked. */
  taskDetails?: Record<string, TaskDetail> | undefined;
  /** Today's recommended work that has no block of its own today (the next step and its alternatives), listed in the day panel. */
  suggestions?: Suggestion[] | undefined;
  /** What the day panel says when nothing is put forward: which step comes next (drafts, backplanning, the interview). */
  emptyNote?: ReactNode;
}) {
  const t = useT();
  const locale = useLocale();
  // One card per sitting of one task (item 17): every view and the panel beside the day read the folded list.
  const items = useMemo(() => withSittings(planItems), [planItems]);
  const [view, setView] = useState<CalendarView>(initialView);
  const [anchor, setAnchor] = useState(today);
  const [selected, setSelected] = useState<TimelineItem | undefined>();
  const impact = useImpact();
  const nowMinute = minuteInZone(nowIso, timeZone);
  // On a phone the week is three days from the anchor: seven columns of a few px each could not show a title (the owner's item 2).
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const query = window.matchMedia(`(max-width: ${PHONE_MAX}px)`);
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const span = narrow ? 3 : 7;
  const spanDays = narrow ? Array.from({ length: span }, (_, index) => shiftDay(anchor, index)) : weekDays(anchor);
  // Back from a task's page, the calendar opens on the view, day and block it was left on.
  useReturnState("calendar", { view, anchor, picked: selected?.id }, (saved) => {
    if (saved.view) setView(saved.view);
    if (saved.anchor) setAnchor(saved.anchor);
    const picked = saved.picked ? items.find((item) => item.id === saved.picked) : undefined;
    if (picked) setSelected(picked);
  });

  // A link to a day (an event just added from the input box: `/?day=YYYY-MM-DD#calendar`) opens the calendar on that day.
  useEffect(() => {
    const day = new URLSearchParams(window.location.search).get("day");
    if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
    setView("day"); setAnchor(day);
    document.getElementById("calendar")?.scrollIntoView({ block: "start" });
  }, []);

  // The week strip in Today's head band opens a day here, and is told which day this shows so it can outline it.
  useEffect(() => {
    const onDay = (event: Event) => {
      const day = (event as CustomEvent<string>).detail;
      if (typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)) { setView("day"); setAnchor(day); setSelected(undefined); }
    };
    window.addEventListener(CALENDAR_DAY, onDay);
    return () => window.removeEventListener(CALENDAR_DAY, onDay);
  }, []);
  useEffect(() => { window.dispatchEvent(new CustomEvent(CALENDAR_ANCHOR, { detail: anchor })); }, [anchor]);

  // The week opens at the start of the working day rather than at midnight.
  useEffect(() => {
    const body = document.querySelector<HTMLElement>("[data-scroll-to-morning]");
    if (view === "week" && body) body.scrollTop = 7 * 44;
  }, [view, anchor]);

  const step = (direction: -1 | 1) => setAnchor((current) =>
    view === "day" ? shiftDay(current, direction) : view === "week" ? shiftDay(current, direction * span) : shiftMonth(current, direction));
  const openDay = (day: string) => { setAnchor(day); setView("day"); setSelected(undefined); };
  // A pick shows in the panel beside the day. Where that panel sits under the timeline (a phone), it is brought into view.
  const pick = (item: TimelineItem) => {
    setSelected(item);
    if (typeof window !== "undefined" && window.matchMedia?.("(max-width: 1024px)").matches)
      requestAnimationFrame(() => document.querySelector(".dv-aside")?.scrollIntoView({ block: "start", behavior: "smooth" }));
  };
  // The week has no panel of its own: picking a block there opens its day with the block picked.
  const pickInWeek = (item: TimelineItem) => { setAnchor(item.day); setView("day"); pick(item); };
  // Double-clicking a work block starts it on its own step (W-258); anything else stays a pick.
  const [startNote, setStartNote] = useState("");
  const startBlock = (item: TimelineItem) => {
    if (!startableBlock(item)) return;
    setStartNote(t("开始计时…"));
    void startFromBlock(item, locale).then((message) => setStartNote(message ?? ""));
  };
  const [year, month] = monthOf(anchor).split("-");
  const title = view === "day" ? t("{{day}}（{{weekday}}）", { day: anchor, weekday: weekdayShort(locale, weekdayOf(anchor)) })
    : view === "week" ? t("{{from}} 至 {{to}}", { from: spanDays[0], to: spanDays[spanDays.length - 1] })
    : t("{{year}} 年 {{month}} 月", { year, month: locale === "en"
      ? new Date(Date.UTC(Number(year), Number(month) - 1, 15)).toLocaleDateString(intlLocale(locale), { month: "long", timeZone: "UTC" }) : month });

  return <section className="cal" id="calendar" aria-label={t("日历")}>
    <header className="cal-head">
      <div className="cal-tabs" role="tablist" aria-label={t("日历视图")}>
        {VIEWS.map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={view === id} onClick={() => { setView(id); setSelected(undefined); }}>{id === "week" && narrow ? t("3 日") : t(label)}</button>)}
      </div>
      <div className="cal-nav">
        <IconButton label={t("上一个")} icon={<ChevronLeft {...ICON} />} onClick={() => step(-1)} />
        <button type="button" onClick={() => setAnchor(today)} disabled={anchor === today}>{t("今天")}</button>
        <IconButton label={t("下一个")} icon={<ChevronRight {...ICON} />} onClick={() => step(1)} />
        <b>{title}</b>
      </div>
      <div className="cal-legend" aria-label={t("图例")}>
        {Object.entries(labels).map(([id, label]) => <span key={id} data-line={id}>{label}</span>)}
      </div>
    </header>
    {view === "day" && <DayTimeline day={anchor} items={items} deadlines={deadlines} labels={labels} selectedId={selected?.id} onSelect={pick} onStart={startBlock}
      nextId={selected ? undefined : nextBlock(items, anchor, today, anchor === today ? nowMinute : undefined)?.id}
      nowMinute={anchor === today ? nowMinute : undefined} quiet={quietByWeekday?.[weekdayOf(anchor)]}
      aside={<DayQuickActions day={anchor} today={today} items={items} proposals={proposals ?? []} nowMinute={anchor === today ? nowMinute : undefined}
        quiet={quietByWeekday?.[weekdayOf(anchor)]} selected={selected} onDeselect={() => setSelected(undefined)} labels={labels} details={taskDetails}
        suggestions={anchor === today ? suggestions : undefined} emptyNote={anchor === today ? emptyNote : undefined} />}
      onResize={(item, deltaMinutes) => {
        // `scheduled:<task>[:<step>][:<n>]` — a step id is `v<version>s<n>`, which tells it from a block index.
        const [, workOrderId, segment] = item.id.split(":");
        if (!workOrderId) return;
        void impact.propose({ kind: "estimate_delta", workOrderId, deltaMinutes, ...(segment && /^v\d+s\d+$/.test(segment) ? { stepId: segment } : {}) });
      }} />}
    {impact.pending && <ImpactCard impact={impact.pending.impact} busy={impact.busy} onApply={() => void impact.apply()} onCancel={impact.cancel} />}
    {impact.error && <small role="status">{impact.error}</small>}
    {view === "week" && <WeekView anchor={anchor} today={today} items={items} deadlines={deadlines} labels={labels} selectedId={selected?.id} onSelect={pickInWeek} onStart={startBlock} onOpenDay={openDay}
      days={narrow ? spanDays : undefined} />}
    {startNote && <small role="status">{startNote}</small>}
    {view === "month" && <MonthView anchor={anchor} today={today} items={items} deadlines={deadlines} labels={labels} onOpenDay={openDay} />}
  </section>;
}
