import { randomUUID } from "node:crypto";
import type { CommandEnvelope } from "@crossline/core";
import path from "node:path";
import type { ForwardRequest } from "./forward";
import { createOutbox, type OutboxStats } from "./outbox";

/**
 * Offline on a live replica (docs/plans/realtime-sync-1128.md §4.2, the owner's decision 4 of 2026-11-28). While the hosted site cannot be
 * reached, a write made on this computer's page is not run here — the site is the one ledger and the one scheduler — but the few the
 * person may make without it are written to the command outbox (`outbox-commands/`, the same file outbox the uploads use: a restart or
 * a lost connection loses nothing) as the envelope `/api/commands` runs, each with its `clientCommandId` (the site's idempotency key)
 * and `basis` (the change-feed number this copy held). They are replayed in order once the site answers again; a 409 there waits on
 * 待确认 for the person (`apps/web/lib/replica-conflicts.ts`). Every other write is refused at once (`REPLICA_OFFLINE`).
 *
 * The list is the owner's: 记一下, start / pause / resume / stop the timer, complete a task, confirm a block, a line to 小帮手, put off a
 * decision. Anything that carries a file, an approval, a plan setting or an interview answer is not on it.
 */

/** How long the site must have failed, with no success since, before this computer counts as offline. */
export const OFFLINE_AFTER_MS = 30_000;

export function createReachability(now: () => number = Date.now) {
  let failingSince: number | undefined;
  let okAt: number | undefined;
  return {
    ok(): boolean { const wasOffline = this.offline(); failingSince = undefined; okAt = now(); return wasOffline; },
    fail(): void { failingSince ??= now(); },
    offline(): boolean { return failingSince !== undefined && now() - failingSince >= OFFLINE_AFTER_MS; },
    /** For the page: since when, and the copy's last good contact. */
    status(): { offline: boolean; since?: string; lastOkAt?: string } {
      return { offline: this.offline(), ...(failingSince !== undefined && this.offline() ? { since: new Date(failingSince).toISOString() } : {}),
        ...(okAt !== undefined ? { lastOkAt: new Date(okAt).toISOString() } : {}) };
    }
  };
}
export type Reachability = ReturnType<typeof createReachability>;

const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const TIMER_ACTIONS: Record<string, string> = { start: "work_order.start", pause: "work_order.pause", resume: "work_order.resume", stop_at: "work_order.stop_at",
  complete: "work_order.complete" };
/** What `/api/commands` runs (apps/web/lib/commands.ts `COMMAND_TYPES`); an envelope the page queued itself is passed on only with one of these. */
export const OFFLINE_COMMAND_TYPES = new Set(["task.capture", ...Object.values(TIMER_ACTIONS), "block.confirm", "ask.snooze", "conversation.note"]);

const body = (request: ForwardRequest): Buffer => Buffer.from(request.body ?? "", "base64");
const json = (request: ForwardRequest): Record<string, unknown> | undefined => {
  try { const value = JSON.parse(body(request).toString("utf8")) as unknown; return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
  catch { return undefined; }
};

/** The command's type and payload for one forwarded write, or undefined when it is not one the person may make offline. */
export async function offlinePayload(request: ForwardRequest): Promise<{ type: string; payload: Record<string, unknown>; envelope?: Record<string, unknown> } | undefined> {
  if (request.method !== "POST") return undefined;
  const route = request.path.split("?")[0]!;
  if (route === "/api/commands") {
    const envelope = json(request);
    return envelope && typeof envelope.type === "string" && OFFLINE_COMMAND_TYPES.has(envelope.type) && envelope.payload && typeof envelope.payload === "object"
      ? { type: envelope.type, payload: envelope.payload as Record<string, unknown>, envelope } : undefined;
  }
  const execution = /^\/api\/work-orders\/([^/]+)\/execution$/.exec(route);
  if (execution && ID.test(execution[1]!)) {
    const input = json(request);
    const type = typeof input?.action === "string" ? TIMER_ACTIONS[input.action] : undefined;
    if (!input || !type) return undefined;
    const { action: _action, ...rest } = input;
    return { type, payload: { ...rest, workOrderId: execution[1]! } };
  }
  const confirm = /^\/api\/confirm\/([^/]+)$/.exec(route);
  if (confirm && ID.test(confirm[1]!)) {
    const form = await new Response(new Uint8Array(body(request)), { headers: { "content-type": request.headers?.["content-type"] ?? "" } }).formData().catch(() => undefined);
    if (!form) return undefined;
    // Evidence files are uploads: not queued (the confirm page says so offline).
    if (form.getAll("file").some((entry) => typeof entry !== "string" && entry.size > 0)) return undefined;
    const minutes = Number(form.get("minutes") ?? 0);
    return { type: "block.confirm", payload: { messageId: confirm[1]!, kind: String(form.get("kind") ?? ""), ...(Number.isFinite(minutes) && minutes > 0 ? { minutes } : {}),
      ...(form.get("useActivity") === "1" ? { useActivity: true } : {}) } };
  }
  if (route === "/api/asks/snooze") {
    const input = json(request);
    return input && typeof input.askId === "string" ? { type: "ask.snooze", payload: { askId: input.askId, choice: input.choice } } : undefined;
  }
  if (route === "/api/conversation/turn") {
    const input = json(request);
    const files = Array.isArray(input?.files) ? input.files : [];
    return input && typeof input.text === "string" && input.text.trim() && !files.length ? { type: "conversation.note", payload: { text: input.text.trim().slice(0, 4000) } } : undefined;
  }
  return undefined;
}

/**
 * The envelope queued for one forwarded write: in this computer's ids (`forwardToSite` swaps them for the site's when it is sent), stamped
 * with the device's time (`/api/commands` records a timer at it, `replayTime`) and the feed number this copy held.
 */
export async function offlineCommand(request: ForwardRequest, input: { ownerId: string; workspaceId: string; sequence: number; basis: number | undefined; now?: Date }): Promise<CommandEnvelope & { basis?: number } | undefined> {
  const found = await offlinePayload(request);
  if (!found) return undefined;
  const given = found.envelope;
  return {
    ownerId: input.ownerId, workspaceId: input.workspaceId,
    clientCommandId: typeof given?.clientCommandId === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(given.clientCommandId) ? given.clientCommandId : randomUUID(),
    clientSequence: input.sequence, type: found.type, payload: found.payload,
    createdAt: typeof given?.createdAt === "string" && Number.isFinite(Date.parse(given.createdAt)) ? given.createdAt : (input.now ?? new Date()).toISOString(),
    ...(input.basis === undefined ? {} : { basis: input.basis })
  };
}

type Answer = { status: number; body: unknown };
const unreachable = (answer: Answer) => answer.status === 502
  && (answer.body as { blocker?: { code?: string } } | undefined)?.blocker?.code === "REPLICA_PRIMARY_UNREACHABLE";
export const isUnreachable = unreachable;

/**
 * The command outbox and its replay. `send` is `forwardToSite` (the site's answer wrapped as `{status: 200, body: {status, body}}`, or
 * 502 `REPLICA_PRIMARY_UNREACHABLE`). Replayed oldest first; a 2xx (a duplicate included) and a 409 (now on 待确认 at the site) leave the
 * outbox; a 400/404 goes to `dead/` (it could never have been done); an unreachable site stops the replay until it answers again.
 */
export function createOfflineQueue(deps: { dir: string; reach: Reachability; send: (request: ForwardRequest) => Promise<Answer>;
  ids: () => { ownerId: string; workspaceId: string } | undefined; basis: () => number | undefined; refusal: () => string;
  log?: (record: Record<string, unknown>) => void; now?: () => Date }) {
  const log = deps.log ?? (() => undefined);
  let sequence = 0;
  const outbox = createOutbox(deps.dir, {
    ...(deps.now ? { now: deps.now } : {}),
    send: async (item) => {
      const answer = await deps.send({ method: "POST", path: item.route, headers: { "content-type": "application/json" },
        body: Buffer.from(JSON.stringify(item.body)).toString("base64") });
      if (unreachable(answer)) { deps.reach.fail(); throw new Error("REPLICA_PRIMARY_UNREACHABLE"); }
      const site = answer.status === 200 ? answer.body as { status?: number; body?: string } : undefined;
      if (typeof site?.status !== "number") return { status: answer.status, body: answer.body };
      deps.reach.ok();
      let parsed: unknown;
      try { parsed = JSON.parse(Buffer.from(site.body ?? "", "base64").toString("utf8")); } catch { parsed = undefined; }
      if (site.status === 409) log({ type: "device.offline_conflict", code: (parsed as { code?: unknown } | undefined)?.code ?? null });
      return { status: site.status, body: parsed };
    }
  });
  return {
    outbox,
    /** Everything waiting, at once (a reconnect lifts the backoff the offline stretch built up). */
    replay(): Promise<OutboxStats | undefined> {
      outbox.unblock();
      return outbox.flush().then((stats) => { if (stats.pending || stats.lastError) log({ type: "device.offline_replay", ...stats }); return stats; })
        .catch((error: unknown) => { log({ type: "device.offline_replay_failed", message: error instanceof Error ? error.message : String(error) }); return undefined; });
    },
    /** A write made while offline: queued when it is on the list (answered 202 `queued`), else refused (503 `REPLICA_OFFLINE`). */
    async queue(request: ForwardRequest): Promise<Answer> {
      const ids = deps.ids();
      const command = ids ? await offlineCommand(request, { ...ids, sequence: (deps.now?.() ?? new Date()).getTime() * 1000 + (sequence++ % 1000), basis: deps.basis(),
        ...(deps.now ? { now: deps.now() } : {}) }) : undefined;
      if (!command) return { status: 503, body: { blocker: { code: "REPLICA_OFFLINE", message: deps.refusal() } } };
      outbox.enqueue({ id: command.clientCommandId, route: "/api/commands", body: command });
      log({ type: "device.offline_queued", command: command.type });
      const answer = Buffer.from(JSON.stringify({ ok: true, queued: true, clientCommandId: command.clientCommandId })).toString("base64");
      return { status: 200, body: { status: 202, contentType: "application/json", body: answer, synced: false } };
    },
    stats: () => outbox.stats()
  };
}