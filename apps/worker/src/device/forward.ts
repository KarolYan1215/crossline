import type { MirrorState } from "./mirror";

/**
 * A write made on this computer's own page, sent on to the hosted site (docs/plans/realtime-sync-1128.md §2.2): the web app hands it
 * here because only this worker holds the device token. The site runs it as the person's request (`x-crossline-replica`); its answer
 * goes back to the page once this computer's copy holds the change it made (read-your-writes, at most `waitMs`), so the page that
 * refreshes after it sees it.
 */
export type ForwardRequest = { method: string; path: string; headers?: Record<string, string>; body?: string };
export type ForwardAnswer = { status: number; contentType?: string; disposition?: string; body: string; synced: boolean };

/** Uploads are the largest bodies a page sends; the hosted routes hold their own, smaller limits. */
export const FORWARD_MAX_BYTES = 40 * 1024 * 1024;
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const HEADERS = new Set(["content-type", "accept", "accept-language", "if-match", "if-none-match"]);

/** The ids that differ between the two copies: workspace, owner and twinned files (`from` → `to`). */
type Swaps = Array<[string, string]>;
const swap = (text: string, pairs: Swaps) => pairs.reduce((value, [from, to]) => from && from !== to ? value.split(from).join(to) : value, text);
const isJson = (type: string | null | undefined) => /\bjson\b/i.test(type ?? "");

export function validForward(value: unknown): ForwardRequest | undefined {
  const item = value as Partial<ForwardRequest> | null;
  if (!item || typeof item.method !== "string" || !METHODS.has(item.method) || typeof item.path !== "string") return undefined;
  // Only the site's own API, by path: never another origin, never a way out of /api/.
  if (!/^\/api\/[A-Za-z0-9/_\-.%]*(?:\?[^#\s]*)?$/.test(item.path) || item.path.includes("..") || item.path.includes("//")) return undefined;
  if (item.body !== undefined && typeof item.body !== "string") return undefined;
  const headers = Object.fromEntries(Object.entries(item.headers ?? {}).filter(([name, value]) => typeof value === "string"
    && (HEADERS.has(name.toLowerCase()) || (/^x-crossline-[a-z-]+$/.test(name) && name !== "x-crossline-replica" && name !== "x-crossline-capability"))));
  return { method: item.method, path: item.path, headers, ...(item.body === undefined ? {} : { body: item.body }) };
}

export async function forwardToSite(input: { url: string; token: string | undefined; request: ForwardRequest; fetch?: typeof fetch;
  /** This computer's ids and the site's, both ways (`toSite` for the request, `toLocal` for the answer). */
  swaps: { toSite: Swaps; toLocal: Swaps };
  /** The mirror's state now: read again while waiting, since the feed loop moves it on. */
  mirror: () => MirrorState | undefined; waitMs?: number; label?: string }): Promise<{ status: number; body: unknown }> {
  const { request, swaps } = input;
  if (!input.token) return { status: 401, body: { blocker: { code: "DEVICE_TOKEN_UNREADABLE", message: "device token unreadable" } } };
  const fetchImpl = input.fetch ?? fetch;
  const target = new URL(request.path, input.url);
  if (target.origin !== new URL(input.url).origin) return { status: 400, body: { blocker: { code: "REPLICA_PATH_INVALID", message: "path" } } };
  let body: Buffer | undefined = request.body === undefined ? undefined : Buffer.from(request.body, "base64");
  if (body && body.length > FORWARD_MAX_BYTES) return { status: 413, body: { blocker: { code: "REPLICA_BODY_TOO_LARGE", message: "body" } } };
  if (body && isJson(request.headers?.["content-type"])) body = Buffer.from(swap(body.toString("utf8"), swaps.toSite), "utf8");
  let response: Response;
  try {
    response = await fetchImpl(target, { method: request.method, signal: AbortSignal.timeout(180_000),
      headers: { ...request.headers, authorization: `Bearer ${input.token}`, "x-crossline-replica": "1", ...(input.label ? { "x-crossline-device": input.label } : {}) },
      ...(body ? { body: new Uint8Array(body) } : {}) });
  } catch (error) {
    return { status: 502, body: { blocker: { code: "REPLICA_PRIMARY_UNREACHABLE", message: error instanceof Error ? error.message.slice(0, 200) : String(error) } } };
  }
  const contentType = response.headers.get("content-type") ?? undefined;
  let bytes = Buffer.from(await response.arrayBuffer());
  if (isJson(contentType)) bytes = Buffer.from(swap(bytes.toString("utf8"), swaps.toLocal), "utf8");
  // Read-your-writes: a write the site took is waited for until the mirror holds the account's last change (never a read, never a refusal).
  let synced = true;
  if (request.method !== "GET" && response.status < 400) {
    synced = false;
    try {
      const seqAnswer = await fetchImpl(new URL("/api/device/seq", input.url), { signal: AbortSignal.timeout(5_000), headers: { authorization: `Bearer ${input.token}` } });
      const wanted = seqAnswer.ok ? Number(((await seqAnswer.json()) as { seq?: unknown }).seq) : NaN;
      const deadline = Date.now() + (input.waitMs ?? 5_000);
      while (Number.isFinite(wanted)) {
        if ((input.mirror()?.seq ?? -1) >= wanted) { synced = true; break; }
        if (Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } catch { /* the page refreshes again when the next batch lands; the write itself is done */ }
  }
  const disposition = response.headers.get("content-disposition") ?? undefined;
  return { status: 200, body: { status: response.status, ...(contentType ? { contentType } : {}), ...(disposition ? { disposition } : {}),
    body: bytes.toString("base64"), synced } satisfies ForwardAnswer };
}
