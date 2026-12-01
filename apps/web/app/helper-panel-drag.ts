"use client";

import { useEffect, type RefObject } from "react";
import { DRAG_THRESHOLD } from "./helper-pet";
import { clampPanel, PHONE_MAX, type PanelBox } from "./ui/layout-model";
import { classLayout, updateLayout, useClassLayout } from "./ui/layout-store";

/**
 * The open 小帮手 panel as a window of its own (the owner's item 1 of 2026-12-01: it sat pinned on the right and could not be moved): its
 * header drags it anywhere and the grip at its top-left corner resizes it, and both are kept in the layout record per device class, so it
 * opens where it was left on every page and every computer. A press on a button or link in the header is still that button. Not on a phone
 * (the panel is the screen's width there) and not in full screen.
 */
export function useFloatingPanel(ref: RefObject<HTMLElement | null>, active: boolean) {
  const stored = useClassLayout().panel;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const clear = () => {
      for (const name of ["left", "right", "bottom", "width", "height", "max-height"]) el.style.removeProperty(name);
      delete el.dataset.placed;
    };
    // Full screen fills the window by its own rule; the kept place comes back when it ends.
    if (!active) { clear(); return; }
    // The fixed panel's right and bottom are measured from the edge of the page's area, inside any scroll bar, so innerWidth (which
    // counts the scroll bar) would shift the panel by the bar's width on every press.
    const viewport = () => ({ width: document.documentElement.clientWidth, height: document.documentElement.clientHeight });
    const phone = () => window.innerWidth <= PHONE_MAX;
    const apply = (box: PanelBox | undefined) => {
      if (!box || phone()) { clear(); return; }
      const fit = clampPanel(box, viewport());
      Object.assign(el.style, { left: "auto", right: `${fit.right}px`, bottom: `${fit.bottom}px`, width: `${fit.width}px`, height: `${fit.height}px`, maxHeight: "none" });
      el.dataset.placed = "";
    };
    apply(stored);
    const current = (): PanelBox => {
      const box = el.getBoundingClientRect();
      const { width, height } = viewport();
      return { right: width - box.right, bottom: height - box.bottom, width: box.width, height: box.height };
    };
    let drag: { id: number; x: number; y: number; from: PanelBox; mode: "move" | "resize"; moved: boolean; box: PanelBox } | undefined;
    const onDown = (event: PointerEvent) => {
      if (event.button !== 0 || phone()) return;
      const target = event.target as HTMLElement | null;
      const mode = target?.closest("[data-panel-resize]") ? "resize" : target?.closest("[data-panel-handle]") && !target.closest("button,a,input,textarea,select") ? "move" : null;
      if (!mode) return;
      const from = current();
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, from, mode, moved: false, box: from };
      if (mode === "resize") event.preventDefault();
    };
    const onMove = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.id) return;
      const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      if (!drag.moved) { drag.moved = true; el.dataset.dragging = ""; }
      const { from } = drag;
      // Moving keeps the size; resizing from the top-left keeps the bottom-right corner where it is.
      drag.box = drag.mode === "move" ? { ...from, right: from.right - dx, bottom: from.bottom - dy } : { ...from, width: from.width - dx, height: from.height - dy };
      apply(drag.box);
    };
    const onUp = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.id) return;
      const done = drag;
      drag = undefined;
      delete el.dataset.dragging;
      if (done.moved) updateLayout({ panel: clampPanel(done.box, viewport()) });
    };
    const onResize = () => apply(classLayout().panel);
    el.addEventListener("pointerdown", onDown);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("resize", onResize);
    return () => {
      el.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("resize", onResize);
    };
  }, [ref, active, stored]);
}
