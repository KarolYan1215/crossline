import { ACTIVITY_CATEGORIES, type ActivityHour, type InputRhythmBucket } from "./activity-state";
import type { AgentHistorySummary } from "./agent-history";
import { FIGURE_FILE } from "./portrait-figure";

/**
 * Device mode (docs/device-mode.md, the owner's decision of 2026-10-22): the hosted site is the one primary ledger, and a local install
 * linked to it is a *device* of that account. The device does only what needs its own machine — screen activity, idle stretches, input
 * rhythm, authorized folders, local recordings, the coding-agent time summary, commits of authorized git repositories — and sends the
 * results here, in the shapes below. Nothing else of the machine travels: no app name (only a salted hash used to count switches), no
 * audio. Window titles travel since 2026-11-24 (the owner's decision, docs/plans/execution-gates-1124.md round 3–4), under the detail
 * consent only and masked on the device first (`maskPrivate`: 「仅本地」 folders and PDK terms become `[仅本地]`).
 */

/** The request header carrying a send's idempotency key; a repeated key is answered `duplicate: true` and applied once. */
export const DEVICE_IDEMPOTENCY_HEADER = "idempotency-key";
/** The hosted setting holding the last keys seen (newest last), so a retry after a lost answer is not applied twice. */
export const DEVICE_SEEN_SETTING = "device.seen";
export const DEVICE_SEEN_KEEP = 500;
/** The hosted setting with the last time a device sent anything, and its label: shown on the 「这台电脑」 card. */
export const DEVICE_LAST_SEEN_SETTING = "device.lastSeen";
/** The hosted setting mapping each document a device sent (by the original file's sha256) to the document id it became here. */
export const DEVICE_DOCUMENTS_SETTING = "device.documents";
/** The hosted setting with the device's folders: label, lines, counts — never the path on that machine. */
export const DEVICE_FOLDERS_SETTING = "device.folders";

/**
 * The compute node (docs/compute-node.md): the hosted switch 「作为算力节点」 ("on" while the site accepts this account's computer as the
 * runtime for its model runs; any account may, for its own computer — scheme C) and the last thing the hosted worker saw of the node (`NodeStatus` JSON).
 */
export const NODE_COMPUTE_SETTING = "node.compute";
export const NODE_STATUS_SETTING = "node.status";
/** The hosted setting holding the sha256 of the `device` token, which the node signs in with too. */
export const DEVICE_TOKEN_SETTING = "device.token.sha256";
/**
 * The standalone compute node (the 「Crossline 节点」 installer, docs/compute-node.md): its own token, made when the person approves its
 * pairing code on the 「这台电脑」 card, so pairing it never replaces a linked device's token; and the computer it was paired with.
 */
export const NODE_TOKEN_SETTING = "node.token.sha256";
export const NODE_PAIRED_SETTING = "node.paired";
/** Where the 「Crossline 节点」 installer is published (the one place the address is written; docs/compute-node.md 「独立安装包」). */
export const NODE_INSTALLER_URL = "https://github.com/KarolYan1215/crossline-releases/releases/latest/download/Crossline-Node-Setup.exe";
/** The printed install guide published beside it (docs/node-install-guide.md, docs/compute-node.md 「发布」). */
export const NODE_GUIDE_URL = "https://github.com/KarolYan1215/crossline-releases/releases/latest/download/Crossline-Node-Guide.pdf";
/** A pairing code: eight letters and digits a person can read aloud (no 0/O, 1/I/L), shown as XXXX-XXXX; valid ten minutes. */
export const PAIR_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const PAIR_TTL_MS = 10 * 60_000;
export const normalizePairCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Limits on what one send may carry; anything past them is cut, not refused. */
export const DEVICE_LIMITS = { daily: 14, hourly: 28 * 24, gaps: 40, rhythm: 14 * 96, segments: 3000, documents: 20, text: 1_500_000, remove: 500,
  folders: 50, transcripts: 10, silent: 50, bodyBytes: 8_000_000, titleChars: 300, commits: 200, commitFiles: 30, calendars: 10, calendarEvents: 1000 } as const;

/** How far back segments with titles are sent: J3 reads the last week (docs/plans/execution-gates-1124.md J3), and a day more for the edge. */
export const DEVICE_TITLE_DAYS = 8;

/**
 * Git commits as evidence (docs/plans/execution-gates-1124.md J1 「git 提交」, 2026-11-24): the repositories the person authorized on this
 * computer (`git.repos`, a JSON array of absolute paths), what was already seen of each (`git.seen`), and one ledger event per commit.
 * Only the commit's id, author time, subject and changed file names are read — never a diff — and names and subject pass `maskPrivate`.
 */
export const GIT_REPOS_SETTING = "git.repos";
export const GIT_SEEN_SETTING = "git.seen";
export const GIT_COMMIT_SEEN_EVENT = "git.commit_seen";
/** `repo` is the folder's own name (masked), never its path. */
export type DeviceCommit = { repo: string; sha: string; at: string; subject: string; files: string[]; onDefaultBranch: boolean };
export type DeviceCommitsPayload = { commits: DeviceCommit[] };

/** The ledger event for one commit seen, the same whether a device sent it or this computer's own worker read it. */
export function gitCommitEvent(commit: DeviceCommit): { type: typeof GIT_COMMIT_SEEN_EVENT; entityId: string; idempotencyKey: string; payload: DeviceCommit } {
  return { type: GIT_COMMIT_SEEN_EVENT, entityId: commit.sha, idempotencyKey: `${GIT_COMMIT_SEEN_EVENT}:${commit.repo}:${commit.sha}`,
    payload: { repo: commit.repo, sha: commit.sha, at: commit.at, subject: commit.subject, files: commit.files, onDefaultBranch: commit.onDefaultBranch } };
}

export type DeviceConsents = { activity: boolean; detail: boolean; sleep: boolean; rhythm: boolean; agentHistory: boolean };
export type DeviceDaily = { day: string; activeMinutes: number; idleMinutes: number; windowSwitches: number; sampleCount: number };
/**
 * A stretch of screen activity: when, which category, whether idle — and `app` only as an opaque 8-hex token, for counting switches.
 * `title` only under the detail consent, already masked on the device (2026-11-24).
 */
export type DeviceSegment = { start: string; end: string; category: string; idle: boolean; app: string; title?: string };
export type DeviceActivityPayload = {
  consents: DeviceConsents;
  daily: DeviceDaily[];
  hourly: ActivityHour[];
  gaps: Array<{ from: string; to: string }>;
  lastActive?: string;
  rhythm: InputRhythmBucket[];
  /** Since the start of the oldest day sent: the hosted record of that span is replaced by these. */
  segmentsSince?: string;
  segments: DeviceSegment[];
  agentHistory?: AgentHistorySummary | null;
};
export type DeviceFolder = { id: string; label: string; lines: string[]; linesBy?: "model" | "person"; files: number; lastScanAt?: string };
export type DeviceDocument = { sha256: string; fileName: string; folderId: string; status: "done" | "failed" | "unsupported" | "pending"; note?: string;
  text: string; createdAt: string };
export type DeviceSourcesPayload = { folders?: DeviceFolder[]; documents?: DeviceDocument[]; remove?: string[] };
export type DeviceTranscript = { audioSha: string; fileName: string; label: string; folderId: string; text: string; seconds: number; speechSeconds: number;
  workMs: number; wallMs: number };
export type DeviceSilent = { audioSha: string; fileName: string; folderId: string; seconds: number; speechSeconds: number; workMs: number };
export type DeviceRecordingsPayload = { transcripts?: DeviceTranscript[]; silent?: DeviceSilent[] };

const SHA = /^[a-f0-9]{64}$/;
const APP_TOKEN = /^[a-f0-9]{8}$/;
const iso = (value: unknown): string | undefined => typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : undefined;
const num = (value: unknown, max: number): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? value : undefined;
const str = (value: unknown, max: number): string => typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").slice(0, max) : "";
const list = (value: unknown, max: number): unknown[] => Array.isArray(value) ? value.slice(-max) : [];
const obj = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

/**
 * What the hosted side keeps of an activity send: only the known fields, each range-checked; anything else — an app's name, a field
 * nobody defined — is dropped here, so no route can store it by accident. A segment's title (masked on the device) is kept only under
 * the detail consent, cut to `DEVICE_LIMITS.titleChars`.
 */
export function cleanActivityPayload(raw: unknown): DeviceActivityPayload {
  const body = obj(raw), consents = obj(body.consents);
  const flag = (value: unknown) => value === true;
  const categories = new Set<string>(ACTIVITY_CATEGORIES);
  const daily = list(body.daily, DEVICE_LIMITS.daily).flatMap((item) => {
    const row = obj(item), day = typeof row.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(row.day) ? row.day : undefined;
    const active = num(row.activeMinutes, 1440), idle = num(row.idleMinutes, 1440), switches = num(row.windowSwitches, 100_000), samples = num(row.sampleCount, 100_000);
    return day && active !== undefined && idle !== undefined && switches !== undefined && samples !== undefined
      ? [{ day, activeMinutes: active, idleMinutes: idle, windowSwitches: switches, sampleCount: samples }] : [];
  });
  const hourly = list(body.hourly, DEVICE_LIMITS.hourly).flatMap((item) => {
    const row = obj(item), start = iso(row.start), active = num(row.active, 60), idle = num(row.idle, 60);
    return start && active !== undefined && idle !== undefined ? [{ start, active, idle }] : [];
  });
  const gaps = list(body.gaps, DEVICE_LIMITS.gaps).flatMap((item) => {
    const row = obj(item), from = iso(row.from), to = iso(row.to);
    return from && to && Date.parse(to) > Date.parse(from) ? [{ from, to }] : [];
  });
  const rhythm = list(body.rhythm, DEVICE_LIMITS.rhythm).flatMap((item) => {
    const row = obj(item), start = iso(row.start), minutes = num(row.minutes, 15), activeSec = num(row.activeSec, 900), pauses = num(row.pauses, 900), mousePx = num(row.mousePx, 1e9);
    return start && minutes !== undefined && activeSec !== undefined && pauses !== undefined && mousePx !== undefined ? [{ start, minutes, activeSec, pauses, mousePx }] : [];
  });
  const segments = list(body.segments, DEVICE_LIMITS.segments).flatMap((item) => {
    const row = obj(item), start = iso(row.start), end = iso(row.end);
    const category = typeof row.category === "string" && categories.has(row.category) ? row.category : "other";
    const app = typeof row.app === "string" && APP_TOKEN.test(row.app) ? row.app : "";
    const title = consents.detail === true && !row.idle ? str(row.title, DEVICE_LIMITS.titleChars).trim() : "";
    return start && end && Date.parse(end) >= Date.parse(start) ? [{ start, end, category, idle: row.idle === true, app, ...(title ? { title } : {}) }] : [];
  });
  const lastActive = iso(body.lastActive), segmentsSince = iso(body.segmentsSince);
  const history = obj(body.agentHistory);
  const agentHistory = typeof history.updatedAt === "string" && Array.isArray(history.folders) ? history as unknown as AgentHistorySummary : null;
  return { consents: { activity: flag(consents.activity), detail: flag(consents.detail), sleep: flag(consents.sleep), rhythm: flag(consents.rhythm),
    agentHistory: flag(consents.agentHistory) }, daily, hourly, gaps, ...(lastActive ? { lastActive } : {}), rhythm,
    ...(segmentsSince ? { segmentsSince } : {}), segments, agentHistory };
}

export function cleanSourcesPayload(raw: unknown): Required<DeviceSourcesPayload> {
  const body = obj(raw);
  const folders = list(body.folders, DEVICE_LIMITS.folders).flatMap((item): DeviceFolder[] => {
    const row = obj(item), id = str(row.id, 40), label = str(row.label, 120);
    if (!/^[A-Za-z0-9-]{1,40}$/.test(id) || !label) return [];
    const lines = Array.isArray(row.lines) ? row.lines.filter((line): line is string => typeof line === "string" && line.length <= 80).slice(0, 8) : [];
    const lastScanAt = iso(row.lastScanAt);
    const linesBy = row.linesBy === "person" || row.linesBy === "model" ? row.linesBy : undefined;
    return [{ id, label, lines, ...(linesBy ? { linesBy } : {}), files: num(row.files, 1e7) ?? 0,
      ...(lastScanAt ? { lastScanAt } : {}) }];
  });
  const statuses = new Set(["done", "failed", "unsupported", "pending"]);
  const documents = list(body.documents, DEVICE_LIMITS.documents).flatMap((item) => {
    const row = obj(item), sha256 = str(row.sha256, 64), fileName = str(row.fileName, 200).trim();
    if (!SHA.test(sha256) || !fileName) return [];
    const status = typeof row.status === "string" && statuses.has(row.status) ? row.status as DeviceDocument["status"] : "done";
    const note = str(row.note, 400);
    return [{ sha256, fileName, folderId: str(row.folderId, 40), status, ...(note ? { note } : {}), text: str(row.text, DEVICE_LIMITS.text),
      createdAt: iso(row.createdAt) ?? new Date().toISOString() }];
  });
  const remove = list(body.remove, DEVICE_LIMITS.remove).filter((item): item is string => typeof item === "string" && SHA.test(item));
  return { folders, documents, remove };
}

export function cleanRecordingsPayload(raw: unknown): Required<DeviceRecordingsPayload> {
  const body = obj(raw);
  const transcripts = list(body.transcripts, DEVICE_LIMITS.transcripts).flatMap((item) => {
    const row = obj(item), audioSha = str(row.audioSha, 64), fileName = str(row.fileName, 200).trim(), text = str(row.text, DEVICE_LIMITS.text);
    const seconds = num(row.seconds, 86_400), speechSeconds = num(row.speechSeconds, 86_400);
    if (!SHA.test(audioSha) || !fileName || !text.trim() || seconds === undefined || speechSeconds === undefined) return [];
    return [{ audioSha, fileName, label: str(row.label, 120) || "录音", folderId: str(row.folderId, 40), text, seconds, speechSeconds,
      workMs: num(row.workMs, 1e9) ?? 0, wallMs: num(row.wallMs, 1e9) ?? 0 }];
  });
  const silent = list(body.silent, DEVICE_LIMITS.silent).flatMap((item) => {
    const row = obj(item), audioSha = str(row.audioSha, 64), fileName = str(row.fileName, 200).trim();
    if (!SHA.test(audioSha) || !fileName) return [];
    return [{ audioSha, fileName, folderId: str(row.folderId, 40), seconds: num(row.seconds, 86_400) ?? 0, speechSeconds: num(row.speechSeconds, 86_400) ?? 0,
      workMs: num(row.workMs, 1e9) ?? 0 }];
  });
  return { transcripts, silent };
}

/** A commits send as the hosted side keeps it: a git object id, a time, the subject's first line and at most 30 file names per commit. */
export function cleanCommitsPayload(raw: unknown): DeviceCommitsPayload {
  const commits = list(obj(raw).commits, DEVICE_LIMITS.commits).flatMap((item): DeviceCommit[] => {
    const row = obj(item), sha = str(row.sha, 64).toLowerCase(), at = iso(row.at), repo = str(row.repo, 120).trim();
    if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha) || !at || !repo) return [];
    const files = list(row.files, DEVICE_LIMITS.commitFiles).filter((file): file is string => typeof file === "string").map((file) => str(file, 300)).filter(Boolean);
    return [{ repo, sha, at, subject: str(row.subject, 300).split("\n")[0]!.trim(), files, onDefaultBranch: row.onDefaultBranch === true }];
  });
  return { commits };
}

/**
 * The person's Outlook calendars as a linked computer reads them (docs/device-mode.md 「Outlook 日历」, 2026-11-29). The hosted site has
 * no Microsoft app and its sign-in cache is one per server, so the computer reads with its own Microsoft sign-in — read-only, Graph has
 * no write call on this path — the calendars ticked there before it was linked, and sends each calendar's events whole, in this shape.
 * The hosted side keeps the last send under `device.calendar` (a `device.` setting: never mirrored back); its worker reads every calendar
 * in it as one calendar source (`deviceCalendarSources`), and the Settings calendar card shows when it was read. `key` is the computer's
 * source key (`<account>:<calendar>`), so blocks it read before it was linked keep their key.
 */
export const DEVICE_CALENDAR_SETTING = "device.calendar";
export type DeviceCalendarEvent = { id: string; iCalUid?: string; title: string; start: string; end: string; location?: string };
export type DeviceCalendarSource = { key: string; label: string; events: DeviceCalendarEvent[] };
export type DeviceCalendarPayload = { readAt: string; sources: DeviceCalendarSource[] };

/** A Graph `dateTime` (UTC, no zone, up to seven fractional digits) or an ISO instant. */
const GRAPH_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,7})?)?Z?$/;
const PRINTABLE = /^[^\u0000-\u001f]+$/;

/** A calendar send as the hosted side keeps it: known fields only, each cut to its limit; an event without a time is dropped. */
export function cleanCalendarPayload(raw: unknown): DeviceCalendarPayload {
  const body = obj(raw);
  const sources = list(body.sources, DEVICE_LIMITS.calendars).flatMap((item): DeviceCalendarSource[] => {
    const row = obj(item), key = typeof row.key === "string" && row.key.length <= 400 && PRINTABLE.test(row.key) ? row.key : "";
    const label = str(row.label, 80).trim();
    if (!key || !label) return [];
    const events = list(row.events, DEVICE_LIMITS.calendarEvents).flatMap((entry): DeviceCalendarEvent[] => {
      const event = obj(entry), id = typeof event.id === "string" && event.id.length <= 400 && PRINTABLE.test(event.id) ? event.id : "";
      const start = typeof event.start === "string" && GRAPH_TIME.test(event.start) ? event.start : "";
      const end = typeof event.end === "string" && GRAPH_TIME.test(event.end) ? event.end : "";
      if (!id || !start || !end) return [];
      const iCalUid = str(event.iCalUid, 400), location = str(event.location, 300).trim();
      return [{ id, title: str(event.title, DEVICE_LIMITS.titleChars), start, end, ...(iCalUid ? { iCalUid } : {}), ...(location ? { location } : {}) }];
    });
    return [{ key, label, events }];
  });
  return { readAt: iso(body.readAt) ?? new Date().toISOString(), sources };
}

/** The hosted record of the last send, read back (an unreadable value is no calendar). */
export function readDeviceCalendar(raw: string | null | undefined): DeviceCalendarPayload | undefined {
  if (!raw) return undefined;
  try { return cleanCalendarPayload(JSON.parse(raw)); } catch { return undefined; }
}

/**
 * The Microsoft accounts the hosted site reads itself, with this account's own sign-in there (docs/device-mode.md 「Outlook 日历」): the
 * hosted worker writes it as it reads, listing only accounts whose read token it can get. An account setting, so a linked computer
 * receives it through the mirror. Readers: the computer's `outlook_read`, which stops reading those accounts (and stops sending once none
 * is left); the hosted side, which ignores what the computer sent for them (`deviceCalendarSources`, `applyDeviceCalendar`); and the
 * Settings calendar card, which says which side reads. Home: details.
 */
export const GRAPH_READ_ACCOUNTS_SETTING = "calendar.graph.read";
export type GraphReadAccount = { id: string; username: string };
export function readGraphReadAccounts(raw: string | null | undefined): GraphReadAccount[] {
  try {
    return list(JSON.parse(raw || "[]"), 50).flatMap((item) => {
      const row = obj(item);
      return typeof row.id === "string" && row.id ? [{ id: row.id, username: str(row.username, 200) }] : [];
    });
  } catch { return []; }
}
/** Whether a calendar source key (`<account>:<calendar>`) belongs to an account the hosted site reads itself. */
export const readByHostedGraph = (key: string, accounts: readonly GraphReadAccount[]) => accounts.some((account) => key.startsWith(`${account.id}:`));

/**
 * The primary site's address as the device keeps it: its origin only, over https — or plain http on this machine itself, for tests and a
 * local trial. Anything else (another scheme, credentials in the address, a path someone pasted with the token in it) is refused.
 */
export function primaryOrigin(raw: string): string | undefined {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return undefined; }
  if (url.username || url.password) return undefined;
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return undefined;
  return url.origin;
}

/**
 * Files that follow a live replica on demand (docs/device-mode.md 「文件」, docs/plans/realtime-sync-1128.md §2.1): the ledger reaches the
 * computer through the change feed, the files its pages show stay on the site's disk until a page asks for one, and the computer's worker
 * then fetches it with the device token into the same place under its own data directory. Only these folders: the person's figures (the
 * workspace's own folder), their uploaded and folder-read documents (`sources`), what tasks prepared (`materials/<task>`, on the site
 * also the repository's legacy `.crossline-materials/<task>`), and the files attached to a capture (`attachments/<capture>`, on the site
 * the repository's `.crossline-attachments/<capture>`), and what the assistant's runs handed over (`outputs/<run>`, on the site the run's
 * folder under its output directory, `CROSSLINE_AI_OUTPUT_DIR`). Never anything else under the data directory (secrets, sign-ins, Codex
 * home, browser profiles, telemetry).
 */
export const DEVICE_FILE_KINDS = ["portrait", "sources", "materials", "attachments", "outputs"] as const;
export type DeviceFileKind = (typeof DEVICE_FILE_KINDS)[number];
/** The largest file sent this way (a drawn figure is about 1.3 MB; a kept paper rarely passes 20 MB). */
export const DEVICE_FILE_MAX_BYTES = 64 * 1024 * 1024;

/** A file a device may ask for: a known kind and a relative path of plain segments (no `..`, no drive, no backslash); a figure by its name only. */
export function deviceFilePath(kind: unknown, relative: unknown): { kind: DeviceFileKind; path: string; segments: string[] } | undefined {
  if (typeof kind !== "string" || !(DEVICE_FILE_KINDS as readonly string[]).includes(kind) || typeof relative !== "string" || relative.length > 500) return undefined;
  const segments = relative.split("/");
  if (!segments.every((segment) => /^[^\\/:*?"<>|\u0000-\u001f]{1,200}$/.test(segment) && segment !== "." && segment !== "..")) return undefined;
  if (kind === "portrait" && (segments.length !== 1 || !FIGURE_FILE.test(segments[0]!))) return undefined;
  if (kind === "materials" && segments.length < 2) return undefined;
  if (kind === "attachments" && segments.length !== 2) return undefined;
  if (kind === "outputs" && segments.length < 2) return undefined;
  return { kind: kind as DeviceFileKind, path: relative, segments };
}

/** A kind's folder under the data directory, as segments: the figures are in the workspace's own folder, named after its id. */
export function deviceFileFolder(kind: DeviceFileKind, workspaceId: string): string[] {
  return kind === "portrait" ? ["portrait", workspaceId.replace(/[^a-zA-Z0-9_-]/g, "_")] : [kind];
}

/** The folder names a kind's files sit under in a ledger URI: the repository's legacy folder is looked for before the data directory's. */
const URI_MARKERS: Record<Exclude<DeviceFileKind, "portrait" | "outputs">, string[]> = {
  sources: ["/sources/"], materials: ["/.crossline-materials/", "/materials/"], attachments: ["/.crossline-attachments/"]
};

/**
 * The path under `sources/`, `materials/` (or `.crossline-materials/`) or `.crossline-attachments/` that a ledger `file:` URI names,
 * wherever the folder was on the computer that wrote it: a replica's rows carry the site's paths (`file:///srv/…/data/sources/<sha>.pdf`),
 * which mean nothing on this computer.
 */
export function deviceFileRelative(uri: string, kind: Exclude<DeviceFileKind, "portrait" | "outputs">): string | undefined {
  let pathname: string;
  try {
    const url = new URL(uri);
    if (url.protocol !== "file:") return undefined;
    pathname = decodeURIComponent(url.pathname);
  } catch { return undefined; }
  const marker = URI_MARKERS[kind].find((name) => pathname.includes(name));
  if (!marker) return undefined;
  const relative = pathname.slice(pathname.indexOf(marker) + marker.length);
  return deviceFilePath(kind, relative) ? relative : undefined;
}
