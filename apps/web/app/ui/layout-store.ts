"use client";

import { useSyncExternalStore } from "react";
import { deviceClassFor, LAYOUT_CACHE_KEY, LAYOUT_VAR_NAMES, layoutVars, parseLayout, withClass, type ClassLayout, type DeviceClass, type UiLayout } from "./layout-model";

/**
 * The page's copy of the layout record (layout-model.ts): applied to the root as custom properties, kept in this browser for the next
 * first paint, and written to the ledger a moment after the last change (a drag sends one write, not one per pixel). Module state, since
 * every seam, the 小帮手 corner and the shell share one record.
 */
let layout: UiLayout = { v: 1 };
let loaded = false;
const listeners = new Set<() => void>();
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let pendingDevice: DeviceClass | null = null;

export const currentDevice = (): DeviceClass => typeof window === "undefined" ? "desktop" : deviceClassFor(window.innerWidth);
const EMPTY: ClassLayout = Object.freeze({});
export const classLayout = (device: DeviceClass = currentDevice()): ClassLayout => layout[device] ?? EMPTY;

function cache() { try { localStorage.setItem(LAYOUT_CACHE_KEY, JSON.stringify(layout)); } catch { /* storage blocked: the ledger still has it */ } }

/** Sets this class's variables on the root and clears any it no longer sets. */
export function applyLayout() {
  if (typeof document === "undefined") return;
  const style = document.documentElement.style;
  const vars = layoutVars(classLayout());
  for (const name of LAYOUT_VAR_NAMES) if (!(name in vars)) style.removeProperty(name);
  for (const [name, value] of Object.entries(vars)) style.setProperty(name, value);
}

function emit() { for (const listener of listeners) listener(); }

/** Re-reads the class (the window crossed the phone width) and tells every reader. */
export function deviceChanged() { applyLayout(); emit(); }

/** Takes a record read from the ledger (or another tab) as the page's own. */
export function adoptLayout(next: UiLayout) {
  layout = next;
  loaded = true;
  cache();
  applyLayout();
  emit();
}

function scheduleSave(device: DeviceClass) {
  pendingDevice = device;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushLayout, 600);
}

/** Writes the pending change now (also on leaving the page, so a drag just before closing the tab is kept). */
export function flushLayout() {
  clearTimeout(saveTimer);
  const device = pendingDevice;
  if (!device) return;
  pendingDevice = null;
  const body = JSON.stringify({ device, layout: layout[device] ?? null });
  void fetch("/api/ui/layout", { method: "PUT", headers: { "content-type": "application/json" }, body, keepalive: true }).catch(() => {});
}

/** Changes this class's layout: `patch` merged over it (a `null` value removes that part), or `null` for the defaults. */
export function updateLayout(patch: Partial<{ [K in keyof ClassLayout]: ClassLayout[K] | null }> | null, device: DeviceClass = currentDevice()) {
  let next: ClassLayout | null = null;
  if (patch) {
    const merged: Record<string, unknown> = { ...classLayout(device) };
    for (const [key, value] of Object.entries(patch)) if (value === null) delete merged[key]; else merged[key] = value;
    next = merged as ClassLayout;
  }
  layout = withClass(layout, device, next);
  cache();
  applyLayout();
  emit();
  scheduleSave(device);
}

/** One seam's width (`null` = back to the panel's own width). */
export function setSeam(id: string, width: number | null) {
  const seams: Record<string, number> = { ...classLayout().seams };
  if (width === null) delete seams[id]; else seams[id] = width;
  updateLayout({ seams: Object.keys(seams).length ? seams : null });
}

export function readCachedLayout(): UiLayout {
  try { return parseLayout(localStorage.getItem(LAYOUT_CACHE_KEY)); } catch { return { v: 1 }; }
}

/** First use in a page: start from the browser's copy until the ledger answers. */
export function primeLayout() {
  if (loaded || typeof window === "undefined") return;
  layout = readCachedLayout();
  loaded = true;
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); };
/** This class's layout, re-rendering when it changes. */
export function useClassLayout(): ClassLayout {
  return useSyncExternalStore(subscribe, () => { primeLayout(); return classLayout(); }, () => EMPTY);
}
