"use client";
import { useEffect, useRef, type ReactNode } from "react";
import { clampDock, DRAG_THRESHOLD, parseDock, type Dock } from "./helper-pet";
import { classLayout, updateLayout, useClassLayout } from "./ui/layout-store";

/** Scroll movement under this many pixels does not count as a direction (a trackpad's jitter). */
const SCROLL_STEP = 6;
/** Where the corner was kept before it moved into the layout record (2026-12-01): read once, so a place already chosen is not lost. */
const LEGACY_DOCK_KEY = "crossline.helper.dock";
/** A corner further than this above the viewport's foot is not at the foot: no room is kept for it there. */
const FOOT_BAND = 120;
/** Off a phone the corner comes back this long after scrolling stops (2026-11-03, the owner): tucked, only the figure shows. */
const SETTLE_MS = 900;

/**
 * Whether the 小帮手 bubble steps aside while the page scrolls. Room at the page's foot keeps the last thing clear of the corner, but
 * a card scrolled past in the middle of the page still went under the bubble (2026-10-21 walkthrough: Today's cards, the task cards, the
 * phone's 「下一步」). So, as on most phone apps' floating buttons: scrolling down tucks it to the edge, scrolling up, the top of the page
 * and the foot (where the reserved room is) bring it back. Pure, so the rule is tested without a page.
 */
export function nextTucked(state: { tucked: boolean; previousY: number; y: number; viewport: number; documentHeight: number }): boolean {
  const { tucked, previousY, y, viewport, documentHeight } = state;
  if (y < 80 || documentHeight - (y + viewport) < 40) return false;
  if (y - previousY > SCROLL_STEP) return true;
  if (previousY - y > SCROLL_STEP) return false;
  return tucked;
}

/**
 * The fixed bottom-right corner (the timer above the 小帮手 bubble). It records how far up the screen it reaches in
 * `--corner-clearance`, and the page keeps that much room at its foot (composer.css), so the last thing on any page can always be
 * scrolled clear of it instead of sitting under the bubble. While the page scrolls down the bubble tucks to the edge (`nextTucked`);
 * the timer never does, since it shows something running.
 *
 * The 小帮手 can be dragged (`[data-drag-handle]`), and the whole corner goes with it — the timer stays above it — to where the person
 * puts it, kept in the layout record (ui/layout-model.ts, per device class, on every computer of that class) and inside the window when
 * it is resized. A press that barely moves is still a click.
 */
export function CornerStack({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const placeRef = useRef<((next: Dock | null) => void) | null>(null);
  const stored = useClassLayout().dock;
  // The record arrives after the first paint, and changes when another device of this class moves the corner.
  useEffect(() => { if (ref.current?.dataset.dragging === undefined) placeRef.current?.(stored ?? null); }, [stored]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const record = () => {
      const box = el.getBoundingClientRect();
      const atFoot = window.innerHeight - box.bottom < FOOT_BAND;
      const reach = el.childElementCount && atFoot ? Math.max(0, Math.round(window.innerHeight - box.top)) : 0;
      document.documentElement.style.setProperty("--corner-clearance", `${reach + 12}px`);
    };
    let dock: Dock | null = classLayout().dock ?? null;
    if (!dock) {
      let legacy: Dock | null = null;
      try { legacy = parseDock(window.localStorage.getItem(LEGACY_DOCK_KEY)); window.localStorage.removeItem(LEGACY_DOCK_KEY); } catch { /* storage blocked */ }
      if (legacy) { dock = legacy; updateLayout({ dock: legacy }); }
    }
    const place = (next: Dock | null) => {
      dock = next && clampDock(next, { width: el.offsetWidth, height: el.offsetHeight }, { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight });
      // `left` is cleared too: on a wide screen the corner's rule anchors it to the left (shell.css), and with both edges set a drag only
      // stretched it instead of moving it (the owner's item 1 of 2026-12-01).
      if (dock) { el.style.left = "auto"; el.style.right = `${dock.right}px`; el.style.bottom = `${dock.bottom}px`; el.dataset.docked = "";
        // Which half of the window it sits in: its preview and the timer open toward the middle, never off the edge.
        el.dataset.side = document.documentElement.clientWidth - dock.right - el.offsetWidth / 2 < document.documentElement.clientWidth / 2 ? "left" : "right"; }
      else { el.style.removeProperty("left"); el.style.removeProperty("right"); el.style.removeProperty("bottom"); delete el.dataset.docked; delete el.dataset.side; }
      record();
    };
    place(dock);
    placeRef.current = place;
    const observer = new ResizeObserver(record);
    observer.observe(el);
    let previousY = window.scrollY;
    let tucked = false;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const onScroll = () => {
      clearTimeout(settle);
      if (window.innerWidth > 680) settle = setTimeout(() => { tucked = false; delete el.dataset.tucked; }, SETTLE_MS);
      const y = window.scrollY;
      // A corner the person placed stays where they put it.
      const next = el.dataset.docked === undefined && nextTucked({ tucked, previousY, y, viewport: window.innerHeight, documentHeight: document.documentElement.scrollHeight });
      if (Math.abs(y - previousY) > SCROLL_STEP || next !== tucked) previousY = y;
      if (next !== tucked) { tucked = next; if (next) el.dataset.tucked = ""; else delete el.dataset.tucked; }
    };
    let drag: { id: number; x: number; y: number; from: Dock; moved: boolean } | undefined;
    let swallowClick = false;
    const onDown = (event: PointerEvent) => {
      const handle = (event.target as HTMLElement | null)?.closest("[data-drag-handle]");
      if (!handle || event.button !== 0) return;
      const box = el.getBoundingClientRect();
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, from: { right: document.documentElement.clientWidth - box.right, bottom: document.documentElement.clientHeight - box.bottom }, moved: false };
    };
    const onMove = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.id) return;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      if (!drag.moved) { drag.moved = true; el.dataset.dragging = ""; delete el.dataset.tucked; tucked = false; }
      place({ right: drag.from.right - dx, bottom: drag.from.bottom - dy });
    };
    const onUp = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.id) return;
      if (drag.moved) {
        swallowClick = true;
        delete el.dataset.dragging;
        if (dock) updateLayout({ dock });
      }
      drag = undefined;
    };
    // The click that ends a drag does not open the panel.
    const onClick = (event: MouseEvent) => { if (swallowClick) { swallowClick = false; event.preventDefault(); event.stopPropagation(); } };
    const onResize = () => { if (dock) place(dock); else record(); };
    el.addEventListener("pointerdown", onDown);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    el.addEventListener("click", onClick, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      placeRef.current = null;
      clearTimeout(settle);
      observer.disconnect();
      el.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      el.removeEventListener("click", onClick, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll);
    };
  }, []);
  return <div ref={ref} className="corner-stack">{children}</div>;
}
