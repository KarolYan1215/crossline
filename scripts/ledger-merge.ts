/**
 * The preview of merging the owner's two ledgers into one (docs/plans/realtime-sync-1128.md §5, decision 6 of 2026-11-28): the
 * installed app's new ledger is the base, and from the hosted account's ledger comes what the new interview will not make again.
 *
 *   pnpm exec tsx scripts/ledger-merge.ts --local <installed crossline.db> --hosted <copy of the hosted ledger> --out <preview.json>
 *     [--local-workspace <id>] [--hosted-workspace <id>]
 *
 * Read-only: both ledgers are read through an SQLite online backup into a temporary folder and never opened for writing. It writes
 * only `<preview>.json` (every category, its counts, its rows by name and the default choice the owner may change) and `<preview>.md`
 * (the same for reading). It does not build the merged snapshot and does not touch the hosted site: that is step 3, after the owner has
 * read the preview and chosen, through the `[migrate]` / `[migrate-apply]` commits only.
 *
 * Same primary key on both sides (the workspace and owner ids mapped first) is listed apart: those rows can only be ones both copies
 * inherited from October, and the default keeps the local one.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { DEVICE_LOCAL_TABLES, MACHINE_SETTINGS } from "../packages/db/src/index";

const arg = (name: string) => { const index = process.argv.indexOf(`--${name}`); return index > 0 ? process.argv[index + 1] : undefined; };
const need = (name: string) => arg(name) ?? (() => { throw new Error(`missing --${name}`); })();

type Row = Record<string, unknown>;
type Side = { db: Database.Database; workspaceId: string; ownerId: string };

/** What each category takes, and what the owner decided for it on 2026-11-28 (decision 6: everything comes over). */
const CATEGORIES: Array<{ id: string; label: string; tables: string[]; choice: string; note: string }> = [
  { id: "interview", label: "访谈、画像、事实、主线、长期目标", tables: ["profile_facts", "onboarding_sessions", "onboarding_messages", "question_ledger", "workspace_projects"],
    choice: "local_base_hosted_archived", note: "用本地版的新访谈。托管站的旧事实不并入（键不对应），整体存成一份「旧访谈存档」，访谈可以当材料读。" },
  { id: "milestones", label: "里程碑", tables: ["milestones", "milestone_anchors", "milestone_relations", "milestone_templates"],
    choice: "hosted_as_archived", note: "托管站的里程碑作为已归档带过来，主线页「已归档」里可恢复为草稿；不自动进新计划。" },
  { id: "tasks", label: "任务", tables: ["work_orders", "task_step_plans", "task_steps", "plan_versions", "captures"],
    choice: "bring_all", note: "本地版的任务保留；托管站的带过来。与本地版重叠的列在 overlaps 里，可在这里勾掉，否则交给每日去重。" },
  { id: "history", label: "历史记录：计时、完成、证据、精力记录、关卡判定", tables: ["executions", "evidence_claims", "energy_observations", "capacity_commitments"],
    choice: "bring_all", note: "全部带过来（估时校准和精力模型靠它们）。" },
  { id: "files", label: "文件夹读入的文件与切片", tables: ["source_documents", "doc_chunks", "evidence_sentences", "materials"],
    choice: "bring_all", note: "带过来；src-N 编号排在本地版之后重新分配。" },
  { id: "workflows", label: "工作流、经验、学到的原型", tables: ["workflows", "workflow_versions", "workflow_files", "run_lessons"],
    choice: "bring_all", note: "带过来。" },
  { id: "conversations", label: "对话（小帮手）", tables: ["conversations", "conversation_messages"],
    choice: "keep_both", note: "都保留，按日期各归各；每日对话 id 重新分配。" },
  { id: "opportunities", label: "机会", tables: ["opportunities", "external_bindings"], choice: "bring_all", note: "带过来。" },
  { id: "events", label: "事件（审计）", tables: ["events"], choice: "bring_all_but_job_ran", note: "跟着上面带过来的行一起带；job.ran 是 worker 的运行记录，不带。" },
  { id: "settings", label: "设置", tables: ["settings"], choice: "person_settings_local_wins",
    note: "机器专属设置（MACHINE_SETTINGS）两边各留各的；本人的设置以本地版为准，只有托管站有的带过来。" }
];
/** Never merged: identity, usage counted by the site, leases, invites, counters (renumbered). */
/** Rows every ledger seeds for itself (templates, the first plan version): equal keys there are no conflict and nothing is brought. */
const SEEDED = new Set(["milestone_templates", "plan_versions"]);
const NEVER = ["workspaces", "workspace_members", "principals", "device_leases", "tailscale_bindings", "beta_invites", "model_usage", "workspace_counters", ...DEVICE_LOCAL_TABLES];

const LABELS = ["title", "intent", "file_name", "slot", "key", "text", "day", "name"];

function open(file: string, dir: string, name: string): Promise<Database.Database> {
  const source = new Database(file, { readonly: true, fileMustExist: true });
  const copy = path.join(dir, `${name}.db`);
  return source.backup(copy).then(() => { source.close(); return new Database(copy, { readonly: true }); });
}

function pickWorkspace(db: Database.Database, given: string | undefined): string {
  if (given) return given;
  const rows = db.prepare("SELECT workspace_id id, COUNT(*) n FROM events WHERE workspace_id IN (SELECT id FROM workspaces) GROUP BY workspace_id ORDER BY n DESC").all() as Array<{ id: string; n: number }>;
  if (!rows[0]) throw new Error("no workspace with events");
  return rows[0].id;
}

const columns = (db: Database.Database, table: string) => {
  try { return db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string; pk: number; type: string }>; } catch { return []; }
};
const rowsOf = (side: Side, table: string): Row[] => columns(side.db, table).some((column) => column.name === "workspace_id")
  ? side.db.prepare(`SELECT * FROM "${table}" WHERE workspace_id = ?`).all(side.workspaceId) as Row[] : [];

/** A row's key and content with the hosted side's ids replaced by the local ones, so the two can be compared. */
function keyed(table: string, side: Side, local: Side, cols: Array<{ name: string; pk: number; type: string }>) {
  const pk = cols.filter((column) => column.pk).sort((a, b) => a.pk - b.pk).map((column) => column.name).filter((name) => name !== "workspace_id");
  const map = (text: string) => text.split(side.workspaceId).join(local.workspaceId).split(side.ownerId).join(local.ownerId);
  return (row: Row) => ({ key: map(JSON.stringify(pk.map((name) => row[name]))), body: map(JSON.stringify(row)), label: labelOf(row) });
}
const labelOf = (row: Row) => { for (const name of LABELS) if (typeof row[name] === "string" && row[name]) return String(row[name]).slice(0, 80); return String(row.id ?? "").slice(0, 60); };

function compare(table: string, local: Side, hosted: Side) {
  const cols = columns(local.db, table).length ? columns(local.db, table) : columns(hosted.db, table);
  // A table numbered by SQLite (or by a counter) within the workspace: the hosted rows get new numbers, so equal numbers are no conflict.
  const own = cols.filter((column) => column.pk && column.name !== "workspace_id");
  const renumbered = own.length === 1 && /INT/i.test(own[0]!.type);
  const ours = new Map(rowsOf(local, table).map(keyed(table, local, local, cols)).map((item) => [item.key, item]));
  const theirs = rowsOf(hosted, table).map(keyed(table, hosted, local, cols));
  if (renumbered) return { table, renumbered, local: ours.size, hosted: theirs.length, sameKey: 0, sameKeyDiffering: 0, sameKeyDifferingRows: [] as string[], hostedOnly: theirs };
  const same = theirs.filter((item) => ours.has(item.key));
  const differing = same.filter((item) => ours.get(item.key)!.body !== item.body);
  return { table, renumbered, local: ours.size, hosted: theirs.length, sameKey: same.length, sameKeyDiffering: differing.length,
    sameKeyDifferingRows: differing.slice(0, 20).map((item) => item.label), hostedOnly: theirs.filter((item) => !ours.has(item.key)) };
}

/** Pairs of tasks (or milestones) whose names share a distinctive word: candidates for the owner to strike in the preview. */
function overlaps(localNames: Array<{ id: string; name: string }>, hostedNames: Array<{ id: string; name: string }>) {
  const words = (text: string) => new Set((text.match(/[A-Za-z][A-Za-z0-9₀-₉]{2,}|\d{3}/g) ?? []).map((word) => word.toLowerCase()).filter((word) => !["the", "and"].includes(word)));
  const pairs: Array<{ hosted: string; local: string; shared: string[] }> = [];
  for (const theirs of hostedNames) for (const ours of localNames) {
    const shared = [...words(theirs.name)].filter((word) => words(ours.name).has(word));
    if (shared.length) pairs.push({ hosted: theirs.name, local: ours.name, shared });
  }
  return pairs;
}

async function main() {
  const out = need("out");
  const dir = mkdtempSync(path.join(tmpdir(), "crossline-merge-"));
  try {
    const localDb = await open(need("local"), dir, "local");
    const hostedDb = await open(need("hosted"), dir, "hosted");
    const workspace = (db: Database.Database, given: string | undefined): Side => {
      const workspaceId = pickWorkspace(db, given);
      const owner = db.prepare("SELECT principal_id id FROM workspace_members WHERE workspace_id = ? AND role = 'owner'").get(workspaceId) as { id?: string } | undefined;
      return { db, workspaceId, ownerId: owner?.id ?? "" };
    };
    const local = workspace(localDb, arg("local-workspace"));
    const hosted = workspace(hostedDb, arg("hosted-workspace"));
    const version = (db: Database.Database) => db.pragma("user_version", { simple: true }) as number;

    const categories = CATEGORIES.map((category) => ({ ...category, tables: category.tables.map((table) => {
      const { hostedOnly, ...counts } = compare(table, local, hosted);
      return { ...counts, hostedOnlyCount: hostedOnly.length };
    }) }));

    const names = (side: Side, table: string, column: string, extra: string) =>
      rowsOf(side, table).map((row) => ({ id: String(row.id), name: String(row[column] ?? ""), [extra]: String(row[extra] ?? "") }));
    const localOrders = names(local, "work_orders", "intent", "state");
    const hostedOrders = names(hosted, "work_orders", "intent", "state");
    const localMilestones = names(local, "milestones", "title", "status");
    const hostedMilestones = names(hosted, "milestones", "title", "status");
    const isMachine = (key: string) => MACHINE_SETTINGS.some((prefix) => key === prefix || key.startsWith(prefix));
    const hostedSession = String((rowsOf(hosted, "onboarding_sessions")[0] ?? {}).id ?? "~none~");
    // Never: token hashes (as the mirror). Not by default: what a pass derives again (one day's schedule, metrics, nudges) and the old
    // interview session's own extraction state, which goes with the archived interview rather than into the new one.
    const notBrought = (key: string): string | undefined => /\.token\.sha256$/.test(key) ? "令牌哈希，永不复制"
      : /:\d{4}-\d{2}-\d{2}$/.test(key) ? "按天派生，会重新算" : key.includes(hostedSession) ? "旧访谈的整理状态，随存档"
      : /^(portrait|profile)\./.test(key) ? "旧访谈的画像，随存档，新访谈会重写" : undefined;
    const settings = compare("settings", local, hosted);
    const hostedSettings = rowsOf(hosted, "settings").map((row) => String(row.key));
    const localKeys = new Set(rowsOf(local, "settings").map((row) => String(row.key)));
    const events = (side: Side) => Object.fromEntries((side.db.prepare("SELECT type, COUNT(*) n FROM events WHERE workspace_id = ? GROUP BY type ORDER BY n DESC").all(side.workspaceId) as Array<{ type: string; n: number }>).map((row) => [row.type, row.n]));
    const factKeys = (side: Side) => new Set(rowsOf(side, "profile_facts").map((row) => `${row.identity_id}/${row.project_id}/${row.slot}`));
    const localFacts = factKeys(local), hostedFacts = factKeys(hosted);
    const localMaxRef = Math.max(0, ...rowsOf(local, "source_documents").map((row) => Number(row.ref_no) || 0));
    const hostedFiles = rowsOf(hosted, "source_documents");

    const preview = {
      version: 1, writtenAt: new Date().toISOString(),
      sources: { local: { file: need("local"), workspaceId: local.workspaceId, ownerId: local.ownerId, schema: version(localDb) },
        hosted: { file: need("hosted"), workspaceId: hosted.workspaceId, ownerId: hosted.ownerId, schema: version(hostedDb) } },
      categories,
      details: {
        milestones: { local: localMilestones, hosted: hostedMilestones, overlaps: overlaps(localMilestones, hostedMilestones) },
        tasks: { local: localOrders, hosted: hostedOrders, overlaps: overlaps(localOrders, hostedOrders), strike: [] as string[] },
        facts: { local: localFacts.size, hosted: hostedFacts.size, sameKey: [...hostedFacts].filter((key) => localFacts.has(key)).length },
        files: { hosted: hostedFiles.length, renumberedFrom: localMaxRef + 1, sample: hostedFiles.slice(0, 15).map((row) => String(row.file_name)) },
        events: { local: events(local), hosted: events(hosted) },
        settings: { machineKeptApart: hostedSettings.filter(isMachine).length,
          hostedOnlyPerson: hostedSettings.filter((key) => !isMachine(key) && !localKeys.has(key) && !notBrought(key)),
          notBrought: hostedSettings.filter((key) => !isMachine(key) && !localKeys.has(key) && notBrought(key)).map((key) => ({ key, why: notBrought(key)! })),
          bothDiffering: settings.sameKeyDifferingRows }
      },
      never: NEVER,
      next: "本人看过、改好 choices 与 details.tasks.strike 之后：生成合并快照（本机的行先过第三节的过滤），经 [migrate] 预览、[migrate-apply] 写入托管站。"
    };
    writeFileSync(out, `${JSON.stringify(preview, null, 2)}\n`);
    writeFileSync(out.replace(/\.json$/i, "") + ".md", markdown(preview));
    console.log(JSON.stringify({ ok: true, out, local: local.workspaceId, hosted: hosted.workspaceId }));
    localDb.close(); hostedDb.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function markdown(preview: { sources: Record<string, { file: string; workspaceId: string; schema: number }>; categories: Array<{ label: string; note: string; choice: string;
  tables: Array<{ table: string; renumbered: boolean; local: number; hosted: number; sameKey: number; sameKeyDiffering: number; hostedOnlyCount: number }> }>;
  details: Record<string, unknown> }): string {
  const lines = [`# 两本账合并预览`, "", `- 本地版：${preview.sources.local!.file}（工作区 ${preview.sources.local!.workspaceId.slice(0, 8)}…，迁移 ${preview.sources.local!.schema}）`,
    `- 托管站：${preview.sources.hosted!.file}（工作区 ${preview.sources.hosted!.workspaceId.slice(0, 8)}…，迁移 ${preview.sources.hosted!.schema}）`, "",
    "只读预览：两本账都经在线备份复制后只读打开，什么都没写。真正合并前要用托管站当时的新备份（`[backup]`）再出一次。", ""];
  for (const category of preview.categories) {
    lines.push(`## ${category.label}`, "", category.note, "", `默认：\`${category.choice}\``, "", "| 表 | 本地版 | 托管站 | 只在托管站 | 同主键 | 同主键不同内容 |", "| --- | --- | --- | --- | --- | --- |");
    for (const table of category.tables) lines.push(`| ${table.table}${table.renumbered ? "（托管站的行重新编号）" : SEEDED.has(table.table) ? "（预置行，两边各自生成，不带）" : ""} | ${table.local} | ${table.hosted} | ${table.hostedOnlyCount} | ${table.sameKey} | ${table.sameKeyDiffering} |`);
    lines.push("");
  }
  const details = preview.details as { milestones: { hosted: Array<{ name: string; status: string }> }; tasks: { local: Array<{ name: string; state: string }>; hosted: Array<{ name: string; state: string }>; overlaps: Array<{ hosted: string; local: string; shared: string[] }> };
    facts: { local: number; hosted: number; sameKey: number }; files: { hosted: number; renumberedFrom: number; sample: string[] }; settings: { machineKeptApart: number; hostedOnlyPerson: string[]; notBrought: Array<{ key: string; why: string }>; bothDiffering: string[] } };
  lines.push("## 明细", "", "### 托管站的里程碑（作为已归档带过来）", "", ...details.milestones.hosted.map((item) => `- ${item.name}（${item.status}）`), "",
    "### 任务", "", "本地版：", ...details.tasks.local.map((item) => `- ${item.name}（${item.state}）`), "", "托管站：", ...details.tasks.hosted.map((item) => `- ${item.name}（${item.state}）`), "",
    "可能重叠（在 preview.json 的 `details.tasks.strike` 里写托管站任务的 id 就不带）：", ...details.tasks.overlaps.map((pair) => `- 托管站「${pair.hosted}」↔ 本地版「${pair.local}」（${pair.shared.join("、")}）`), "",
    `### 事实`, "", `本地版 ${details.facts.local} 条，托管站 ${details.facts.hosted} 条，键相同 ${details.facts.sameKey} 条。托管站的整体存档，不并入。`, "",
    `### 文件`, "", `托管站 ${details.files.hosted} 份，编号从 src-${details.files.renumberedFrom} 起重新分配。前 15 份：`, ...details.files.sample.map((name) => `- ${name}`), "",
    `### 设置`, "", `机器专属设置各留各的（托管站 ${details.settings.machineKeptApart} 项不动）。只在托管站的本人设置会带过来：`, ...details.settings.hostedOnlyPerson.map((key) => `- \`${key}\``), "",
    "默认不带：", ...details.settings.notBrought.map((item) => `- \`${item.key}\`（${item.why}）`), "",
    "两边都有、内容不同（以本地版为准）：", ...details.settings.bothDiffering.map((key) => `- \`${key}\``), "");
  return `${lines.join("\n")}\n`;
}

await main();
