"use client";

import { useEffect, useRef, useTransition } from "react";
import { useAppRouter } from "./ui/use-app-router";
import { pollWhileVisible } from "./ui/visible-poll";
import { PENDING_CHANGED } from "./pending-badge";

export const PLAN_CHANGED = "crossline:plan-changed";
/** Fired when the account's data changed elsewhere (`LiveRefresh`): what reads it on its own clock — the bell — reads it again. */
export const LEDGER_CHANGED = "crossline:ledger-changed";
/** How often an open, visible page asks whether the account's data moved (`/api/live`). */
export const LIVE_POLL_MS = 15_000;

/** Calls `refresh` once for each burst of plan-changed events on `target`; returns the clean-up. Exported for its test. */
export function listenForPlanChanges(target: EventTarget, refresh: () => void, delayMs = 150): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Several events in one moment (pending + plan, two actions on one card) are one refresh.
  const onChange = () => { clearTimeout(timer); timer = setTimeout(refresh, delayMs); };
  target.addEventListener(PLAN_CHANGED, onChange);
  return () => { clearTimeout(timer); target.removeEventListener(PLAN_CHANGED, onChange); };
}

/**
 * Compares the account's change token (`read`) with the one the page was last drawn at, and draws it again (`refresh`, which resolves
 * once the new data is on screen) when it moved. The token is read again after every redraw and taken as the new baseline, so what the
 * redraw itself writes (a note the schedule keeps) never sets off another: one change, one redraw. `redraw` is for a change made on this
 * page, which redraws at once and re-takes the baseline the same way. Exported for its test.
 */
export function createLiveSync(read: () => Promise<string | undefined>, refresh: () => Promise<void>) {
  let baseline: string | undefined;
  let running: Promise<void> | undefined;
  const redraw = (): Promise<void> => {
    running ??= (async () => {
      try { await refresh(); baseline = (await read()) ?? baseline; } finally { running = undefined; }
    })();
    return running;
  };
  return {
    check: async (): Promise<void> => {
      if (running) return;
      const token = await read();
      if (!token || running) return;
      if (baseline === undefined) { baseline = token; return; }
      if (token !== baseline) await redraw();
    },
    redraw
  };
}

const readToken = async (): Promise<string | undefined> => {
  const response = await fetch("/api/live", { cache: "no-store" }).catch(() => undefined);
  const body = await response?.json().catch(() => undefined) as { ok?: boolean; token?: unknown } | undefined;
  return body?.ok && typeof body.token === "string" ? body.token : undefined;
};

/**
 * Draws the page's server parts again when something changed: at once when the person carried out something on this page
 * (`crossline:plan-changed`, fired by the input box after 执行 or 撤销 — W-142), and within `LIVE_POLL_MS` when the account's data moved
 * anywhere else (2026-11-29: the worker, another device, a linked computer's mirror, the optimal plan landing). Every signed-in page has
 * it (`AppShell`), so Today, the plan, 待确认 and the rest stay current while open; the badge and the bell count again with it.
 * `live: false` (a pinned clock: tests and visual baselines) keeps only the first.
 */
export function PlanRefresh({ live = true }: { live?: boolean }) {
  const router = useAppRouter();
  const [pending, start] = useTransition();
  const settled = useRef<Array<() => void>>([]);
  useEffect(() => {
    if (pending) return;
    const waiting = settled.current;
    settled.current = [];
    for (const resolve of waiting) resolve();
  }, [pending]);
  useEffect(() => {
    if (!router) return undefined;
    const refresh = () => new Promise<void>((resolve) => {
      settled.current.push(resolve);
      // A redraw that never reports back (navigated away) must not hold the next one forever.
      setTimeout(resolve, 15_000);
      start(() => router.refresh());
    });
    const sync = createLiveSync(readToken, async () => {
      window.dispatchEvent(new Event(PENDING_CHANGED));
      window.dispatchEvent(new Event(LEDGER_CHANGED));
      await refresh();
    });
    const stopListening = listenForPlanChanges(window, () => void sync.redraw());
    const stopPolling = live ? pollWhileVisible(() => sync.check(), LIVE_POLL_MS) : undefined;
    return () => { stopListening(); stopPolling?.(); };
  }, [router, live]);
  return null;
}
