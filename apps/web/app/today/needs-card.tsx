"use client";

import type { ReactNode } from "react";
import type { Ask } from "@crossline/core";
import { ChevronRight, Flag, Infinity as Loop } from "lucide-react";
import { AskDeck, deckOrder, useAskList, useDeck, useSkips } from "../asks/ask-drawer";
import type { AskPreviews } from "../asks/types";
import { PendingTotalLink } from "../pending-badge";
import { shiftDay } from "../timeline/model";
import type { LineLabels } from "../timeline/views";
import type { Reminder } from "../../lib/reminders";
import { LineTag } from "../ui/tag";
import { ICON } from "../ui/icon-button";
import { useT } from "../locale-context";

/** How many of the week's urgent decisions Today lists; the rest are on 待确认 (scenarios.md §3.1). */
export const TODAY_ASKS = 4;

export type NeedRow =
  | { kind: "ask"; key: string; ask: Ask }
  | { kind: "missed"; key: string; ask: Ask; count: number }
  | { kind: "reminder"; key: string; reminder: Reminder };

/**
 * What Today lists under 「N 件需要处理」 (scenarios.md §3.1 and §4, 2026-10-29), pure for its test: yesterday's work that did not start as
 * one row, then the week's urgent decisions — due today first, then this week's — at most `TODAY_ASKS`, then what other pages flag, as
 * links. A decision that can wait (`urgency: "later"`) or comes into the week later is only counted, on 待确认.
 */
export function needRows({ asks, reminders }: { asks: Ask[]; reminders: Reminder[] }): NeedRow[] {
  const week = asks.filter((ask) => !ask.entersOn);
  const missed = week.filter((ask) => ask.kind === "missed_block");
  const urgent = week.filter((ask) => ask.kind !== "missed_block" && ask.urgency !== "later");
  const ordered = [...urgent.filter((ask) => ask.urgency === "now"), ...urgent.filter((ask) => ask.urgency !== "now")].slice(0, TODAY_ASKS);
  // A folded card stands for every block of yesterday's; split into one card each, they are counted on one row again.
  const batch = missed.find((ask) => ask.entityId === "batch") ?? missed[0];
  const count = batch?.entityId === "batch" ? batch.items?.length ?? missed.length : missed.length;
  const reminderRow = (reminder: Reminder): NeedRow => ({ kind: "reminder", key: `reminder:${reminder.id}`, reminder });
  // Work due today or tomorrow the calendar cannot hold all of comes first (W-293): it is what the evening must go to.
  return [
    ...reminders.filter((reminder) => reminder.urgent).map(reminderRow),
    ...(batch ? [{ kind: "missed" as const, key: `missed:${batch.id}`, ask: batch, count }] : []),
    ...ordered.map((ask): NeedRow => ({ kind: "ask", key: `ask:${ask.id}`, ask })),
    ...reminders.filter((reminder) => !reminder.urgent).map(reminderRow)
  ];
}

/** Where a row's 「打开」 leads: the card on 待确认, or — for yesterday's blocks — the wrap-up of yesterday, where each is settled. */
export function openHref(row: Extract<NeedRow, { kind: "ask" | "missed" }>, today: string): string {
  return row.kind === "missed" ? `/wrap?day=${shiftDay(today, -1)}` : `/approvals?ask=${encodeURIComponent(row.ask.id)}#asks`;
}

/**
 * 「N 件需要处理」 (2026-10-28 reference design, narrowed 2026-10-29 by scenarios.md; a deck since 2026-12-01, item 7): the week's urgent
 * decisions as the same drawer of cards 待确认 shows — the top one open and answerable in place, the next two as edges, 「剩 N 张」 — and
 * 「还不确定，换一张」 puts the top one at the back for this visit. Yesterday's blocks that did not start are one card among them. What other
 * pages flag (overdue, unplaced, clashes) are rows that only link, the urgent ones above the deck. The full list is 待确认's.
 */
export function NeedsCard({ asks: initialAsks, reminders, labels, today, notes, previews }: {
  asks: Ask[]; reminders: Reminder[]; labels: LineLabels; today: string;
  /** Lines above the list (a proposal due within a week). */
  notes?: ReactNode;
  previews?: AskPreviews | undefined;
}) {
  const t = useT();
  const { asks, onDone, receipts } = useAskList(initialAsks, (ask) => !ask.entersOn);
  const rows = needRows({ asks, reminders });
  const { skipped, skip } = useSkips();
  const cards = deckOrder(rows.filter((row): row is Extract<NeedRow, { kind: "ask" | "missed" }> => row.kind !== "reminder").map((row) => ({ ...row, id: row.ask.id })), skipped);
  const { at, pick } = useDeck(cards.length);
  const top = cards[at];
  const onSkip = (id: string) => { skip(id); if (at >= cards.length - 1) pick(0); };
  const reminderRow = (row: Extract<NeedRow, { kind: "reminder" }>) => <li key={row.key} className="nd-row" data-kind="reminder" {...(row.reminder.line ? { "data-line": row.reminder.line } : {})}>
    <div className="nd-line">
      {row.reminder.urgent && <UrgentFlag label={t("今天要处理")} />}
      {row.reminder.line && labels[row.reminder.line] && <LineTag line={row.reminder.line}>{labels[row.reminder.line]}</LineTag>}
      <a className="nd-title" href={row.reminder.href} title={row.reminder.text}>{row.reminder.text}</a>
      <ChevronRight {...ICON} className="nd-go" />
    </div>
  </li>;
  const links = (urgent: boolean) => rows.filter((row): row is Extract<NeedRow, { kind: "reminder" }> => row.kind === "reminder" && Boolean(row.reminder.urgent) === urgent);
  return <section className="td-card nd" id="asks" aria-labelledby="needs-title">
    <Loop className="nd-loop" size={64} strokeWidth={1} aria-hidden="true" />
    <header className="td-card-head">
      <h2 id="needs-title" className="ds-serif">{t("{{count}} 件需要处理", { count: rows.length })}</h2>
      <small>{t("本周紧急")}</small>
    </header>
    {notes}
    {receipts}
    {links(true).length > 0 && <ol className="nd-list">{links(true).map(reminderRow)}</ol>}
    {top && <div className="nd-deck" data-kind={top.kind}>
      <p className="nd-deck-head">
        <span className="mono" aria-live="polite">{t("剩 {{count}} 张", { count: cards.length })}</span>
        {top.kind === "missed" && top.count > 1 && <span>{t("昨天 {{count}} 块没开始", { count: top.count })}</span>}
        <a className="nd-open" href={openHref(top, today)}>{top.kind === "missed" ? t("逐个处理") : t("在待确认打开")}</a>
      </p>
      <AskDeck asks={cards.map((card) => card.ask)} at={at} pick={pick} onDone={onDone} onSkip={onSkip} previews={previews} />
    </div>}
    {links(false).length > 0 && <ol className="nd-list">{links(false).map(reminderRow)}</ol>}
    {rows.length === 0 && <p className="nd-note">{t("本周没有紧急的待决事项。")}</p>}
    <p className="nd-foot"><PendingTotalLink href="/approvals#asks" /></p>
  </section>;
}

function UrgentFlag({ label }: { label: string }) {
  return <span className="nd-flag" title={label}><Flag {...ICON} /><span className="sr-only">{label}</span></span>;
}
