"use client";

import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { clampScale, clampSeam, deviceClassFor, LAYOUT_CACHE_KEY, parseLayout, SCALE_STEP, SEAMS, type SeamId, type UiLayout } from "./layout-model";
import { adoptLayout, applyLayout, classLayout, currentDevice, deviceChanged, flushLayout, primeLayout, setSeam, updateLayout } from "./layout-store";
import { useT } from "../locale-context";
import type { Translate } from "../../lib/i18n";

/**
 * Keeps the page's layout in step with the ledger (layout-model.ts): reads it on open and whenever the tab comes back (so a width dragged
 * on another computer arrives), hears other tabs of this browser, re-picks the class when the window crosses the phone width, writes a
 * pending change when the page is left, and takes Ctrl/⌘ + = − 0 as the text scale instead of the browser's own zoom, so the size is kept
 * for the account rather than per site and browser.
 */
export function LayoutSync() {
  useEffect(() => {
    primeLayout();
    applyLayout();
    let device = currentDevice();
    const load = () => {
      void fetch("/api/ui/layout", { cache: "no-store" }).then((response) => response.ok ? response.json() : null)
        .then((body: { layout?: UiLayout } | null) => { if (body?.layout) adoptLayout(parseLayout(JSON.stringify(body.layout))); }).catch(() => {});
    };
    load();
    const onVisible = () => { if (document.visibilityState === "visible") load(); else flushLayout(); };
    const onStorage = (event: StorageEvent) => { if (event.key === LAYOUT_CACHE_KEY) adoptLayout(parseLayout(event.newValue)); };
    const onResize = () => { const next = deviceClassFor(window.innerWidth); if (next !== device) { device = next; deviceChanged(); } };
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const now = classLayout().scale ?? 1;
      const next = event.key === "=" || event.key === "+" ? now + SCALE_STEP : event.key === "-" ? now - SCALE_STEP : event.key === "0" ? 1 : null;
      if (next === null) return;
      event.preventDefault();
      setScale(next);
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("storage", onStorage);
    window.addEventListener("resize", onResize);
    window.addEventListener("keydown", onKey);
    window.addEventListener("pagehide", flushLayout);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pagehide", flushLayout);
    };
  }, []);
  return null;
}

/** The text scale, kept between 100% and 150%; 100% is stored as no scale at all. */
export function setScale(value: number) {
  const scale = clampScale(value);
  updateLayout({ scale: scale === 1 ? null : scale });
}

/** The items the account menu (and the phone's 「更多」) offer: larger and smaller text, and every dragged width and place undone. */
export function layoutMenuItems(t: Translate) {
  const percent = () => Math.round((classLayout().scale ?? 1) * 100);
  return [
    { label: t("放大文字"), hint: "Ctrl +", onSelect: () => setScale((classLayout().scale ?? 1) + SCALE_STEP) },
    { label: t("缩小文字"), hint: "Ctrl −", onSelect: () => setScale((classLayout().scale ?? 1) - SCALE_STEP) },
    { label: t("恢复默认布局"), hint: t("文字 {{percent}}%，宽度和位置复原", { percent: percent() }), onSelect: () => updateLayout(null) }
  ];
}

/**
 * The handle between two panels (P2 of the 2026-12-01 design: one primitive, used at every seam): drag it, or focus it and press ← →, to
 * set the width of the panel it sits in; double-click (or Home) gives the panel its own width back. The width is the panel's rendered one
 * at the start of the drag, so the first move never jumps. `edge` is the side of the panel the handle is on. Hidden under 1025px, where
 * every panel stacks into one column (shell.css `.seam`).
 */
export function ResizeSeam({ id, edge }: { id: SeamId; edge: "left" | "right" }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; x: number; width: number } | null>(null);
  const seam = SEAMS[id];
  const panel = () => ref.current?.parentElement ?? null;
  const live = (width: number) => document.documentElement.style.setProperty(seam.cssVar, `${clampSeam(id, width)}px`);
  const commit = (width: number) => setSeam(id, clampSeam(id, width));
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const box = panel()?.getBoundingClientRect();
    if (!box || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, x: event.clientX, width: box.width };
    document.documentElement.dataset.seamDragging = "";
  };
  const widthAt = (clientX: number) => {
    const start = drag.current!;
    return start.width + (edge === "right" ? clientX - start.x : start.x - clientX);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointer === event.pointerId) live(widthAt(event.clientX));
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointer !== event.pointerId) return;
    const width = widthAt(event.clientX);
    const moved = Math.abs(event.clientX - drag.current.x) >= 2;
    drag.current = null;
    delete document.documentElement.dataset.seamDragging;
    // A press that did not move (the first half of a double-click) stores nothing.
    if (moved) commit(width);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const width = panel()?.getBoundingClientRect().width;
    if (!width) return;
    const step = event.shiftKey ? 48 : 16;
    const grow = edge === "right" ? "ArrowRight" : "ArrowLeft", shrink = edge === "right" ? "ArrowLeft" : "ArrowRight";
    if (event.key === grow) commit(width + step);
    else if (event.key === shrink) commit(width - step);
    else if (event.key === "Home") setSeam(id, null);
    else return;
    event.preventDefault();
  };
  const now = classLayout().seams?.[id];
  return <div ref={ref} className="seam" data-edge={edge} role="separator" aria-orientation="vertical" tabIndex={0}
    aria-label={t("拖动调整「{{name}}」宽度，双击恢复", { name: t(seam.label) })} title={t("拖动调整宽度，双击恢复")}
    aria-valuemin={seam.min} aria-valuemax={seam.max} {...(now ? { "aria-valuenow": now } : {})}
    onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
    onDoubleClick={() => setSeam(id, null)} onKeyDown={onKeyDown} />;
}
