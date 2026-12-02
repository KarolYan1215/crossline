/**
 * Builds the merged ledger of the owner's two diverged ledgers (docs/plans/realtime-sync-1128.md §5, step 3) as a pack that
 * deploy/server/ledger-sync.sh `preview` / `apply` imports into the hosted account (`[migrate]` / `[migrate-apply]`). The choices are the
 * owner's of 2026-11-28, made on the preview of scripts/ledger-merge.ts:
 *
 *   - base: the local edition's ledger (the new interview, its lines, milestones, tasks and plan);
 *   - milestones and tasks: the local edition's only (none of the hosted ones);
 *   - facts: merged and deduplicated (a key or a value the local side already has stays the local one); hosted facts of a project the
 *     new interview also has go to that project, the old projects with no counterpart come along archived so their facts keep a home;
 *   - files: merged and deduplicated by content (sha256); hosted ones are renumbered after the local `src-N`, chunks and evidence sentences
 *     renumbered with them, and every `src-N` and sentence id a brought row cites is rewritten;
 *   - history (energy observations, gate judgements), workflows, lessons, conversations: merged and deduplicated by key; a hosted day
 *     conversation on a day the local side also has is folded into the local one;
 *   - events: only those of what is brought (gate judgements, files, skills), never one whose id or idempotency key is already there;
 *   - settings: the local person's settings win; the hosted-only person settings come along except token hashes, per-day derived keys,
 *     the old interview's extraction state and the old portrait; the server's own machine and device settings stay the server's.
 *
 * The old interview's conversation (its session and messages) is not brought: a second, completed interview would be read by the
 * portrait and the opportunity agent as the current one. It stays in the hosted pack and in the copy the server makes before applying.
 * The rows of this computer that never leave it (§3) are taken out first: `mirrorLocalSetting` settings and `DEVICE_LOCAL_TABLES`.
 *
 *   pnpm exec tsx scripts/ledger-merge-build.ts --local-data <dir> --hosted-db <crossline.db> --hosted-workspace <id>
 *     --to-email <address> --out <crossline-transfer.tgz> [--local-workspace <id>] [--extra-db <db> --extra-workspace <id> [--extra-data <dir>]]
 *
 * Both ledgers are read through an SQLite online backup; only the staging copy is written. Nothing is uploaded.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEVICE_LOCAL_TABLES, MACHINE_SETTINGS, mirrorLocalSetting } from "../packages/db/src/index";

type Row = Record<string, unknown>;
type Db = { prepare: (sql: string) => { all: (...a: unknown[]) => Row[]; get: (...a: unknown[]) => Row | undefined; run: (...a: unknown[]) => { changes: number } };
  exec: (sql: string) => void; transaction: <T>(work: () => T) => () => T; backup: (to: string) => Promise<unknown>; close: () => void };
const Database = (await import("../packages/db/node_modules/better-sqlite3/lib/index.js")).default as unknown as new (file: string, options?: object) => Db;

const arg = (name: string) => { const index = process.argv.indexOf(`--${name}`); return index > 0 ? process.argv[index + 1] : undefined; };
const need = (name: string) => arg(name) ?? (() => { throw new Error(`missing --${name}`); })();
const localData = path.resolve(need("local-data")), hostedDb = path.resolve(need("hosted-db")), hostedWs = need("hosted-workspace");
const toEmail = need("to-email"), out = path.resolve(need("out"));

/** Hosted projects the new interview also has, by what they are about (the owner's lines of 2026-11-28). */
const SAME_PROJECT: Record<string, string> = {
  "mos2-edge-training": "mos2-training", "westlake-fgfet-paper": "mos2-training", "ece555-course": "ece-555", "crossline-personal-efficiency-tool": "crossline"
};
/** The hosted event types that belong to what is brought. */
const EVENT_TYPES = (type: string) => type === "gate.judged" || type === "source.changed" || type.startsWith("sources.") || type === "skill.changed";
/** Hosted person settings not brought (the preview's 「默认不带」). */
const notBrought = (key: string, oldSession: string) => /\.token\.sha256$/.test(key) || /:\d{4}-\d{2}-\d{2}$/.test(key)
  || key.includes(oldSession) || /^(portrait|profile)\./.test(key);
const machine = (key: string) => MACHINE_SETTINGS.some((prefix) => key === prefix || key.startsWith(prefix));

const staging = path.join(tmpdir(), `crossline-merge-${process.pid}`);
rmSync(staging, { recursive: true, force: true });
mkdirSync(path.join(staging, "files"), { recursive: true });
// The server's ledger first; then, optionally, a second one whose rows the server never had (`--extra-db`: the retired resident copy,
// docs/plans/realtime-sync-1128.md §7 P5), deduplicated against everything already merged. Its settings are not brought (the server's
// are the person's), and its files that live in its own data folder (`--extra-data`) are packed with this computer's.
const sources = [{ db: hostedDb, ws: hostedWs, server: true, data: undefined as string | undefined },
  ...(arg("extra-db") ? [{ db: path.resolve(arg("extra-db")!), ws: need("extra-workspace"), server: false, data: arg("extra-data") && path.resolve(arg("extra-data")!) }] : [])];
const merged = path.join(staging, "crossline.db");
for (const [index, [from, to]] of [[path.join(localData, "crossline.db"), merged], ...sources.map((source, i) => [source.db, path.join(staging, `source-${i}.db`)])].entries()) {
  const live = new Database(from!, { readonly: true, fileMustExist: true });
  await live.backup(to!);
  live.close();
  if (index) sources[index - 1]!.db = to!;
}
const m = new Database(merged);
let h = new Database(sources[0]!.db, { readonly: true });
const localWs = arg("local-workspace") ?? (() => {
  const rows = m.prepare("SELECT id FROM workspaces").all();
  if (rows.length !== 1) throw new Error(`${rows.length} local workspaces: pass --local-workspace`);
  return String(rows[0]!.id);
})();
const ownerOf = (db: Db, ws: string) => String(db.prepare("SELECT owner_id FROM work_orders WHERE workspace_id = ? UNION SELECT owner_id FROM source_documents WHERE workspace_id = ? LIMIT 1").get(ws, ws)?.owner_id
  ?? db.prepare("SELECT principal_id AS owner_id FROM workspace_members WHERE workspace_id = ? AND role = 'owner'").get(ws)?.owner_id);
const localOwner = ownerOf(m, localWs);
let sourceWs = hostedWs, hostedOwner = ownerOf(h, hostedWs);
const hostedRows = (table: string, where = "") => h.prepare(`SELECT * FROM "${table}" WHERE workspace_id = ? ${where}`).all(sourceWs);
const localRows = (table: string) => m.prepare(`SELECT * FROM "${table}" WHERE workspace_id = ?`).all(localWs);
const rewrite = (value: unknown) => typeof value === "string" ? value.split(sourceWs).join(localWs).split(hostedOwner).join(localOwner) : value;
const insert = (table: string, row: Row) => {
  const columns = Object.keys(row);
  m.prepare(`INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
    .run(...columns.map((column) => rewrite(row[column])));
};
const counts: Record<string, { brought: number; skipped: number }> = {};
let label = "server";
const tally = (table: string, brought: boolean) => { const c = (counts[`${label}.${table}`] ??= { brought: 0, skipped: 0 }); brought ? c.brought++ : c.skipped++; };
const maxOf = (sql: string) => Number(m.prepare(sql).get(localWs)?.n ?? 0);

m.transaction(() => {
  // What never leaves this computer (§3).
  const removedSettings = localRows("settings").map((row) => String(row.key)).filter((key) => mirrorLocalSetting(key) && !machine(key));
  for (const key of removedSettings) m.prepare("DELETE FROM settings WHERE workspace_id = ? AND key = ?").run(localWs, key);
  counts.settings_removed_local = { brought: 0, skipped: removedSettings.length };
  // A ledger older than migration 30 has no folder tables yet (its folder indexes are machine settings, kept as such above).
  for (const table of DEVICE_LOCAL_TABLES.filter((name) => m.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)))
    counts[`${table}_removed_local`] = { brought: 0, skipped: m.prepare(`DELETE FROM ${table} WHERE workspace_id = ?`).run(localWs).changes };
})();
const serverDb = h;
for (const source of sources) {
  if (!source.server) h = new Database(source.db, { readonly: true });
  sourceWs = source.ws; label = source.server ? "server" : "extra";
  hostedOwner = ownerOf(h, source.ws);
  m.transaction(() => mergeSource(source.server, source.data))();
  if (!source.server) h.close();
}
h = serverDb;
// The high-water marks of the renumbered tables (`workspace_counters`), past the last number given out.
for (const [name, sql] of [["source_documents.ref_no", "SELECT max(ref_no) AS n FROM source_documents WHERE workspace_id = ?"],
  ["evidence_sentences.id", "SELECT max(id) AS n FROM evidence_sentences WHERE workspace_id = ?"]] as const) {
  m.prepare(`INSERT INTO workspace_counters (workspace_id, name, value) VALUES (?, ?, ?)
    ON CONFLICT(workspace_id, name) DO UPDATE SET value = max(value, excluded.value)`).run(localWs, name, maxOf(sql));
}

function mergeSource(server: boolean, filesFrom: string | undefined) {
  // A file in the source's own data folder is packed with this computer's and named under this computer's data folder, which the
  // server's import rewrites to its own; any other address (a folder read in place, a 「仅本地」 placeholder) stays as it is.
  const ownFiles = filesFrom && `file:///${path.resolve(filesFrom, "sources").replace(/\\/g, "/")}/`;
  const placed = (row: Row): Row => {
    const uri = String(row.uri ?? "");
    if (!ownFiles || !uri.startsWith(ownFiles)) return row;
    const name = decodeURIComponent(uri.slice(ownFiles.length));
    const from = path.join(filesFrom!, "sources", name);
    if (!existsSync(from)) return row;
    mkdirSync(path.join(staging, "files", "sources"), { recursive: true });
    cpSync(from, path.join(staging, "files", "sources", name));
    return { ...row, uri: `file:///${path.resolve(localData, "sources").replace(/\\/g, "/")}/${uri.slice(ownFiles.length)}` };
  };

  // Files, by content. `src-N` of a hosted file → the local number of the same content, or a new one after the local ones.
  const localDocs = new Map(localRows("source_documents").map((row) => [String(row.sha256), row]));
  let nextRef = maxOf("SELECT max(ref_no) AS n FROM source_documents WHERE workspace_id = ?") + 1;
  const refMap = new Map<number, number>(), docMap = new Map<string, string>(), broughtDocs = new Set<string>();
  for (const row of hostedRows("source_documents", "ORDER BY ref_no, created_at")) {
    const same = localDocs.get(String(row.sha256));
    if (same) { refMap.set(Number(row.ref_no), Number(same.ref_no)); docMap.set(String(row.id), String(same.id)); tally("source_documents", false); continue; }
    refMap.set(Number(row.ref_no), nextRef);
    insert("source_documents", { ...placed(row), ref_no: nextRef++ });
    broughtDocs.add(String(row.id));
    tally("source_documents", true);
  }
  const refs = (value: unknown) => typeof value === "string" ? value.replace(/\bsrc-(\d+)\b/g, (whole, n: string) => refMap.has(+n) ? `src-${refMap.get(+n)}` : whole) : value;
  for (const row of hostedRows("doc_chunks")) {
    const brought = broughtDocs.has(String(row.document_id));
    if (brought) { const { id: _id, ...rest } = row; insert("doc_chunks", rest); }
    tally("doc_chunks", brought);
  }
  // Evidence sentences: renumbered; a sentence of a file the local side already has maps to the local sentence at the same place.
  const localSentence = new Map(m.prepare("SELECT id, source_hash, ord FROM evidence_sentences WHERE workspace_id = ? AND source_kind = 'document'").all(localWs)
    .map((row) => [`${row.source_hash}#${row.ord}`, Number(row.id)]));
  let nextSentence = maxOf("SELECT max(id) AS n FROM evidence_sentences WHERE workspace_id = ?") + 1;
  const sentenceMap = new Map<number, number>();
  for (const row of hostedRows("evidence_sentences", "ORDER BY id")) {
    const kind = String(row.source_kind), source = String(row.source_id);
    // A reply's sentences belong to the old interview, which is not brought: the facts keep their own quote (`source_quote`).
    if (kind === "reply") { tally("evidence_sentences", false); continue; }
    if (kind === "document" && !broughtDocs.has(source)) {
      const same = docMap.has(source) ? localSentence.get(`${row.source_hash}#${row.ord}`) : undefined;
      if (same !== undefined) sentenceMap.set(Number(row.id), same);
      tally("evidence_sentences", false);
      continue;
    }
    sentenceMap.set(Number(row.id), nextSentence);
    insert("evidence_sentences", { ...row, id: nextSentence++ });
    tally("evidence_sentences", true);
  }
  const sentences = (value: unknown) => {
    if (typeof value !== "string" || !value.startsWith("[")) return value;
    const ids = (JSON.parse(value) as number[]).map((id) => sentenceMap.get(id)).filter((id): id is number => id !== undefined);
    return JSON.stringify(ids);
  };

  // Projects: the same ones map onto the local project, the others come along archived.
  const localProjects = new Set(localRows("workspace_projects").map((row) => String(row.id)));
  for (const row of hostedRows("workspace_projects")) {
    const bring = !SAME_PROJECT[String(row.id)] && !localProjects.has(String(row.id));
    if (bring) insert("workspace_projects", { ...row, status: "archived" });
    tally("workspace_projects", bring);
  }
  // Facts: a key or a value the local side has stays the local one.
  const factKey = (row: Row) => `${row.identity_id}|${row.project_id}|${row.slot}`;
  const norm = (value: unknown) => String(value ?? "").replace(/\s+/g, "").toLowerCase();
  const localFacts = localRows("profile_facts");
  const keys = new Set(localFacts.map(factKey)), values = new Set(localFacts.map((row) => `${row.identity_id}|${norm(row.value)}`));
  for (const row of hostedRows("profile_facts")) {
    const project = SAME_PROJECT[String(row.project_id)] ?? row.project_id;
    const next = { ...row, project_id: project, source_ref: refs(row.source_ref), source_sentences: sentences(row.source_sentences) };
    const bring = !keys.has(factKey(next)) && !values.has(`${row.identity_id}|${norm(row.value)}`);
    if (bring) { insert("profile_facts", next); keys.add(factKey(next)); values.add(`${row.identity_id}|${norm(row.value)}`); }
    tally("profile_facts", bring);
  }
  // Answered questions the new interview has not asked; open ones are the old interview's and are not asked again.
  const questionKeys = new Set(localRows("question_ledger").map((row) => String(row.key)));
  let nextQuestion = maxOf("SELECT max(id) AS n FROM question_ledger WHERE workspace_id = ?") + 1;
  for (const row of hostedRows("question_ledger", "ORDER BY id")) {
    const bring = row.status === "answered" && !questionKeys.has(String(row.key));
    if (bring) { insert("question_ledger", { ...row, id: nextQuestion++, project_id: SAME_PROJECT[String(row.project_id)] ?? row.project_id, answer_sentences: sentences(row.answer_sentences) }); questionKeys.add(String(row.key)); }
    tally("question_ledger", bring);
  }

  // History, workflows, lessons: by key.
  const byKey = (table: string, key: (row: Row) => string, map: (row: Row) => Row = (row) => row) => {
    const have = new Set(localRows(table).map(key));
    for (const row of hostedRows(table)) {
      const bring = !have.has(key(row));
      if (bring) { insert(table, map(row)); have.add(key(row)); }
      tally(table, bring);
    }
  };
  byKey("energy_observations", (row) => String(row.id));
  byKey("workflows", (row) => `${row.kind}|${row.id}`);
  byKey("workflow_versions", (row) => `${row.kind}|${row.workflow_id}|${row.version}`);
  byKey("workflow_files", (row) => String(row.workflow_id));
  byKey("run_lessons", (row) => String(row.id), (row) => ({ ...row, source_ref: refs(row.source_ref) }));

  // Conversations: one per day; a hosted day the local side also has is folded into the local one.
  const localDays = new Map(localRows("conversations").filter((row) => row.kind === "day").map((row) => [String(row.day), String(row.id)]));
  const convMap = new Map<string, string>();
  for (const row of hostedRows("conversations")) {
    const fold = row.kind === "day" ? localDays.get(String(row.day)) : undefined;
    if (fold) convMap.set(String(row.id), fold); else insert("conversations", row);
    tally("conversations", !fold);
  }
  const messageIds = new Set(localRows("conversation_messages").map((row) => String(row.id)));
  for (const row of hostedRows("conversation_messages")) {
    const bring = !messageIds.has(String(row.id));
    if (bring) insert("conversation_messages", { ...row, conversation_id: convMap.get(String(row.conversation_id)) ?? row.conversation_id });
    tally("conversation_messages", bring);
  }

  // Events of what is brought.
  const eventIds = new Set(localRows("events").map((row) => String(row.event_id))), idem = new Set(localRows("events").map((row) => String(row.idempotency_key)));
  for (const row of hostedRows("events")) {
    const bring = EVENT_TYPES(String(row.type)) && !eventIds.has(String(row.event_id)) && !idem.has(String(row.idempotency_key));
    if (bring) insert("events", { ...row, payload_json: refs(row.payload_json) });
    tally("events", bring);
  }

  // Settings: the local person's win; the server's own device, node and token settings stay the server's.
  if (!server) return;
  const localKeys = new Set(localRows("settings").map((row) => String(row.key)));
  const oldSession = String(hostedRows("onboarding_sessions")[0]?.id ?? "~none~");
  for (const row of hostedRows("settings")) {
    const key = String(row.key);
    const serverOwn = mirrorLocalSetting(key) && !machine(key);
    const bring = !machine(key) && !localKeys.has(key) && (serverOwn || !notBrought(key, oldSession));
    if (bring) insert("settings", row);
    tally("settings", bring);
  }
}

// Every table the hosted workspace holds rows in that this merge does not bring, for the report.
const handled = new Set(["source_documents", "doc_chunks", "evidence_sentences", "workspace_projects", "profile_facts", "question_ledger", "energy_observations",
  "workflows", "workflow_versions", "workflow_files", "run_lessons", "conversations", "conversation_messages", "events", "settings"]);
const notHandled = (h.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Row[]).map((row) => String(row.name))
  .filter((name) => !handled.has(name) && (h.prepare(`PRAGMA table_info("${name}")`).all() as Row[]).some((column) => column.name === "workspace_id"))
  .map((name) => [name, Number(h.prepare(`SELECT count(*) AS n FROM "${name}" WHERE workspace_id = ?`).get(hostedWs)?.n)] as const).filter(([, n]) => n);
const integrity = String(m.prepare("PRAGMA integrity_check").get()?.integrity_check);
const foreignKeys = m.prepare("PRAGMA foreign_key_check").all().length;
m.close(); h.close();
for (const source of sources) rmSync(source.db, { force: true });

const portrait = path.join("portrait", localWs.replace(/[^a-zA-Z0-9_-]/g, "_"));
const folders: string[] = [];
for (const folder of ["materials", "sources", portrait]) {
  const from = path.join(localData, folder);
  if (!existsSync(from)) continue;
  cpSync(from, path.join(staging, "files", folder), { recursive: true });
  folders.push(folder);
}
const summary = { workspaceId: localWs, fromData: localData, toEmail, folders, packedAt: new Date().toISOString(), merge: { sources: sources.map((source) => ({ workspace: source.ws, server: source.server })), counts, notBrought: Object.fromEntries(notHandled), integrity, foreignKeys } };
writeFileSync(path.join(staging, "manifest.json"), JSON.stringify(summary, null, 1));
const systemTar = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
execFileSync(existsSync(systemTar) ? systemTar : "tar", ["-czf", out, "-C", staging, "."], { stdio: "inherit" });
rmSync(staging, { recursive: true, force: true });
console.log(JSON.stringify({ out, megabytes: +(statSync(out).size / 1048576).toFixed(1), ...summary.merge }, null, 1));
