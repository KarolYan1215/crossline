import { IP_GEO_URL, ipLocationFrom, type IpLocation } from "@crossline/core";
import { defaultSafeGetDeps, safeGet, type SafeGetDeps } from "./safe-fetch";
import { NOMINATIM_USER_AGENT } from "./geo";

/**
 * Where this computer's network is, for the local edition's device location when the browser and Windows give no position (the owner's
 * decision of 2026-12-01). A new outbound read path from the worker, like Nominatim's: one keyless HTTPS request to ipapi.co, only on the
 * person's press, only for the machine owner on their own computer (never on the hosted server, whose address is not the person's). The
 * answer is cut to city, region, country and a point rounded to two decimals, and kept an hour in memory so pressing again costs nothing.
 */
const KEEP_MS = 60 * 60_000;
let cached: { at: number; value: IpLocation } | undefined;
export const resetIpLocationCache = () => { cached = undefined; };

export type IpLocationDeps = { http?: SafeGetDeps; now?: () => number };
export async function lookupIpLocation(deps: IpLocationDeps = {}): Promise<IpLocation | undefined> {
  const now = deps.now?.() ?? Date.now();
  if (cached && now - cached.at < KEEP_MS) return cached.value;
  const response = await safeGet(IP_GEO_URL, deps.http ?? defaultSafeGetDeps(), { maxBytes: 20_000, timeoutMs: 10_000, types: ["application/json"],
    userAgent: NOMINATIM_USER_AGENT });
  if (!response.ok) return undefined;
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(response.bytes)); } catch { return undefined; }
  const value = ipLocationFrom(body);
  if (value) cached = { at: now, value };
  return value;
}

/** Supervisor service `/v1/location/ip` (POST): the rounded network location, or 403 where it would not be the person's own computer. */
export function createIpLocationService(allowed: (workspaceId: string) => boolean, deps: IpLocationDeps = {}) {
  return {
    handle: async (method: string, pathname: string, workspaceId: string): Promise<{ status: number; body: unknown } | undefined> => {
      if (method !== "POST" || pathname !== "/v1/location/ip") return undefined;
      if (!allowed(workspaceId)) return { status: 403, body: { ok: false, code: "IP_LOCATION_NOT_HERE" } };
      const found = await lookupIpLocation(deps).catch(() => undefined);
      return found ? { status: 200, body: { ok: true, ...found } } : { status: 502, body: { ok: false, code: "IP_LOCATION_FAILED" } };
    }
  };
}
