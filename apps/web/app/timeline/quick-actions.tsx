"use client";

import { useState, type ReactNode } from "react";
import { LineTag } from "../ui/tag";
import type { TaskDetail } from "../../lib/task-detail";
import type { TimelineItem } from "./model";
import type { LineLabels } from "./views";
import { BlockOverview } from "./block-overview";
import { dayHours, dayLoad, hoursLabel, nextBlock } from "./panel-model";
import { useLocale, useT } from "../locale-context";
import "./day-panel.css";

export type QuickProposal = { id: string; title: string };
/** A recommended task (the next step, or an alternative for low energy or a short gap) with what it is and why. */
export type Suggestion = { id: string; title: string; label: string; reason?: string | undefined; line?: string | undefined };

const post = async (url: string, body: unknown) => {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  return response?.ok ?? false;
};

/**
 * The column beside the day. Fixed on top: the day's load. Below it, one thing at a time — the block the person picked on the timeline
 * (its task, step, due date, duration, the person's part, its next block, and what can be done from here), or, with nothing picked, the
 * next block to start, opened the same way with its first action (2026-10-29: Today's 「下一步」 card folded into the calendar,
 * scenarios.md §4.1). Under it, today's recommended work that has no block of its own. At the bottom, one row of ways out: the waiting
 * proposals (with 全部批准), the decisions waiting, the wrap-up, the week's commitment, the hours.
 */
export function DayQuickActions({ day, today, items, proposals, nowMinute, quiet, selected, onDeselect, labels = {}, details, suggestions = [], emptyNote }: {
  day: string; today: string; items: TimelineItem[]; proposals: QuickProposal[]; nowMinute: number | undefined;
  /** The day's unavailable stretches: the load bar is drawn on the scale of the hours outside them. */
  quiet?: Array<[string, string]> | undefined;
  /** The block picked on the timeline; without one the panel shows the next block. */
  selected?: TimelineItem | undefined; onDeselect?: (() => void) | undefined;
  labels?: LineLabels;
  /** Task details read with the page, by work order id; a task missing here is read on demand. */
  details?: Record<string, TaskDetail> | undefined;
  /** Today's recommended work; one already shown as the next block is left out. */
  suggestions?: Suggestion[] | undefined;
  /** What to say when nothing is put forward. */
  emptyNote?: ReactNode;
}) {
  const t = useT();
  const locale = useLocale();
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const isToday = day === today && nowMinute !== undefined;
  const load = dayLoad(items, day, isToday ? nowMinute : undefined);
  // On the scale of the day's own hours (what is still ahead, today), so a near-empty day reads as near-empty.
  const total = Math.max(1, load.planned + load.pencilled + load.fixed, quiet ? dayHours(quiet, isToday ? nowMinute : undefined) : 0);
  const next = nextBlock(items, day, today, nowMinute);
  const others = suggestions.filter((item) => item.id !== next?.workOrderId);

  return <div className="dq">
    <section className="dq-load" aria-label={t("当日负荷")}>
      <h3>{t("当日负荷")}</h3>
      <span className="dq-meter" aria-hidden="true">
        <i style={{ width: `${(load.planned / total) * 100}%` }} />
        <i data-kind="optional" style={{ width: `${(load.pencilled / total) * 100}%` }} />
        <i data-kind="fixed" style={{ width: `${(load.fixed / total) * 100}%` }} />
      </span>
      <small>{isToday ? t("还剩 {{hours}}", { hours: hoursLabel(load.planned, locale) }) : t("已排 {{hours}}", { hours: hoursLabel(load.planned, locale) })}
        {isToday && load.past ? ` · ${t("已过 {{hours}}", { hours: hoursLabel(load.past, locale) })}` : ""}{load.pencilled ? ` · ${t("预排 {{hours}}", { hours: hoursLabel(load.pencilled, locale) })}` : ""}{load.fixed ? ` · ${t("固定日程 {{hours}}", { hours: hoursLabel(load.fixed, locale) })}` : ""}
        {load.allDay.length ? ` · ${t("全天：{{items}}", { items: load.allDay.join(t("、")) })}` : ""}</small>
    </section>
    <section className="dq-switch" aria-live="polite" aria-label={selected ? t("选中的日程") : t("下一项")}>
      {selected ? <BlockOverview key={selected.id} item={selected} items={items} today={today} labels={labels} details={details} heading={t("选中的日程")} onClose={onDeselect} />
        : next ? <BlockOverview key={next.id} item={next} items={items} today={today} labels={labels} details={details} compact
          heading={next.kind === "optional" ? t("下一项（预排）") : t("下一项")} />
        : <p className="dq-empty">{day === today ? t("今天没有待开始的任务。") : t("当日没有排入任务。")}{t("点选时间轴上的日程查看详情。")}</p>}
      {!selected && !next && !others.length && emptyNote && <p className="dq-empty">{emptyNote}</p>}
    </section>
    {!selected && others.length > 0 && <section className="dq-suggest" aria-label={t("推荐")}>
      <h3>{next ? t("也可以先做") : t("推荐")}</h3>
      <ul>{others.map((item) => <li key={item.id} {...(item.line ? { "data-line": item.line } : {})}>
        {item.line && labels[item.line] && <LineTag line={item.line}>{labels[item.line]}</LineTag>}
        <a href={`/workbench/${encodeURIComponent(item.id)}`} title={item.reason}>{item.title}</a>
        <small>{t(item.label)}</small>
      </li>)}</ul>
    </section>}
    <nav className="dq-links" aria-label={t("当日入口")}>
      {proposals.length > 0 && <span className="dq-link">
        <a href="/approvals#proposals" title={proposals.slice(0, 6).map((item) => item.title).join("\n")}>{t("待批准任务")} · <b className="mono">{proposals.length}</b></a>
        <button type="button" disabled={busy} onClick={async () => {
          setBusy(true); setStatus("");
          if (await post("/api/work-orders/approve-batch", { ids: proposals.map((item) => item.id) })) { location.reload(); return; }
          setBusy(false); setStatus(t("未能批准，请到待确认页处理"));
        }}>{t("全部批准")}</button>
      </span>}
      <a className="dq-link" href="/wrap">{t("收工")}</a>
      <a className="dq-link" href="/commit">{t("本周承诺")}</a>
      <a className="dq-link" href="/plan#time">{t("调整可用时段")}</a>
    </nav>
    {status && <small role="status">{status}</small>}
  </div>;
}
