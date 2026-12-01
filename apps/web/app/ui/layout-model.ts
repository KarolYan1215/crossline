/**
 * The person's own layout (the owner's item 16 of 2026-12-01: 「记住用户调整后的布局，实时、永久」), kept in the ledger as one setting,
 * `ui.layout`, read by the shell (`LayoutSync`, the first-paint script in app/layout.tsx and the 小帮手 corner). One record per device
 * class — a phone and a computer are laid out differently, so a width dragged on one must not squeeze the other — synced across the
 * devices of that class; the browser's storage only holds a copy for the first paint.
 *
 * What it holds, per class: the text scale, the width of each panel seam (the side bar, Today's right column, the day view's panel, the
 * settings and portrait contents, the 小帮手 page's thread list) and where the 小帮手 corner and its open panel sit. Pure, so the rules
 * (what a valid record is, how far each seam may go) are tested without a page.
 */

import { clampDock, type Dock } from "../helper-pet";

export type { Dock };

/** The setting key. Reader: the shell (`GET /api/ui/layout` → LayoutSync); writer: the same route, from a drag, a key or 恢复默认布局. */
export const LAYOUT_SETTING = "ui.layout";
/** Bumped when a seam's meaning or default changes: a record of another version is dropped, so an old width never lands on a new panel. */
export const LAYOUT_VERSION = 1;
/** The copy kept for the first paint (app/layout.tsx), and the event other tabs of the same browser hear a change by. */
export const LAYOUT_CACHE_KEY = "crossline.ui.layout";

/** Phone up to this width (the bottom tab bar's breakpoint); everything wider is laid out as a computer. */
export const PHONE_MAX = 680;
/** The three breakpoint tokens every stylesheet uses (docs/claude/interface-and-model-routing.md 「断点」): phone, tablet, wide. */
export const BREAKPOINTS = { phone: PHONE_MAX, tablet: 1024, wide: 1280 } as const;

export type DeviceClass = "desktop" | "phone";
export const deviceClassFor = (width: number): DeviceClass => width <= PHONE_MAX ? "phone" : "desktop";

/** Text scale: 100% to 150%. Never under 100%, since the system holds itself to no text under 12px (e2e/design-audit.spec.ts). */
export const SCALE_MIN = 1;
export const SCALE_MAX = 1.5;
export const SCALE_STEP = 0.1;
export const clampScale = (value: number) => Math.round(Math.min(SCALE_MAX, Math.max(SCALE_MIN, value)) * 100) / 100;

/**
 * The seams that can be dragged, each the width of the panel on one side of it. `cssVar` is set on the root and read by the panel's own
 * rule with its old width as the fallback, so a person who never drags sees exactly what was there before.
 */
export const SEAMS = {
  side: { cssVar: "--seam-side", min: 160, max: 320, label: "侧栏" },
  todaySide: { cssVar: "--seam-today-side", min: 260, max: 560, label: "今日右栏" },
  dayAside: { cssVar: "--seam-day-aside", min: 200, max: 420, label: "日视图面板" },
  settingsNav: { cssVar: "--seam-settings-nav", min: 160, max: 360, label: "设置目录" },
  portraitNav: { cssVar: "--seam-portrait-nav", min: 160, max: 360, label: "画像目录" },
  threads: { cssVar: "--seam-threads", min: 180, max: 420, label: "对话列表" }
} as const;
export type SeamId = keyof typeof SEAMS;
export const isSeamId = (value: string): value is SeamId => Object.hasOwn(SEAMS, value);
export const clampSeam = (id: SeamId, width: number) => Math.round(Math.min(SEAMS[id].max, Math.max(SEAMS[id].min, width)));

/** The open 小帮手 panel: its place and its size. */
export type PanelBox = Dock & { width: number; height: number };
export const PANEL_MIN = { width: 300, height: 320 };

export type ClassLayout = { scale?: number; seams?: Partial<Record<SeamId, number>>; dock?: Dock; panel?: PanelBox };
export type UiLayout = { v: typeof LAYOUT_VERSION; desktop?: ClassLayout; phone?: ClassLayout };

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const record = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

function parseClass(raw: unknown): ClassLayout | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const out: ClassLayout = {};
  if (finite(value.scale)) out.scale = clampScale(value.scale);
  const seams = record(value.seams);
  if (seams) {
    const kept: Partial<Record<SeamId, number>> = {};
    for (const [id, width] of Object.entries(seams)) if (isSeamId(id) && finite(width)) kept[id] = clampSeam(id, width);
    if (Object.keys(kept).length) out.seams = kept;
  }
  const dock = record(value.dock);
  if (dock && finite(dock.right) && finite(dock.bottom)) out.dock = { right: Math.round(dock.right), bottom: Math.round(dock.bottom) };
  const panel = record(value.panel);
  if (panel && finite(panel.right) && finite(panel.bottom) && finite(panel.width) && finite(panel.height))
    out.panel = { right: Math.round(panel.right), bottom: Math.round(panel.bottom),
      width: Math.round(Math.max(PANEL_MIN.width, panel.width)), height: Math.round(Math.max(PANEL_MIN.height, panel.height)) };
  return Object.keys(out).length ? out : undefined;
}

/** A stored record, or an empty one for anything that is not one of this version (nothing saved, an older shape, a damaged value). */
export function parseLayout(raw: string | null | undefined): UiLayout {
  if (!raw) return { v: LAYOUT_VERSION };
  let value: Record<string, unknown> | null;
  try { value = record(JSON.parse(raw)); } catch { return { v: LAYOUT_VERSION }; }
  if (!value || value.v !== LAYOUT_VERSION) return { v: LAYOUT_VERSION };
  const desktop = parseClass(value.desktop), phone = parseClass(value.phone);
  return { v: LAYOUT_VERSION, ...(desktop ? { desktop } : {}), ...(phone ? { phone } : {}) };
}

/**
 * One class's layout replaced (`null` = back to the defaults: 恢复默认布局), the other class untouched. The result is parsed again, so
 * whatever a page sends is held to the same limits as what is read.
 */
export function withClass(layout: UiLayout, device: DeviceClass, next: ClassLayout | null): UiLayout {
  const merged: Record<string, unknown> = { ...layout, v: LAYOUT_VERSION };
  if (next) merged[device] = next; else delete merged[device];
  return parseLayout(JSON.stringify(merged));
}

/** The custom properties one class's layout sets on the root: the scale and each dragged seam. */
export function layoutVars(layout: ClassLayout | undefined): Record<string, string> {
  const vars: Record<string, string> = {};
  if (layout?.scale && layout.scale !== 1) vars["--ui-scale"] = String(layout.scale);
  for (const [id, width] of Object.entries(layout?.seams ?? {})) if (isSeamId(id) && finite(width)) vars[SEAMS[id].cssVar] = `${width}px`;
  return vars;
}

/** Every variable a layout may set, so a change can clear the ones it no longer sets. */
export const LAYOUT_VAR_NAMES = ["--ui-scale", ...Object.values(SEAMS).map((seam) => seam.cssVar)];

/** The open panel kept on screen: never larger than the viewport less the margins, never smaller than `PANEL_MIN`, never off an edge. */
export function clampPanel(panel: PanelBox, viewport: { width: number; height: number }, margin = 8): PanelBox {
  const width = Math.round(Math.max(Math.min(panel.width, viewport.width - margin * 2), Math.min(PANEL_MIN.width, viewport.width - margin * 2)));
  const height = Math.round(Math.max(Math.min(panel.height, viewport.height - margin * 2), Math.min(PANEL_MIN.height, viewport.height - margin * 2)));
  return { ...clampDock(panel, { width, height }, viewport, margin), width, height };
}

/**
 * The script that runs before the first paint (app/layout.tsx, with the page's nonce): it reads the copy in this browser, picks the
 * class by the window's width and sets the variables, so a dragged width or a larger text does not jump in after the page has drawn.
 * Written as plain ES5 text because it runs before any bundle.
 */
export function firstPaintScript(): string {
  const vars = Object.fromEntries(Object.entries(SEAMS).map(([id, seam]) => [id, seam.cssVar]));
  return `(function(){try{var r=JSON.parse(localStorage.getItem(${JSON.stringify(LAYOUT_CACHE_KEY)})||"null");`
    + `if(!r||r.v!==${LAYOUT_VERSION})return;var c=r[window.innerWidth<=${PHONE_MAX}?"phone":"desktop"];if(!c)return;`
    + `var s=document.documentElement.style,v=${JSON.stringify(vars)};`
    + `if(typeof c.scale==="number"&&c.scale>=${SCALE_MIN}&&c.scale<=${SCALE_MAX})s.setProperty("--ui-scale",String(c.scale));`
    + `var w=c.seams||{};for(var k in w)if(v[k]&&typeof w[k]==="number")s.setProperty(v[k],w[k]+"px");}catch(e){}})();`;
}
