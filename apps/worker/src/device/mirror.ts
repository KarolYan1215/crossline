import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { applyMirrorChanges, DEVICE_LOCAL_TABLES, isMirrorChanges, isWorkspaceMirror, replaceWorkspaceFrom, type CrosslineStore } from "@crossline/db";
import { tOfWorkspace } from "../locale";
import { folderDocuments } from "../source-folders";
import type { DeviceState } from "./payloads";

/**
 * The device mirror (docs/device-mode.md): the hosted ledger, one way, onto this computer's own workspace, every ten minutes while
 * linked. Nothing goes back up this way (the outbox stays the only way up), so there is nothing to merge and no model work runs twice.
 * Kept from this computer: its own settings (`mirrorLocalSetting`), its screen segments (titles stay here), its daily activity rows, the
 * files its folders read and the recordings it transcribed, with their events — everything the device passes and the `/device` page read.
 */
export const MIRROR_INTERVAL_MS = 10 * 60_000;
export const MIRROR_BACKUPS_KEPT = 3;

/**
 * `error` is what the device page shows; `code` names it. `outdated` is the install (`installVersion`) on which the site's ledger was
 * found newer than this computer's schema: no further fetch is made until the installed version changes.
 */
export type MirrorState = { at?: string; etag?: string; checkedAt?: string; error?: string; errorAt?: string; code?: string; outdated?: string;
  /** The change feed's number this copy holds (docs/plans/realtime-sync-1128.md §2.1); absent until a site that has the feed sent a snapshot. */
  seq?: number;
  /** Site file id → this computer's id of the same file, so later feed batches name the local one. */
  twins?: Record<string, string>;
  /** The site's ids of the same workspace and owner, so a forwarded write names the site's (`device/forward.ts`). */
  site?: { workspaceId: string; ownerId: string };
  /**
   * The link this copy is taken through: the site's address and the account the token belongs to (`link.json`). Another one, or a state
   * from before it was kept, discards `seq`, `etag`, `twins` and `site` and starts over from a whole snapshot (the incident of 2026-11-29).
   */
  from?: { url: string; email?: string } };

/** Whether this copy was taken through this link: same site address, same account (an old link that names no account matches only one that names none). */
const sameLink = (from: MirrorState["from"], link: { url: string; email?: string | undefined }) =>
  from?.url === link.url && (from.email ?? "") === (link.email ?? "");

/** How long one feed request waits on the site for a change; the next one goes out as soon as it answers. */
export const FEED_WAIT_SECONDS = 25;
/** After a failed feed request, before the next. */
export const FEED_RETRY_MS = 60_000;
/** When the next mirror pass is due: at once while following the feed, after a minute when it failed, else the old ten minutes. */
export const nextMirrorDelay = (mirror: MirrorState | undefined) =>
  mirror?.seq === undefined ? MIRROR_INTERVAL_MS : mirror.error ? FEED_RETRY_MS : 1_000;

export const DEVICE_INSTALL_OUTDATED = "DEVICE_INSTALL_OUTDATED";
/** What changes when this computer's Crossline is updated: the launcher's release and the ledger schema the code migrated to. */
export const installVersion = (store: CrosslineStore) => `${process.env.CROSSLINE_APP_VERSION ?? "dev"}:${store.schemaVersion()}`;

const LOCAL_EVENTS = /^(?:recording\.(?:transcribed|silent)|sources\.folder_)/;

/** Which local rows the device keeps over the mirror. */
export function deviceKeeps(store: CrosslineStore, workspaceId: string): (table: string, row: Record<string, unknown>) => boolean {
  const documents = new Set(folderDocuments(store, workspaceId).keys());
  for (const event of store.listEvents(workspaceId, { type: "recording.changed", change: ["transcribed", "silent"] })) {
    const id = (event.payload as { documentId?: unknown }).documentId;
    if (typeof id === "string" && id) documents.add(id);
  }
  return (table, row) => table === "source_documents" ? documents.has(String(row.id))
    : table === "events" ? LOCAL_EVENTS.test(String(row.type))
    : table === "energy_observations" ? String(row.id).startsWith("local-activity:")
    : false;
}

/** One copy of the ledger file a day, before the day's first replace; the last three kept. */
async function backupOnce(store: CrosslineStore, ledger: string, now: Date): Promise<void> {
  const file = `${ledger}.mirror-${now.toISOString().slice(0, 10)}.bak`;
  if (existsSync(file)) return;
  await store.backupTo(file);
  const prefix = `${path.basename(ledger)}.mirror-`;
  const copies = readdirSync(path.dirname(ledger)).filter((name) => name.startsWith(prefix) && name.endsWith(".bak")).sort();
  for (const old of copies.slice(0, -MIRROR_BACKUPS_KEPT)) rmSync(path.join(path.dirname(ledger), old), { force: true });
}

/**
 * A copy of the ledger file made when the person confirms linking to another account (link.ts), before the first mirror replaces it.
 * Its own name, so it is never the day's copy `backupOnce` skips for already existing, and never pruned with those: on the day of the
 * incident (2026-11-29) the day's copy was the only one of the person's own ledger, and a second link must not replace it.
 */
export async function backupBeforeLink(store: CrosslineStore, ledger: string, now = new Date()): Promise<string> {
  const file = `${ledger}.link-${now.toISOString().replace(/[:.]/g, "-")}.bak`;
  await store.backupTo(file);
  return file;
}

/**
 * Fetches the mirror (with the last ETag, so an unchanged ledger is a 304) and replaces this computer's workspace with it. Records the
 * outcome in `state.mirror`, outside the ledger (the ledger is what gets replaced); a failure is said there and tried again next pass.
 */
export async function mirrorPass(input: { store: CrosslineStore; ledger: string; workspaceId: string | undefined;
  link: { url: string; token: string | undefined; email?: string | undefined };
  state: DeviceState; fetch?: typeof fetch; now?: Date; waitSeconds?: number }): Promise<MirrorState> {
  const { store, workspaceId, link, state } = input;
  const now = input.now ?? new Date();
  // Linked to another site or account since this copy was taken (the incident of 2026-11-29: relinked from a test account to the owner's,
  // the copy kept its feed number and followed the owner's new changes on top of the test account's whole ledger), or a state from before
  // the link was kept here (that day's copy, repaired by this on the first start after the update): the copy's place in the feed means
  // nothing here. It starts over as a first link does: no number, no ETag, no twins, and the next snapshot replaces every mirrored row of
  // this workspace (`replaceWorkspaceFrom`; what this computer keeps of its own stays). `seq` absent meanwhile, so no page renders it.
  const from = { url: link.url, ...(link.email ? { email: link.email } : {}) };
  const previous: MirrorState = sameLink(state.mirror?.from, link) ? state.mirror ?? {} : (state.mirror = { from });
  const { code: _code, outdated: _outdated, ...rest } = previous;
  let kept: MirrorState = rest;
  const failed = (error: string) => (state.mirror = { ...kept, error, errorAt: now.toISOString() });
  if (!workspaceId) return failed("DEVICE_NO_LOCAL_WORKSPACE");
  if (!link.token) return failed("DEVICE_TOKEN_UNREADABLE");
  const installed = installVersion(store);
  // The site's ledger has tables or columns this install does not know: fetching again changes nothing until it is updated.
  if (previous.code === DEVICE_INSTALL_OUTDATED && previous.outdated === installed) return previous;
  const get = (route: string, headers: Record<string, string> = {}, timeoutMs = 5 * 60_000) =>
    (input.fetch ?? fetch)(new URL(route, link.url), { signal: AbortSignal.timeout(timeoutMs), headers: { authorization: `Bearer ${link.token}`, ...headers } });
  const recordingShas = () => store.listEvents(workspaceId, { type: "recording.changed", change: ["transcribed", "silent"] }).map((event) => event.entityId);
  // Recordings the site transcribed itself (the phone's inbox) reach this ledger too: they are the site's, never this device's to send.
  const adoptSiteRecordings = (ours: Set<string>) => { state.recordings = [...new Set([...state.recordings, ...recordingShas().filter((sha) => !ours.has(sha))])]; };
  try {
    // Following the feed (docs/plans/realtime-sync-1128.md §2.1): changes after the number held, applied row by row, until the site has
    // no more. A site without the feed (404) or one whose feed no longer reaches back (`reset`) sends a whole snapshot instead.
    // A site that answered with an error or did not answer (a redeploy, a restart) is asked for the feed again: a whole snapshot after every
    // such failure built the site's whole ledger in memory each pass, and on 2026-11-29 that ran its web container out of memory eighteen
    // times in twenty minutes, so the feed never came back. Only a failure of this ledger's own (a body it could not take) starts over.
    const siteFailed = /^DEVICE_MIRROR_HTTP_|fetch failed|timeout|aborted|ECONN|socket/i.test(previous.error ?? "");
    if (previous.seq !== undefined && (!previous.error || siteFailed)) {
      let seq = previous.seq, twins = previous.twins ?? {}, applied = 0, snapshot = false, site = previous.site;
      for (let round = 0; round < 20; round++) {
        const wait = round === 0 ? input.waitSeconds ?? FEED_WAIT_SECONDS : 0;
        const response = await get(`/api/device/changes?since=${seq}&wait=${wait}`, {}, (wait + 60) * 1000);
        if (response.status === 404) { snapshot = true; break; }
        if (!response.ok) return failed(`DEVICE_MIRROR_HTTP_${response.status}`);
        const feed = JSON.parse(gunzipSync(Buffer.from(await response.arrayBuffer())).toString("utf8")) as unknown;
        if (!isMirrorChanges(feed)) return failed("DEVICE_MIRROR_INVALID");
        // A feed of another workspace than the one this copy holds (the token now belongs to another account on the same site): its rows
        // must not land on the other's, so a whole snapshot of this one instead, which replaces them.
        // Dropped from the state at once, so a snapshot that fails leaves no number to follow on from.
        if (site && (site.workspaceId !== feed.workspaceId || site.ownerId !== feed.ownerId)) { kept = state.mirror = { from }; snapshot = true; break; }
        if (feed.reset) { snapshot = true; break; }
        site = { workspaceId: feed.workspaceId, ownerId: feed.ownerId };
        if (feed.changes.length) {
          await backupOnce(store, input.ledger, now);
          const ours = new Set(recordingShas());
          const result = applyMirrorChanges(store, feed, { workspaceId, keep: deviceKeeps(store, workspaceId), spare: [...DEVICE_LOCAL_TABLES], twins });
          twins = result.twins;
          applied += result.applied;
          adoptSiteRecordings(ours);
        }
        seq = feed.seq;
        if (!feed.more) break;
      }
      const { error: _error, errorAt: _errorAt, ...ok } = kept;
      if (!snapshot) return (state.mirror = { ...ok, seq, twins, ...(site ? { site } : {}), checkedAt: now.toISOString(), ...(applied ? { at: now.toISOString() } : {}) });
    }
    // A whole snapshot. The ETag only while not following a feed: after a reset the whole body is needed, and its `seq` with it.
    const useEtag = previous.etag && !previous.error && previous.seq === undefined;
    const response = await get("/api/device/snapshot", useEtag ? { "if-none-match": previous.etag! } : {});
    if (response.status === 304) return (state.mirror = { ...previous, checkedAt: now.toISOString() });
    if (!response.ok) return failed(`DEVICE_MIRROR_HTTP_${response.status}`);
    const mirror = JSON.parse(gunzipSync(Buffer.from(await response.arrayBuffer())).toString("utf8")) as unknown;
    if (!isWorkspaceMirror(mirror)) return failed("DEVICE_MIRROR_INVALID");
    await backupOnce(store, input.ledger, now);
    const ours = new Set(recordingShas());
    let twins: Record<string, string> = {};
    replaceWorkspaceFrom(store, mirror, { workspaceId, keep: deviceKeeps(store, workspaceId), spare: [...DEVICE_LOCAL_TABLES], onTwins: (found) => { twins = found; } });
    adoptSiteRecordings(ours);
    return (state.mirror = { from, at: now.toISOString(), checkedAt: now.toISOString(), etag: response.headers.get("etag") ?? "",
      site: { workspaceId: mirror.workspaceId, ownerId: mirror.ownerId }, ...(typeof mirror.seq === "number" ? { seq: mirror.seq, twins } : {}) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/^RESTORE_UNKNOWN_(?:TABLE|COLUMN)/.test(message))
      return (state.mirror = { ...kept, error: tOfWorkspace(store, workspaceId)("需要更新这台电脑上的 Crossline"), errorAt: now.toISOString(),
        code: DEVICE_INSTALL_OUTDATED, outdated: installed });
    return failed(message.slice(0, 200));
  }
}
