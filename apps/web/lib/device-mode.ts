import { readFileSync } from "node:fs";
import path from "node:path";
import { primaryOrigin } from "@crossline/core/device";

/**
 * Whether this install is a *device* of an account whose ledger is on the hosted site (docs/device-mode.md), and that site's address.
 * Read from `<data>/device/link.json`, which the worker writes when the person links this computer on `/device` (the token itself is a
 * DPAPI file only the worker reads). Kept tiny and free of the store on purpose: `proxy.ts` asks it on every page request, so it is
 * cached for fifteen seconds.
 */
export const DEVICE_LINK_FILE = ["device", "link.json"] as const;

const dataDir = () => process.env.CROSSLINE_DATA_DIR ? path.resolve(process.env.CROSSLINE_DATA_DIR) : path.resolve(process.cwd(), "../../data");
let cached: { at: number; dir: string; value: string | undefined } | undefined;

/** The primary site's origin when this install is a linked device, else undefined. */
export function devicePrimaryUrl(now = Date.now()): string | undefined {
  const dir = dataDir();
  if (cached && cached.dir === dir && now - cached.at < 15_000) return cached.value;
  let value: string | undefined;
  try {
    const link = JSON.parse(readFileSync(path.join(dir, ...DEVICE_LINK_FILE), "utf8")) as { url?: unknown };
    value = typeof link.url === "string" ? primaryOrigin(link.url) : undefined;
  } catch { value = undefined; }
  cached = { at: now, dir, value };
  return value;
}

/** Forgets the cached answer (after linking or unlinking from this app, and in tests). */
export function forgetDeviceLink(): void { cached = undefined; live = undefined; }

let live: { at: number; dir: string; value: boolean } | undefined;
/**
 * Whether this linked computer is a live replica (docs/plans/realtime-sync-1128.md §2.2): its worker follows the site's change feed
 * (`mirror.seq` in `<data>/device/state.json`, written by the worker) and the site's ledger is not newer than this install. Only then
 * do its pages render here, from its own copy, with writes forwarded; before that they go to the site as they always did.
 */
export function replicaLive(now = Date.now()): boolean {
  const dir = dataDir();
  if (live && live.dir === dir && now - live.at < 15_000) return live.value;
  let value = false;
  try {
    const state = JSON.parse(readFileSync(path.join(dir, "device", "state.json"), "utf8")) as { mirror?: { seq?: unknown; code?: unknown } };
    value = typeof state.mirror?.seq === "number" && state.mirror.code !== "DEVICE_INSTALL_OUTDATED";
  } catch { value = false; }
  live = { at: now, dir, value };
  return value;
}

/** Paths that stay on this machine in device mode: the device page, signing in to reach it, and what pages load. */
export function staysLocal(pathname: string): boolean {
  return pathname === "/device" || pathname.startsWith("/device/") || pathname.startsWith("/login") || pathname.startsWith("/auth/")
    || pathname.startsWith("/api/") || pathname.startsWith("/_next/") || pathname === "/offline" || /\.[a-z0-9]+$/i.test(pathname)
    || pathname.startsWith("/pwa-icon") || pathname.startsWith("/apple-icon") || pathname.startsWith("/mediapipe");
}

/**
 * What the settings page says about this linked computer (2026-12-01): the account it is linked to and when its copy last took a change
 * from the site (`mirror.at`), else last asked (`mirror.checkedAt`). From the worker's `state.json` and `link.json`; undefined when unlinked.
 */
export function deviceLinkStatus(): { site: string; email?: string; syncedAt?: string } | undefined {
  const site = devicePrimaryUrl();
  if (!site) return undefined;
  const dir = dataDir();
  const read = (file: string) => { try { return JSON.parse(readFileSync(path.join(dir, "device", file), "utf8")) as Record<string, unknown>; } catch { return {}; } };
  const mirror = (read("state.json").mirror ?? {}) as { at?: unknown; checkedAt?: unknown; from?: { email?: unknown } };
  const link = read("link.json");
  const email = typeof mirror.from?.email === "string" ? mirror.from.email : typeof link.email === "string" ? link.email : undefined;
  const syncedAt = typeof mirror.at === "string" ? mirror.at : typeof mirror.checkedAt === "string" ? mirror.checkedAt : undefined;
  return { site, ...(email ? { email } : {}), ...(syncedAt ? { syncedAt } : {}) };
}
