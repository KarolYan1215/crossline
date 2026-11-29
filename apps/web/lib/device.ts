import "server-only";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ACTIVITY_HOURLY, ACTIVITY_HOURLY_DAYS, ACTIVITY_LAST_ACTIVE, ACTIVITY_LONG_GAPS, AGENT_HISTORY_CONSENT, AGENT_HISTORY_SUMMARY, DEVICE_DOCUMENTS_SETTING,
  DEVICE_FOLDERS_SETTING, DEVICE_IDEMPOTENCY_HEADER, DEVICE_LIMITS, DEVICE_LAST_SEEN_SETTING, DEVICE_SEEN_KEEP, DEVICE_SEEN_SETTING, INPUT_RHYTHM_BUCKETS, INPUT_RHYTHM_CONSENT,
  NODE_COMPUTE_SETTING, NODE_STATUS_SETTING, SLEEP_TRACKING_CONSENT, DEVICE_CALENDAR_SETTING, GRAPH_READ_ACCOUNTS_SETTING, gitCommitEvent, readByHostedGraph, readDeviceCalendar, readGraphReadAccounts, type DeviceCalendarPayload, type DeviceCommitsPayload,
  type AccessContext, type ActivityHour, type DeviceActivityPayload, type DeviceFolder, type DeviceRecordingsPayload, type DeviceSourcesPayload, type InputRhythmBucket
} from "@crossline/core";
import { ACTIVITY_DETAIL_CONSENT, dataDirectory, getStore, LOCAL_ACTIVITY_CONSENT } from "./crossline";
import { TOKEN_SETTING, workspaceForDeviceToken } from "./energy";
import { readLocale } from "@crossline/db";
import { tFor } from "./i18n";
import { tOf } from "./locale";

/**
 * The hosted side of device mode (docs/device-mode.md): a linked computer sends what it read on itself, with the `device` token, and it is
 * written here the way the machine's own worker would have written it — so the energy model, the portrait's work history, the interview,
 * filing and the recording digest read it unchanged. Only the shapes `cleanActivityPayload`/`cleanSourcesPayload`/`cleanRecordingsPayload`
 * keep ever reach these functions.
 */
/**
 * A linked computer's long-poll change feed alone sends one request a change (`apps/worker/src/device/mirror.ts`), and file fetches add to it:
 * 600 an hour stalled a busy day's sync (2026-11-29). One a second on average still stops a runaway loop.
 */
const MAX_PER_HOUR = 3600;
/** The device's own retention for screen activity (apps/worker/src/activity-recorder.ts), kept here for what it sends. */
const ACTIVITY_TITLE_DAYS = 14;
const ACTIVITY_ROW_DAYS = 90;
const RECENT_SETTING = "device.recent";
const read = <T>(raw: string | null | undefined, fallback: T): T => { try { return raw ? JSON.parse(raw) as T : fallback; } catch { return fallback; } };

export type DeviceAccess = { ctx: AccessContext; key: string } | { response: Response };

/**
 * A device request's context: the `device` token as `Authorization: Bearer`, at most `MAX_PER_HOUR` sends an hour, and an idempotency key (the
 * header). A key seen before is answered `duplicate: true` by the caller without applying anything again.
 */
export function deviceAccess(request: Request, options: { needsKey?: boolean } = {}): DeviceAccess {
  const bearer = /^Bearer\s+([A-Za-z0-9_-]{20,100})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  const workspaceId = bearer ? workspaceForDeviceToken(bearer, "device") : undefined;
  const store = getStore();
  const ownerId = workspaceId ? store.getWorkspaceOwnerId(workspaceId) : undefined;
  if (!workspaceId || !ownerId) return { response: Response.json({ ok: false, code: "DEVICE_TOKEN_INVALID", message: tFor(workspaceId ? readLocale(store, workspaceId) : undefined)("设备令牌无效或已撤销。") }, { status: 401 }) };
  const key = (request.headers.get(DEVICE_IDEMPOTENCY_HEADER) ?? "").trim();
  if (options.needsKey !== false && !/^[A-Za-z0-9:._-]{8,160}$/.test(key)) return { response: Response.json({ ok: false, code: "DEVICE_IDEMPOTENCY_KEY_REQUIRED" }, { status: 400 }) };
  const now = Date.now();
  // Counted per minute (`{minute: count}`, the last hour's): a list of every send's time grew to thousands of numbers rewritten each send.
  const minute = Math.floor(now / 60_000);
  const counts = read<unknown>(store.getSetting(workspaceId, RECENT_SETTING), {});
  const recent = Object.fromEntries(Object.entries(counts && typeof counts === "object" && !Array.isArray(counts) ? counts : {})
    .filter(([at, count]) => minute - Number(at) < 60 && typeof count === "number"));
  if (Object.values(recent).reduce((sum, count) => sum + (count as number), 0) >= MAX_PER_HOUR) {
    return { response: Response.json({ ok: false, code: "DEVICE_RATE_LIMITED" }, { status: 429, headers: { "retry-after": "60" } }) };
  }
  recent[minute] = ((recent[minute] as number | undefined) ?? 0) + 1;
  store.setSetting(workspaceId, RECENT_SETTING, JSON.stringify(recent));
  const label = (request.headers.get("x-crossline-device") ?? "").replace(/[^\p{L}\p{N} ._-]/gu, "").slice(0, 60);
  store.setSetting(workspaceId, DEVICE_LAST_SEEN_SETTING, JSON.stringify({ at: new Date(now).toISOString(), ...(label ? { label } : {}) }));
  return { key, ctx: { principalId: ownerId, workspaceId, role: "owner", identity: { provider: "credential", issuer: "crossline-device", subject: ownerId },
    authMethod: "device-token", requestId: `device:${now}` } };
}

/** Whether this send's key was applied already. */
export function seenBefore(workspaceId: string, key: string): boolean {
  return read<string[]>(getStore().getSetting(workspaceId, DEVICE_SEEN_SETTING), []).includes(key);
}
/** Records a key once its send has been applied, the last `DEVICE_SEEN_KEEP` kept. */
export function markSeen(workspaceId: string, key: string): void {
  const seen = read<string[]>(getStore().getSetting(workspaceId, DEVICE_SEEN_SETTING), []).filter((item) => item !== key);
  getStore().setSetting(workspaceId, DEVICE_SEEN_SETTING, JSON.stringify([...seen, key].slice(-DEVICE_SEEN_KEEP)));
}

/**
 * One device send, the same for every kind: the token and key checked, the body read (at most `DEVICE_LIMITS.bodyBytes`) and cleaned to
 * its known shape, a repeated key answered without applying it again, and the key recorded once the send was applied.
 */
export async function handleDeviceSend<T>(request: Request, clean: (raw: unknown) => T, apply: (ctx: AccessContext, payload: T) => Record<string, number>): Promise<Response> {
  const access = deviceAccess(request);
  if ("response" in access) return access.response;
  if (Number(request.headers.get("content-length") ?? "0") > DEVICE_LIMITS.bodyBytes) return Response.json({ ok: false, code: "DEVICE_BODY_TOO_LARGE" }, { status: 413 });
  const text = await request.text();
  if (text.length > DEVICE_LIMITS.bodyBytes) return Response.json({ ok: false, code: "DEVICE_BODY_TOO_LARGE" }, { status: 413 });
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return Response.json({ ok: false, code: "INVALID_JSON" }, { status: 400 }); }
  if (seenBefore(access.ctx.workspaceId, access.key)) return Response.json({ ok: true, duplicate: true });
  const outcome = apply(access.ctx, clean(raw));
  markSeen(access.ctx.workspaceId, access.key);
  return Response.json({ ok: true, ...outcome });
}

/** The 「这台电脑」 card: whether a device token exists, and when a device last sent anything. */
export function deviceStatus(workspaceId: string): { linked: boolean; lastSeen: { at: string; label?: string } | null; folders: DeviceFolder[]; documents: number } {
  const store = getStore();
  return { linked: Boolean(store.getSetting(workspaceId, TOKEN_SETTING.device)),
    lastSeen: read<{ at: string; label?: string } | null>(store.getSetting(workspaceId, DEVICE_LAST_SEEN_SETTING), null),
    folders: read<DeviceFolder[]>(store.getSetting(workspaceId, DEVICE_FOLDERS_SETTING), []),
    documents: Object.keys(read<Record<string, string>>(store.getSetting(workspaceId, DEVICE_DOCUMENTS_SETTING), {})).length };
}

/**
 * 「作为算力节点」 on the hosted card (docs/compute-node.md): every account may switch it on for its own computer (scheme C: a node serves
 * only the account whose token it holds), and the last thing the hosted worker saw of the node. Switching it off lets a connected node go within one heartbeat (15 s); the
 * account's runs are on the server again from then.
 */
export type ComputeNodeView = { available: boolean; enabled: boolean; status: { state: string; host?: string; codex?: string; at: string; message?: string } | null };
export function computeNodeStatus(workspaceId: string): ComputeNodeView {
  const store = getStore();
  return { available: true, enabled: store.getSetting(workspaceId, NODE_COMPUTE_SETTING) === "on",
    status: read<ComputeNodeView["status"]>(store.getSetting(workspaceId, NODE_STATUS_SETTING), null) };
}
export function setComputeNode(workspaceId: string, enabled: boolean): ComputeNodeView {
  const store = getStore();
  if (enabled) store.setSetting(workspaceId, NODE_COMPUTE_SETTING, "on"); else store.deleteSetting(workspaceId, NODE_COMPUTE_SETTING);
  return computeNodeStatus(workspaceId);
}

/** 撤销: the token goes, so the device's next send is refused; what it sent stays (it is the person's material). */
export function revokeDeviceToken(workspaceId: string): void {
  const store = getStore();
  store.deleteSetting(workspaceId, TOKEN_SETTING.device);
  store.deleteSetting(workspaceId, DEVICE_LAST_SEEN_SETTING);
}

const set = (workspaceId: string, key: string, value: unknown) => getStore().setSetting(workspaceId, key, JSON.stringify(value));
const drop = (workspaceId: string, key: string) => { if (getStore().getSetting(workspaceId, key) !== undefined) getStore().deleteSetting(workspaceId, key); };

/**
 * Screen activity from the device. Each consent is written as the device holds it, and one that is off deletes what it covered here, as
 * turning it off on the machine does there. Daily rows and hours are merged by day and hour; idle stretches are the device's list; the
 * segments of the span sent replace what was here for it.
 */
export function applyDeviceActivity(ctx: AccessContext, payload: DeviceActivityPayload): { daily: number; hourly: number; gaps: number; rhythm: number; segments: number } {
  const store = getStore(), ws = ctx.workspaceId, { consents } = payload;
  store.setSetting(ws, LOCAL_ACTIVITY_CONSENT, consents.activity ? "granted" : "denied");
  store.setSetting(ws, ACTIVITY_DETAIL_CONSENT, consents.detail ? "granted" : "denied");
  store.setSetting(ws, SLEEP_TRACKING_CONSENT, consents.sleep ? "granted" : "denied");
  store.setSetting(ws, INPUT_RHYTHM_CONSENT, consents.rhythm ? "granted" : "denied");
  store.setSetting(ws, AGENT_HISTORY_CONSENT, consents.agentHistory ? "on" : "off");
  const counted = { daily: 0, hourly: 0, gaps: 0, rhythm: 0, segments: 0 };

  if (consents.activity || consents.detail) {
    for (const row of payload.daily) {
      const { day, ...aggregate } = row;
      store.upsertDailyActivity({ ownerId: ctx.principalId, workspaceId: ws, day, aggregate, observedAt: new Date().toISOString() });
      counted.daily += 1;
    }
    const hours = new Map(read<ActivityHour[]>(store.getSetting(ws, ACTIVITY_HOURLY), []).map((hour) => [hour.start, hour]));
    for (const hour of payload.hourly) hours.set(hour.start, hour);
    const since = new Date(Date.now() - ACTIVITY_HOURLY_DAYS * 86_400_000).toISOString();
    set(ws, ACTIVITY_HOURLY, [...hours.values()].filter((hour) => hour.start >= since).sort((a, b) => a.start.localeCompare(b.start)));
    counted.hourly = payload.hourly.length;
  } else drop(ws, ACTIVITY_HOURLY);

  // Segments, with their titles masked on the device (2026-11-24), are kept one row per start and app, so a resend never adds a second;
  // the device's retention holds here too: titles blanked after 14 days, rows gone after 90.
  if (consents.detail) {
    const before = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    counted.segments = store.upsertDeviceActivitySegments(ws, payload.segments, before(ACTIVITY_TITLE_DAYS));
    store.pruneActivity(ws, before(ACTIVITY_TITLE_DAYS), before(ACTIVITY_ROW_DAYS));
  } else store.deleteActivitySegments(ws);

  if (consents.sleep) {
    set(ws, ACTIVITY_LONG_GAPS, payload.gaps);
    if (payload.lastActive) store.setSetting(ws, ACTIVITY_LAST_ACTIVE, payload.lastActive);
    counted.gaps = payload.gaps.length;
  } else { drop(ws, ACTIVITY_LONG_GAPS); drop(ws, ACTIVITY_LAST_ACTIVE); }

  if (consents.rhythm) {
    const buckets = new Map(read<InputRhythmBucket[]>(store.getSetting(ws, INPUT_RHYTHM_BUCKETS), []).map((bucket) => [bucket.start, bucket]));
    for (const bucket of payload.rhythm) buckets.set(bucket.start, bucket);
    const since = new Date(Date.now() - 14 * 86_400_000).toISOString();
    set(ws, INPUT_RHYTHM_BUCKETS, [...buckets.values()].filter((bucket) => bucket.start >= since).sort((a, b) => a.start.localeCompare(b.start)));
    counted.rhythm = payload.rhythm.length;
  } else drop(ws, INPUT_RHYTHM_BUCKETS);

  if (consents.agentHistory && payload.agentHistory) set(ws, AGENT_HISTORY_SUMMARY, payload.agentHistory);
  else if (!consents.agentHistory) drop(ws, AGENT_HISTORY_SUMMARY);
  return counted;
}

/** Where a device document's text is kept here: the text itself, since the original stays on that computer. */
function writeText(sha256: string, text: string): string {
  const root = path.resolve(dataDirectory(), "sources");
  mkdirSync(root, { recursive: true });
  const target = path.join(root, `${sha256}.device.txt`);
  writeFileSync(target, text, "utf8");
  return pathToFileURL(target).href;
}
/** The name the hosted copy goes by: the original's, with `.txt` after a format the copy is no longer in (a PDF's text is not a PDF). */
const textName = (fileName: string) => /\.(txt|md|markdown|csv|tsv|json|log)$/i.test(fileName) ? fileName : `${fileName}.txt`;

/**
 * Files from the device's authorized folders. Each is kept once, by the original file's sha256 (so the same syllabus uploaded here later
 * is the same document), with its text; a removal deletes only a document a device brought in. The folders' labels and lines are kept
 * for display — never their paths on that machine.
 */
export function applyDeviceSources(ctx: AccessContext, payload: Required<DeviceSourcesPayload>): { saved: number; existing: number; removed: number } {
  const store = getStore(), ws = ctx.workspaceId;
  const known = read<Record<string, string>>(store.getSetting(ws, DEVICE_DOCUMENTS_SETTING), {});
  const folders = new Map(read<DeviceFolder[]>(store.getSetting(ws, DEVICE_FOLDERS_SETTING), []).map((folder) => [folder.id, folder]));
  if (payload.folders.length) set(ws, DEVICE_FOLDERS_SETTING, payload.folders);
  for (const folder of payload.folders) folders.set(folder.id, folder);
  const counted = { saved: 0, existing: 0, removed: 0 };
  for (const doc of payload.documents) {
    const existing = store.listSourceDocuments(ws).find((item) => item.sha256 === doc.sha256);
    // Already here: the device's own earlier send, or the same folder file a whole-ledger copy brought before device mode (same name) —
    // both are the device's to remove later. An upload of the same content under another name stays the person's.
    if (existing) {
      counted.existing += 1;
      // i18n-ignore: the stored marker a device's documents carry
      if (!known[doc.sha256] && (existing.extractionNote?.startsWith("来自电脑") || existing.fileName === doc.fileName)) known[doc.sha256] = existing.id;
      continue;
    }
    const folder = folders.get(doc.folderId);
    const id = `device-${doc.sha256.slice(0, 24)}`;
    // i18n-ignore: stored and matched (the marker above), kept as written
    const note = `来自电脑${folder ? `的「${folder.label}」文件夹` : ""}，原文件留在那台电脑上。${doc.note ? ` ${doc.note}` : ""}`.slice(0, 400);
    const saved = store.saveSourceDocument({ id, ownerId: ctx.principalId, workspaceId: ws, kind: "text", fileName: textName(doc.fileName).slice(-200), mediaType: "text/plain",
      sha256: doc.sha256, uri: writeText(doc.sha256, doc.text), extractedText: doc.text, extractionStatus: doc.status === "pending" ? "failed" : doc.status,
      extractionNote: note, createdAt: doc.createdAt });
    known[doc.sha256] = saved.id;
    counted.saved += 1;
  }
  for (const sha of payload.remove) {
    const id = known[sha];
    if (!id) continue;
    delete known[sha];
    const gone = store.deleteSourceDocument(ws, id);
    if (!gone) continue;
    counted.removed += 1;
    if (!gone.uriInUse) { try { rmSync(fileURLToPath(gone.uri), { force: true }); } catch { /* not a local copy */ } }
  }
  set(ws, DEVICE_DOCUMENTS_SETTING, known);
  return counted;
}

/**
 * Transcripts the device made of its own recordings, and those it found silent: each is the same `recording.transcribed` /
 * `recording.silent` event the machine's own worker writes, keyed by the audio's sha256 — so the digest takes it up here, and the same
 * audio sent to the server inbox from the phone is recognised and not transcribed again.
 */
export function applyDeviceRecordings(ctx: AccessContext, payload: Required<DeviceRecordingsPayload>): { transcripts: number; silent: number } {
  const store = getStore(), ws = ctx.workspaceId;
  const counted = { transcripts: 0, silent: 0 };
  for (const item of payload.transcripts) {
    if (store.listEvents(ws, { type: "recording.changed", change: ["transcribed", "silent"], entityId: item.audioSha }).length) continue;
    const sha256 = createHash("sha256").update(item.text, "utf8").digest("hex");
    const doc = store.saveSourceDocument({ id: `device-rec-${item.audioSha.slice(0, 20)}`, ownerId: ctx.principalId, workspaceId: ws, kind: "text",
      // i18n-ignore: the name transcripts are known by, as the worker writes it
      fileName: `${item.label}/${item.fileName} 转写.txt`.slice(-200), mediaType: "text/plain", sha256, uri: writeText(sha256, item.text), extractedText: item.text,
      extractionStatus: "done", extractionNote: tOf(ctx)("电脑本机转写：录音 {{minutes}} 分钟，有人声约 {{speech}} 分钟；录音留在那台电脑上（sha256 {{sha}}）。",
        { minutes: Math.max(1, Math.round(item.seconds / 60)), speech: Math.round(item.speechSeconds / 60), sha: item.audioSha.slice(0, 12) }),
      createdAt: new Date().toISOString() });
    store.appendEvent({ ownerId: ctx.principalId, workspaceId: ws, idempotencyKey: `recording.transcribed:${item.audioSha}`, type: "recording.changed",
      entityId: item.audioSha, payload: { fileName: item.fileName, seconds: item.seconds, speechSeconds: item.speechSeconds, workMs: item.workMs, wallMs: item.wallMs,
        documentId: doc.id, where: "device", folderId: item.folderId, change: "transcribed" } });
    counted.transcripts += 1;
  }
  for (const item of payload.silent) {
    if (store.listEvents(ws, { type: "recording.changed", change: ["transcribed", "silent"], entityId: item.audioSha }).length) continue;
    store.appendEvent({ ownerId: ctx.principalId, workspaceId: ws, idempotencyKey: `recording.silent:${item.audioSha}`, type: "recording.changed",
      entityId: item.audioSha, payload: { fileName: item.fileName, seconds: item.seconds, speechSeconds: item.speechSeconds, workMs: item.workMs, where: "device",
        folderId: item.folderId, change: "silent" } });
    counted.silent += 1;
  }
  return counted;
}

/**
 * Commits of the repositories authorized on the device (docs/plans/execution-gates-1124.md J1 「git 提交」): one `git.commit_seen` event
 * each, keyed by repository and id, so a resend adds nothing. Names and subjects arrive masked; no diff ever comes here.
 */
export function applyDeviceCommits(ctx: AccessContext, payload: DeviceCommitsPayload): { added: number; existing: number } {
  const store = getStore();
  const counted = { added: 0, existing: 0 };
  for (const commit of payload.commits) {
    if (store.appendEvent({ ownerId: ctx.principalId, workspaceId: ctx.workspaceId, ...gitCommitEvent(commit) }).inserted) counted.added += 1;
    else counted.existing += 1;
  }
  return counted;
}

/**
 * The Outlook calendars the computer read with its own Microsoft sign-in (docs/device-mode.md 「Outlook 日历」): the last send replaces the
 * one before, and the hosted worker's calendar sync reads it on its next pass. A calendar the computer no longer sends (unticked there,
 * or its account signed out and the list sent empty) takes its blocks out of the plan now: with no other calendar left there would be no
 * sync to do it. A send that failed on the computer never arrives, so what was sent last stays while the computer is off. A calendar of an
 * account this site now reads itself (`calendar.graph.read`) is not withdrawn: its blocks, under the same key, are the site's own read.
 */
export function applyDeviceCalendar(ctx: AccessContext, payload: DeviceCalendarPayload): { calendars: number; events: number; withdrawn: number } {
  const store = getStore();
  const before = readDeviceCalendar(store.getSetting(ctx.workspaceId, DEVICE_CALENDAR_SETTING))?.sources ?? [];
  const kept = new Set(payload.sources.map((source) => source.key));
  const hosted = readGraphReadAccounts(store.getSetting(ctx.workspaceId, GRAPH_READ_ACCOUNTS_SETTING));
  const gone = new Set(before.map((source) => source.key).filter((key) => !kept.has(key) && !readByHostedGraph(key, hosted)));
  if (payload.sources.length) set(ctx.workspaceId, DEVICE_CALENDAR_SETTING, payload); else drop(ctx.workspaceId, DEVICE_CALENDAR_SETTING);
  const plan = store.listPlanVersions(ctx.workspaceId)[0];
  const blocks = (plan?.payload as { blocks?: Array<{ sourceKey?: unknown }> } | undefined)?.blocks;
  let withdrawn = 0;
  if (plan && gone.size && Array.isArray(blocks)) {
    const left = blocks.filter((block) => !(typeof block.sourceKey === "string" && gone.has(block.sourceKey)));
    withdrawn = blocks.length - left.length;
    if (withdrawn) store.savePlanVersion({ ...plan, payload: { ...(plan.payload as object), blocks: left } });
  }
  return { calendars: payload.sources.length, events: payload.sources.reduce((total, source) => total + source.events.length, 0), withdrawn };
}

/**
 * What the Settings calendar card says of who reads Outlook: the accounts this site reads with its own sign-in (`hosted`), and when the
 * computer last read the calendars it still reads for the rest, and how many calendars and events it sent (`computer`).
 */
export function outlookReadStatus(workspaceId: string): { hosted: string[]; computer?: { readAt: string; calendars: string[]; events: number } } {
  const store = getStore();
  const hosted = readGraphReadAccounts(store.getSetting(workspaceId, GRAPH_READ_ACCOUNTS_SETTING));
  const sent = readDeviceCalendar(store.getSetting(workspaceId, DEVICE_CALENDAR_SETTING));
  const sources = (sent?.sources ?? []).filter((source) => !readByHostedGraph(source.key, hosted));
  return { hosted: hosted.map((account) => account.username || account.id),
    ...(sent && sources.length ? { computer: { readAt: sent.readAt, calendars: sources.map((source) => source.label),
      events: sources.reduce((total, source) => total + source.events.length, 0) } } : {}) };
}
