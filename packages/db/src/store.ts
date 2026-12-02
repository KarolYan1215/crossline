import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync } from "node:fs";
import { type EventChange, type EventPayload, type EventType, type JobName, type PersonSubject, type CaptureProvenance, readProvenance, mergeLineTags, tFor, chunkText, ftsMatchExpression, searchTerms, SEGMENTER_VERSION, segmentText, type LedgerQuestion, byproductArtifactId, advanceWorkOrder, validateAnalysisProposal, validateAnalysisContext, validateMilestoneGateResult, requiredContractRequirements, validateSuccessCriteria, currentMineVersion, mineSkillSettingKey, readMineSkill, acceptanceStandardLines, type MilestoneGateResult, type SuccessCriterion, type WorkOrderEvent, type WorkOrderState, type MilestoneTemplateKind, type EvidenceQuestionTemplate, type MilestoneTemplateSource, type ChecklistAnswer, type DomainRecordInput, type StoredDomainRecord, type WealthAccount, type WealthSnapshot, type WealthHolding, type MarketPrice, type EligibilityTerm, type EligibilityVerdict, type Feasibility, type Opportunity, type OpportunityDecision, automationDefinition, type Automation, type StoredWorkflowVersion, type WorkflowKind, type WorkflowThread, type WorkflowTurn, type WorkflowTurnItem, type FolderIndexEntry } from "@crossline/core";
import { handOffArtifacts } from "./artifacts";
import { readLocale } from "./locale";
import type { RelationExtras, StoredMilestone, StoredMilestoneAnchor, StoredMilestoneRelation, StoredMilestoneTemplate } from "./milestone-types";
import type { CapacityCommitment, EvidenceClaimInput, RecordEvidenceRow, StepPlanInput, StoredCapture, StoredCaptureAttachment, StoredDurationObservation, StoredEvidenceClaim, StoredExecution, StoredMaterial, StoredPlanVersion, StoredStepPlan, StoredTaskStep, StoredWaitingItem, StoredWorkOrder } from "./work-order-types";
import type { ModelUsageSummary, RecentActivityEntry, StoredActivitySegment, StoredEnergyObservation, StoredModelUsage } from "./signal-types";
import { CHANGE_FEED_SKIPPED_TABLES, DERIVED_TABLES, LEDGER_SCHEMA, RETIRED_COLUMNS, RETIRED_TABLES } from "./schema";
import { runMigrations } from "./migrations";
import { type DocChunk, type DocChunkHit, type StoredBackgroundFact, type StoredDiligenceReport, type StoredLesson, type StoredOnboardingMessage, type StoredOnboardingSession, type StoredOpportunity, type StoredPreference, type StoredProfileFact, type StoredProject, type StoredSentence, type StoredSourceDocument, type UsedRef, LAPSING_PREFERENCE_SOURCES, LESSON_LAPSE_DAYS, PREFERENCE_LAPSE_DAYS, STATED_PREFERENCE_SOURCES } from "./profile-types";
import type { ConversationRole, StoredAssistantAttachment, StoredAssistantThread, StoredConversation, StoredConversationMessage } from "./conversation-types";
import { questionRow, sentenceIds, sentenceRow } from "./sentence-rows";
import { PERSON_ACTIVITY_SQL } from "./person-activity";
import { condenseEventTypes } from "./event-condense";
import type { StoredAuditEvent, StoredDeviceLease, StoredInvite, StoredPrincipal, StoredTailscaleBinding, StoredWorkspace, StoredWorkspaceMember } from "./account-types";

/** A type and the payload it must carry (packages/core/src/event-types.ts): `<entity>.changed` needs its `change`, `job.ran` its job and state. */
export type LedgerEventBody = { [T in EventType]: { type: T; payload: EventPayload<T> } }[EventType];
export type LedgerEventInput = { ownerId: string; workspaceId: string; idempotencyKey: string; entityId: string } & LedgerEventBody;

export type LedgerEvent = { ownerId: string; workspaceId: string; idempotencyKey: string; entityId: string; type: EventType; payload: unknown;
  eventId: string; createdAt: string };

/** Which events `listEvents` returns: by type, and within a family by what changed (`change`), by job (`job`, `state`) or by decision. */
export type EventFilter = { type?: EventType | readonly EventType[]; change?: EventChange | readonly EventChange[]; job?: JobName | readonly JobName[];
  state?: string | readonly string[]; subject?: PersonSubject; decision?: string; entityId?: string };

export type CrosslineSnapshot = {
  schemaVersion: 2;
  exportedAt: string;
  workspaceId: string;
  events: LedgerEvent[];
  milestones: StoredMilestone[];
  capacityCommitments: CapacityCommitment[];
  workOrders: StoredWorkOrder[];
  milestoneRelations: StoredMilestoneRelation[];
  planVersions: StoredPlanVersion[];
  energyObservations: StoredEnergyObservation[];
  tables: Record<string, Array<Record<string, string | number | null>>>;
};

/**
 * The settings keys the workflow tables now hold (migration 27): read and written through `getSetting`/`setSetting` as before, so the
 * code that knew them goes on working. Other `skills.grown.*` and `automations.*` keys (runs, queue, merge bookkeeping) stay settings.
 */
type WorkflowSettingRoute = { kind: "list"; workflowKind: WorkflowKind } | { kind: "files"; id: string } | { kind: "versions"; id: string };
export function workflowSettingRoute(key: string): WorkflowSettingRoute | undefined {
  if (key === "automations") return { kind: "list", workflowKind: "automation" };
  if (key === "skills.grown") return { kind: "list", workflowKind: "grown" };
  if (key.startsWith("skills.grown.files.") && key.length > 19) return { kind: "files", id: key.slice(19) };
  if (key.startsWith("skills.grown.versions.") && key.length > 22) return { kind: "versions", id: key.slice(22) };
  return undefined;
}

/** A replayed time can never precede what it follows: a resume before its pause, an end before its start. */
/** The WHERE clause of an `EventFilter`; a family's discriminator is matched on the payload (`json_extract`). */
function eventWhere(workspaceId: string, filter: EventFilter): { where: string; values: string[] } {
  const where = ["workspace_id = ?"];
  const values: string[] = [workspaceId];
  const among = (column: string, value: string | readonly string[] | undefined) => {
    if (value === undefined) return;
    const list = typeof value === "string" ? [value] : value;
    where.push(`${column} IN (${list.map(() => "?").join(", ")})`);
    values.push(...list);
  };
  among("type", filter.type);
  among("json_extract(payload_json, '$.change')", filter.change);
  among("json_extract(payload_json, '$.job')", filter.job);
  among("json_extract(payload_json, '$.state')", filter.state);
  among("json_extract(payload_json, '$.subject')", filter.subject);
  among("json_extract(payload_json, '$.decision')", filter.decision);
  if (filter.entityId !== undefined) { where.push("entity_id = ?"); values.push(filter.entityId); }
  return { where: where.join(" AND "), values };
}

function notBefore(at: string, floor: string | undefined): string {
  return floor && Date.parse(at) < Date.parse(floor) ? floor : at;
}

/**
 * The tables a snapshot dumps raw, in order. `events` and `milestones` are also in the snapshot's typed copy on purpose: the typed copy
 * parses payloads for humans, the raw copy is what rebuilds the table without the importer needing to know a single column name.
 * `exportCoversEveryTable` keeps this list honest.
 */
export const EXPORT_TABLES = [
  "events", "milestones",
  "captures", "capture_attachments",
  "milestone_relations",
  "work_orders", "executions", "evidence_claims", "plan_versions",
  "materials",
  "energy_observations", "external_bindings",
  "capacity_commitments", "duration_observations",
  "assistant_threads", "assistant_attachments", "milestone_templates",
  "workspace_projects", "source_documents", "onboarding_sessions", "onboarding_messages", "profile_facts",
  "diligence_reports", "milestone_anchors", "model_usage", "activity_segments", "waiting_items",
  "task_step_plans", "task_steps", "preference_entries", "learned_archetypes", "conversations", "conversation_messages", "beta_invites", "evidence_sentences", "question_ledger", "workspace_counters", "domain_records",
  "run_lessons", "record_evidence", "opportunities", "wealth_accounts", "wealth_snapshots", "wealth_holdings",
  "workflows", "workflow_files", "workflow_versions", "workflow_threads", "workflow_turns",
  "folder_index", "folder_trees",
  // Consent state is part of the ledger: a restore that silently re-enables collection is not a restore.
  "settings",
  "principals", "workspaces", "workspace_members", "tailscale_bindings", "device_leases", "audit_events"
] as const;
export type ExportTable = (typeof EXPORT_TABLES)[number];

type FolderIndexRow = { relative: string; size: number; mtime_ms: number; document_id: string; extra_json: string };
/** A `folder_index` row as the entry the folder code reads: the extra flags (`created`, `audio`, …) live in `extra_json`. */
function folderEntryOf(row: FolderIndexRow): FolderIndexEntry {
  let extra: Partial<FolderIndexEntry> = {};
  try { extra = JSON.parse(row.extra_json) as Partial<FolderIndexEntry>; } catch { /* an unreadable rest is no flags */ }
  return { ...extra, size: row.size, mtimeMs: row.mtime_ms, documentId: row.document_id };
}


export class CrosslineStore {
  readonly #db: Database.Database;
  /**
   * Compiled statements, kept per SQL text (2026-10-26). Every read compiled its SQL again, and one page could make several hundred
   * reads (one pending count: ~740 settings, ~140 event lists), so compiling was a visible share of a page's time. `pluck` is reset on
   * the way out, because a statement is shared and one caller's `.pluck()` must not change what the next caller gets.
   */
  readonly #statements = new Map<string, Database.Statement>();
  /** The ledger file (`:memory:` in tests); the data directory is the folder it sits in. */
  readonly file: string;

  #prepare(sql: string): Database.Statement {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.#db.prepare(sql);
      // Bounded: SQL is built from table names and placeholder counts, never values, but nothing should be able to grow this without end.
      if (this.#statements.size >= 1000) this.#statements.clear();
      this.#statements.set(sql, statement);
    }
    return statement.reader ? statement.pluck(false) : statement;
  }

  /**
   * Rows of a read, kept until the ledger changes (`changeToken`, 2026-10-26). Pages read the same lists dozens of times over (one count
   * of waiting decisions: 140 event lists, 55 milestone anchor lists, 21 work order lists). The rows are flat values and every caller maps
   * them into new objects, so sharing them is safe; the array is never handed out, only read.
   */
  #rowCache: { token: string; rows: Map<string, readonly unknown[]> } = { token: "", rows: new Map() };
  #cachedAll<T>(sql: string, params: ReadonlyArray<string | number>): readonly T[] {
    // Inside a transaction a read may see writes that are then rolled back, which no token records: read it as it is, keep nothing.
    if (this.#db.inTransaction) return this.#prepare(sql).all(...params) as T[];
    const token = this.changeToken();
    if (this.#rowCache.token !== token) this.#rowCache = { token, rows: new Map() };
    const key = `${sql}\u0000${params.join("\u0000")}`;
    let rows = this.#rowCache.rows.get(key);
    if (!rows) {
      rows = this.#prepare(sql).all(...params);
      if (this.#rowCache.rows.size >= 256) this.#rowCache.rows.clear();
      this.#rowCache.rows.set(key, rows);
    }
    return rows as readonly T[];
  }

  constructor(path: string) {
    this.file = path;
    this.#db = new Database(path);
    this.#db.pragma("journal_mode = WAL");
    this.#db.pragma("foreign_keys = ON");
    // Deliberately no `busy_timeout` and no `journal_size_limit` here. Both looked necessary and
    // measured out as non-problems: better-sqlite3 already defaults the busy timeout to 5000ms, and
    // the 4 MB WAL beside this 352 KB database is not a missing checkpoint — it is the automatic
    // checkpoint threshold doing its job, with the file reused rather than truncated. Four megabytes
    // costs nothing, and a `journal_size_limit` equal to the threshold would not have shrunk it.
    const previousVersion = Number(this.#db.pragma("user_version", { simple: true }));
    const hasLegacyTasks = this.#hasTable("tasks");
    if (hasLegacyTasks && path !== ":memory:" && existsSync(path)) {
      this.#db.pragma("wal_checkpoint(TRUNCATE)");
      copyFileSync(path, previousVersion === 1 ? `${path}.v1.bak` : `${path}.pre-r2.bak`);
    }
    this.#db.exec(LEDGER_SCHEMA);
    if (hasLegacyTasks) this.#migrateLegacyTasks();
    this.#runMigrations(path);
    this.#markPromotedCaptures();
    // The hosted beta serves its ledger to linked devices row by row (docs/plans/realtime-sync-1128.md §2.1); everywhere else the feed's
    // old rows are only pruned. `CROSSLINE_PUBLIC_BETA` is what already marks the hosted beta (`assistantAvailable`).
    if (process.env.CROSSLINE_PUBLIC_BETA === "1") this.installChangeFeed();
    this.pruneChanges();
  }

  /** Each row the query returns (shaped like the retired `plan_changes`) becomes a `plan.changed` `change_archived` event; the migration and the restore share it. */
  #archivePlanChangeRows(query: string, params: unknown[] = []): void {
    this.#prepare(`
      INSERT OR IGNORE INTO events (event_id, owner_id, workspace_id, idempotency_key, type, entity_id, payload_json, created_at)
      SELECT lower(hex(randomblob(16))), owner_id, workspace_id, 'plan-change-archived:' || id, 'plan.changed', plan_version_id,
        json_object('change', 'change_archived', 'id', id, 'planVersionId', plan_version_id, 'kind', kind, 'triggerEventId', trigger_event_id,
          'explanation', explanation, 'before', json(before_json), 'after', json(after_json), 'status', status),
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM (${query})`).run(...params);
  }

  /** Keeps each workspace's newest plan row as the one current plan; older rows become `plan.changed` `version_archived` events. */
  #collapsePlanVersions(workspaceId?: string): void {
    const scope = workspaceId ? "WHERE workspace_id = ?" : "";
    const params = workspaceId ? [workspaceId] : [];
    const older = `SELECT * FROM plan_versions p ${scope ? `${scope} AND` : "WHERE"} id <> (SELECT id FROM plan_versions q
      WHERE q.workspace_id = p.workspace_id ORDER BY version DESC, created_at DESC LIMIT 1)`;
    this.#prepare(`
      INSERT OR IGNORE INTO events (event_id, owner_id, workspace_id, idempotency_key, type, entity_id, payload_json, created_at)
      SELECT lower(hex(randomblob(16))), owner_id, workspace_id, 'plan-version-archived:' || id, 'plan.changed', id,
        json_object('change', 'version_archived', 'id', id, 'version', version, 'status', status, 'payload', json(payload_json), 'createdAt', created_at),
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM (${older})`).run(...params);
    this.#prepare(`DELETE FROM plan_versions WHERE id IN (SELECT id FROM (${older}))`).run(...params);
    this.#prepare(`UPDATE plan_versions SET status = 'current' ${scope}`).run(...params);
  }

  #runMigrations(path: string): void {
    runMigrations({
      db: this.#db,
      prepare: (sql) => this.#prepare(sql),
      hasTable: (name) => this.#hasTable(name),
      columnIsNotNull: (table, column) => this.#columnIsNotNull(table, column),
      archivePlanChangeRows: (query, params) => this.#archivePlanChangeRows(query, params),
      collapsePlanVersions: (workspaceId) => this.#collapsePlanVersions(workspaceId),
      numberDocuments: (workspaceId) => this.#numberDocuments(workspaceId),
      indexDocuments: (workspaceId) => this.#indexDocuments(workspaceId),
      adoptLegacyWorkflowSettings: () => this.adoptLegacyWorkflowSettings(),
      adoptLegacyFolderSettings: () => this.adoptLegacyFolderSettings(),
    }, path);
  }

  #hasTable(name: string): boolean {
    return Boolean(this.#prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  }

  #columnIsNotNull(table: string, column: string): boolean {
    const info = this.#prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; notnull: number }>;
    return info.some((item) => item.name === column && item.notnull === 1);
  }

  #migrateLegacyTasks(): void {
    const legacyTasks = this.#prepare(
      "SELECT * FROM tasks WHERE identity_id <> 'health'"
    ).all() as Array<Record<string, string | number | null>>;
    const insert = this.#prepare(`
      INSERT OR IGNORE INTO work_orders (
        id, owner_id, workspace_id, identity_id, project_id, milestone_id,
        intent, state, risk_tier, estimate_json, payload_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.#db.transaction(() => {
      this.#prepare(`
        INSERT OR IGNORE INTO capacity_commitments (
          id, owner_id, workspace_id, title, minimum_minutes, source_task_id, updated_at
        )
        SELECT id, owner_id, workspace_id, title, expected_minutes, id, updated_at
        FROM tasks WHERE identity_id = 'health'
      `).run();
      for (const row of legacyTasks) {
        const p50 = Number(row.expected_minutes);
        insert.run(
          String(row.id), String(row.owner_id), String(row.workspace_id), String(row.identity_id),
          `${String(row.identity_id)}-legacy`, String(row.milestone_id ?? "legacy-unassigned"),
          String(row.title), row.status === "completed" ? "accepted" : "captured",
          row.milestone_id ? "milestone" : "routine",
          // The legacy row held one number. Spreading it into a p25/p85 band and calling that an
          // identity prior invented both the interval and its provenance.
          JSON.stringify({
            p25Minutes: p50, p50Minutes: p50, p85Minutes: p50,
            source: "legacy_task", observationCount: 0, confidence: "low"
          }),
          JSON.stringify({ legacyTaskId: String(row.id), migratedFromSchema: 1 }), String(row.updated_at)
        );
      }
      this.#db.exec("DROP INDEX IF EXISTS tasks_workspace_status; DROP TABLE tasks");
    })();
  }

  // Databases written before the promoted marker left the capture row frozen at the WorkOrder's state,
  // so the same id existed twice and could resurface as analysable. Every promoted id has a WorkOrder.
  #markPromotedCaptures(): void {
    this.#prepare(`
      UPDATE captures SET state = 'promoted'
      WHERE state <> 'promoted' AND EXISTS (
        SELECT 1 FROM work_orders w WHERE w.id = captures.id AND w.workspace_id = captures.workspace_id
      )
    `).run();
  }

  /**
   * The database's migration level (`PRAGMA user_version`), advanced by the migration runner.
   *
   * Not the same number as `CrosslineSnapshot.schemaVersion`, which versions the export format and
   * moves only when the snapshot shape changes. They were both 2 for a while, which was a coincidence.
   */
  schemaVersion(): number {
    return Number(this.#db.pragma("user_version", { simple: true }));
  }

  /**
   * `via`: the outside agent that wrote it through the MCP server (docs/mcp-server.md), kept on the ledger event as its source.
   * `provenance`: a model wrote it after reading someone else's words (the assistant's tools, the mail triage; docs/plans/harness-1125.md
   * §10). The analysis copies it onto the work order, where `autoApprovalEligible` reads it.
   */
  capture(input: Omit<StoredCapture, "state" | "audit" | "attempt">, idempotencyKey: string, via?: string, provenance?: CaptureProvenance): string {
    return this.#db.transaction(() => {
      const event = this.appendEvent({ ...input, idempotencyKey, type: "capture.created", entityId: input.id,
        payload: { title: input.title, context: input.context, mode: "manual", ...(via ? { via: "mcp", agent: via } : {}), ...(provenance ? { provenance } : {}) } });
      if (event.inserted) this.#prepare(
        "INSERT INTO captures (id, owner_id, workspace_id, title, context, state, audit_json, attempt) VALUES (?, ?, ?, ?, ?, 'captured', '{}', 0)"
      ).run(input.id, input.ownerId, input.workspaceId, input.title, input.context);
      return input.id;
    })();
  }

  /**
   * Throws away a raw capture the person does not want, keeping the text and their reason.
   *
   * A capture had no exit at all: the only thing the board offered was 分析, so a duplicate, a mistake
   * or a note that turned out not to be a task sat there forever. Analysing it to get rid of it costs
   * a real Codex turn and leaves a work order to discard afterwards. A capture already promoted is out
   * of scope — the WorkOrder is the live thing then, and it has its own 丢弃.
   */
  /** What `capture` recorded about where a capture came from, when a model wrote it after reading someone else's words. */
  captureProvenance(workspaceId: string, id: string): CaptureProvenance | undefined {
    return readProvenance((this.listEvents(workspaceId, { type: "capture.created", entityId: id })[0]?.payload as { provenance?: unknown } | undefined)?.provenance);
  }

  discardCapture(workspaceId: string, id: string, reason: string): { changed: boolean } {
    return this.#db.transaction(() => {
      const capture = this.listCaptures(workspaceId).find((item) => item.id === id);
      if (!capture) throw new Error("CAPTURE_NOT_FOUND");
      if (capture.state === "discarded") return { changed: false };
      if (capture.state === "promoted") throw new Error("CAPTURE_ALREADY_PROMOTED");
      if (capture.state === "analyzing") throw new Error("CAPTURE_IS_ANALYZING");
      // The reason is optional: a duplicate or a slip needs no explanation, and asking for one made discarding cost more than keeping.
      // Keyed per attempt, because a restored capture can be discarded again and a fixed key would silently no-op the second time.
      const attempt = this.listEvents(workspaceId, { type: "capture.changed", change: "discarded", entityId: id }).length;
      this.appendEvent({
        ownerId: capture.ownerId, workspaceId, idempotencyKey: attempt ? `capture-discarded:${id}:${attempt}` : `capture-discarded:${id}`,
        type: "capture.changed", entityId: id, payload: { reason: reason.trim().slice(0, 200), from: capture.state, change: "discarded" }
      });
      this.#prepare("UPDATE captures SET state = 'discarded' WHERE workspace_id = ? AND id = ?").run(workspaceId, id);
      return { changed: true };
    })();
  }

  /** Takes a discarded capture back to the state it was discarded from (an undo, or 恢复 in the archive drawer). */
  restoreCapture(workspaceId: string, id: string): { changed: boolean } {
    return this.#db.transaction(() => {
      const capture = this.listCaptures(workspaceId).find((item) => item.id === id);
      if (!capture) throw new Error("CAPTURE_NOT_FOUND");
      if (capture.state !== "discarded") return { changed: false };
      const discards = this.listEvents(workspaceId, { type: "capture.changed", change: "discarded", entityId: id });
      const from = (discards.at(-1)?.payload as { from?: string } | undefined)?.from;
      const to = from === "captured" ? "captured" : "blocked";
      this.appendEvent({ ownerId: capture.ownerId, workspaceId, idempotencyKey: `capture-restored:${id}:${discards.length}`,
        type: "person.decided", entityId: id, payload: { to, subject: "capture", decision: "restored" } });
      this.#prepare("UPDATE captures SET state = ? WHERE workspace_id = ? AND id = ?").run(to, workspaceId, id);
      return { changed: true };
    })();
  }

  /**
   * The person's answer to a refused analysis: what they add is appended to the capture's own context, so the next
   * attempt reads it the way it read the original. Only a blocked capture takes it — any other state is past asking.
   */
  addCaptureContext(workspaceId: string, id: string, note: string): { changed: boolean } {
    return this.#db.transaction(() => {
      const capture = this.listCaptures(workspaceId).find((item) => item.id === id);
      if (!capture) throw new Error("CAPTURE_NOT_FOUND");
      if (capture.state !== "blocked") return { changed: false };
      const text = note.trim().slice(0, 2000);
      if (!text) throw new Error("CAPTURE_NOTE_REQUIRED");
      const context = capture.context ? `${capture.context}\n${tFor(readLocale(this, workspaceId))("补充（{{day}}）：{{text}}", { day: new Date().toISOString().slice(0, 10), text })}` : text;
      this.appendEvent({ ownerId: capture.ownerId, workspaceId, idempotencyKey: `capture-context:${id}:${capture.attempt}`,
        type: "person.decided", entityId: id, payload: { note: text, subject: "capture", decision: "context_added" } });
      this.#prepare("UPDATE captures SET context = ? WHERE workspace_id = ? AND id = ?").run(context, workspaceId, id);
      return { changed: true };
    })();
  }

  listCaptures(workspaceId: string): StoredCapture[] {
    const rows = this.#prepare("SELECT * FROM captures WHERE workspace_id = ? ORDER BY rowid").all(workspaceId) as Array<Record<string, string>>;
    return rows.map((row) => ({ id: row.id!, ownerId: row.owner_id!, workspaceId: row.workspace_id!,
      title: row.title!, context: row.context!, state: row.state as StoredCapture["state"],
      attempt: Number(row.attempt ?? 0), audit: JSON.parse(row.audit_json!) }));
  }

  transitionWorkOrder(workspaceId: string, id: string, event: WorkOrderEvent, idempotencyKey: string,
    update: { proposal?: unknown; context?: unknown; audit?: StoredCapture["audit"]; attempt?: number;
      evidence?: EvidenceClaimInput[]; durationObserved?: boolean;
      /** When the act happened, if not now — an offline command replayed later carries the time it was
       * done on the device; stamping it with the replay time made offline work look shorter or longer. */
      occurredAt?: string;
      /** The duration the person chose at completion (one tap, or the screen record's suggestion they confirmed). */
      reportedMinutes?: number; reportedSource?: "one_tap" | "activity";
      /** Answers to the order's own `evidenceChecklist`, submitted alongside `evidence` on
       * `human.completed` — see 工作块 E. Stored on the closing execution row, not on any evidence claim. */
      checklistAnswers?: ChecklistAnswer[];
      // The identity pack's static prior, frozen by the caller at call time — not looked up here, so
      // `packages/db` never needs to know what an "identity pack" is. Present only on `evidence.accepted`;
      // absent (e.g. a pre-`family` WorkOrder, or a caller that can't resolve one) simply skips recording
      // a duration observation for this acceptance.
      durationCalibrationBaseline?: { p25Minutes: number; p50Minutes: number; p85Minutes: number };
      expectedWorkOrder?: StoredWorkOrder } = {}): { changed: boolean; state: WorkOrderState } {
    return this.#db.transaction(() => {
      const current = this.listWorkOrders(workspaceId).find((item) => item.id === id)
        ?? this.listCaptures(workspaceId).find((item) => item.id === id);
      if (!current) throw new Error("WORK_ORDER_NOT_FOUND");
      const state = current.state as WorkOrderState;
      const isCapture = !("intent" in current);
      if (update.expectedWorkOrder && (isCapture
        || JSON.stringify(current) !== JSON.stringify(update.expectedWorkOrder)))
        throw new Error("PROPOSAL_VERSION_CHANGED");
      if (isCapture && !["analysis.proposed", "analysis.accepted", "blocked"].includes(event.type)) throw new Error("INVALID_WORK_ORDER_TRANSITION");
      if (this.#prepare("SELECT 1 FROM events WHERE workspace_id = ? AND idempotency_key = ?").get(workspaceId, idempotencyKey)) {
        return { changed: false, state };
      }
      // A blocked capture is still raw user text, so a new attempt may re-analyse it. A blocked
      // WorkOrder has already been analysed and stays on the formal table's transitions.
      const retrying = isCapture && state === "blocked" && event.type === "analysis.proposed";
      const next = advanceWorkOrder({ ...current, state: retrying ? "captured" : state }, event);
      if (!next.ok) throw new Error(next.blocker.code);
      // A blocked order is accepted only as the person's own completion, never by the gate or a review.
      if (state === "blocked" && event.type === "evidence.accepted" && !event.onCompletion) throw new Error("INVALID_WORK_ORDER_TRANSITION");
      if (event.type === "analysis.accepted") {
        const context = validateAnalysisContext(update.context);
        const proposal = validateAnalysisProposal(update.proposal, context);
        // Empty `milestoneId` means the proposal chose not to bind to any offered milestone — there is
        // no approved-milestone freshness to re-check for that.
        if (proposal.milestoneId) {
          const approved = context.approvedMilestones.find((m) => m.id === proposal.milestoneId)!;
          if (!this.listMilestones(workspaceId).some((m) => m.ownerId === current.ownerId && m.id === approved.id && m.version === approved.version && m.projectId === approved.projectId && m.identityId === approved.identityId && m.status === "approved")) throw new Error("ANALYSIS_MILESTONE_CHANGED");
        }
        if (!update.audit?.threadId || !update.audit?.turnId) throw new Error("ANALYSIS_AUDIT_REQUIRED");
        this.saveWorkOrder({ id, ownerId: current.ownerId, workspaceId, ...proposal, state: next.to,
          payload: { ...proposal, audit: update.audit, contextVersion: context.version } });
      }
      // Copied once, verbatim, from the bound milestone's own `evidenceQuestionBank` — not filtered or
      // matched against the order's `intent`/`evidenceContract`. A milestone's bank today comes from
      // exactly one template (or one Skill call), so it is already small and already specific to that
      // milestone; a relevance filter would add real complexity for no signal it can actually act on
      // with today's data shape. Revisit if a bank ever grows from multiple merged sources.
      if (!isCapture && event.type === "plan.approved") this.#materializeByproducts(workspaceId, current as StoredWorkOrder);
      if (!isCapture && event.type === "plan.approved") {
        const milestoneId = (current as StoredWorkOrder).milestoneId;
        const milestone = milestoneId ? this.getMilestone(workspaceId, milestoneId) : undefined;
        if (milestone?.evidenceQuestionBank?.length) {
          this.#mergeWorkOrderPayload(workspaceId, id, { evidenceChecklist: milestone.evidenceQuestionBank });
        }
      }
      // The acceptance standard is fixed when the work is approved: judging afterwards uses this and adds nothing (the owner's decision of
      // 2026-10-15). A standard the person edited before approving is already there and is kept; a re-approval keeps the first one.
      if (!isCapture && event.type === "plan.approved") {
        const payload = ((current as StoredWorkOrder).payload ?? {}) as { evidenceContract?: Array<{ description?: string; required?: boolean }>; acceptanceStandard?: unknown };
        if (!payload.acceptanceStandard)
          this.#mergeWorkOrderPayload(workspaceId, id, { acceptanceStandard: { fixedAt: update.occurredAt ?? new Date().toISOString(),
            lines: acceptanceStandardLines(payload.evidenceContract) } });
      }
      // The facts and preferences the analysis said it rested on (`usedRefKeys`, resolved by the runner) count as used once the proposal
      // takes effect, and only once: a revoked and re-approved proposal is the same answer.
      if (!isCapture && event.type === "plan.approved") {
        const payload = ((current as StoredWorkOrder).payload ?? {}) as { usedRefKeys?: UsedRef[]; usedRefsCounted?: boolean };
        if (payload.usedRefKeys?.length && !payload.usedRefsCounted) {
          this.markUsed(workspaceId, payload.usedRefKeys, update.occurredAt ?? new Date().toISOString());
          this.#mergeWorkOrderPayload(workspaceId, id, { usedRefsCounted: true });
        }
      }
      const table = isCapture ? "captures" : "work_orders";
      // A promoted capture keeps its raw text and audit but stops being a capture: without this marker
      // the same id would sit in both tables at the same state and could resurface as analysable.
      this.#prepare(`UPDATE ${table} SET state = ? WHERE workspace_id = ? AND id = ?`)
        .run(isCapture && event.type === "analysis.accepted" ? "promoted" : next.to, workspaceId, id);
      if (!isCapture) this.#recordExecutionEffects(workspaceId, id, current.ownerId, event, update);
      // A delivered task that produces an artifact hands its files to every task that uses it (docs/flywheel-and-views.md §5.5).
      if (!isCapture && (event.type === "human.completed" || event.type === "agent.delivered")) handOffArtifacts(this, workspaceId, id);
      // An accepted task is finished, so are its steps: pressing 完成 left them at 0/3 with step 1 still 「当前」 and minutes still to go
      // (walkthrough W-16). Steps the person skipped stay skipped.
      if (!isCapture && next.to === "accepted") this.#prepare("UPDATE task_steps SET status = 'done', progress_quarter = 4, updated_at = ? WHERE workspace_id = ? AND work_order_id = ? AND status = 'planned'")
        .run(update.occurredAt ?? new Date().toISOString(), workspaceId, id);
      if (isCapture && update.attempt !== undefined) {
        this.#prepare("UPDATE captures SET attempt = ? WHERE workspace_id = ? AND id = ?").run(update.attempt, workspaceId, id);
      }
      // Only captures carry an audit row; a promoted WorkOrder keeps its audit inside its own payload.
      if (update.audit && isCapture) this.updateAnalysisAudit(workspaceId, id, update.audit);
      this.appendEvent({ ownerId: current.ownerId, workspaceId, idempotencyKey,
        type: "work_order.transitioned", entityId: id, payload: { from: state, to: next.to, event, ...(update.audit ? { audit: update.audit } : {}) } });
      return { changed: true, state: next.to };
    }).immediate();
  }

  // Runs inside transitionWorkOrder's transaction, so an execution or evidence row can never outlive a
  // rolled-back state change. WorkOrders only — a capture has neither executions nor evidence.
  #recordExecutionEffects(workspaceId: string, id: string, ownerId: string, event: WorkOrderEvent,
    update: { evidence?: EvidenceClaimInput[]; durationObserved?: boolean; checklistAnswers?: ChecklistAnswer[]; occurredAt?: string;
      reportedMinutes?: number; reportedSource?: "one_tap" | "activity";
      durationCalibrationBaseline?: { p25Minutes: number; p50Minutes: number; p85Minutes: number } }): void {
    const open = this.#openExecution(workspaceId, id);
    const now = notBefore(update.occurredAt ?? new Date().toISOString(), open?.interruptions.at(-1)?.resumedAt
      ?? open?.interruptions.at(-1)?.pausedAt ?? open?.startedAt);
    if (event.type === "human.started") {
      this.#prepare(`
        INSERT INTO executions (id, owner_id, workspace_id, work_order_id, started_at, ended_at, pause_minutes, outcome, payload_json)
        VALUES (?, ?, ?, ?, ?, NULL, 0, NULL, ?)
      `).run(randomUUID(), ownerId, workspaceId, id, now,
        JSON.stringify({ durationObserved: update.durationObserved === true, interruptions: [] }));
      return;
    }
    // Ending while paused would otherwise leave the last interruption open and uncounted, so the
    // recorded wall clock would silently read as work. Both endings close it the same way. Tracked in
    // this local rather than re-read from `open`, which is a snapshot taken before this closes anything —
    // the final payload write below has to see the closed interruption, not the stale open one.
    let interruptions = open?.interruptions ?? [];
    if (event.type === "human.completed" || event.type === "blocked" || event.type === "archived") {
      const last = interruptions.at(-1);
      if (open && last && !last.resumedAt) {
        interruptions = [...interruptions.slice(0, -1), { ...last, resumedAt: now }];
        this.#writeInterruptions(open.id, interruptions, open.durationObserved);
      }
    }
    if (event.type === "human.completed" || event.type === "agent.delivered") {
      const evidence = update.evidence ?? [];
      for (const claim of evidence) {
        this.#prepare(`
          INSERT INTO evidence_claims (id, owner_id, workspace_id, work_order_id, kind, uri, review_status, payload_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 'submitted', ?, ?)
        `).run(randomUUID(), ownerId, workspaceId, id, claim.kind, claim.uri, JSON.stringify({ description: claim.description }), now);
      }
      // No evidence is recorded as an explicit outcome rather than as an invented claim.
      if (open) {
        const checklistAnswers = update.checklistAnswers ?? [];
        const reported = update.reportedMinutes && update.reportedMinutes > 0 && update.reportedMinutes <= 24 * 60 ? update.reportedMinutes : undefined;
        this.#prepare("UPDATE executions SET ended_at = ?, outcome = ?, payload_json = ? WHERE id = ?")
          .run(now, evidence.length ? "completed" : "completed_without_evidence",
            JSON.stringify({ durationObserved: open.durationObserved, interruptions,
              ...(checklistAnswers.length ? { checklistAnswers } : {}),
              ...(reported ? { reportedMinutes: Math.round(reported), reportedSource: update.reportedSource ?? "one_tap" } : {}) }), open.id);
      }
      // Recorded at completion, not only at acceptance: how long it took is a fact once the work is done, and work waiting for (or
      // refused by) the gate used to teach the calibration nothing — the real ledger had two timed sessions and zero observations.
      if (event.type === "human.completed")
        this.#recordDurationObservationIfCalibratable(workspaceId, id, ownerId, this.listWorkOrders(workspaceId).find((item) => item.id === id),
          update.durationCalibrationBaseline);
      return;
    }
    if (event.type === "evidence.accepted") {
      const order = this.listWorkOrders(workspaceId).find((item) => item.id === id);
      const submitted = this.listEvidenceClaims(workspaceId).filter((claim) => claim.workOrderId === id && claim.reviewStatus === "submitted");
      // A milestone-bound item cannot be accepted on an empty evidence set — unless the person pressed 完成 and that is the acceptance
      // (the owner's decision of 2026-10-15, `completionRule` in core): 「ECE 555 作业 2」 marked done is done, with or without a file.
      // The rule still holds for every other acceptance (the gate, a manual review, the assistant's delivery).
      if (order?.milestoneId && !submitted.length && !(event.type === "evidence.accepted" && event.onCompletion)) throw new Error("EVIDENCE_REQUIRED");
      this.#prepare("UPDATE evidence_claims SET review_status = 'accepted' WHERE workspace_id = ? AND work_order_id = ? AND review_status = 'submitted'")
        .run(workspaceId, id);
      this.#recordDurationObservationIfCalibratable(workspaceId, id, ownerId, order, update.durationCalibrationBaseline);
      return;
    }
    if (event.type === "acceptance.revoked") {
      this.#prepare("UPDATE evidence_claims SET review_status = 'submitted' WHERE workspace_id = ? AND work_order_id = ? AND review_status = 'accepted'")
        .run(workspaceId, id);
      return;
    }
    if (event.type === "blocked") {
      if (open) this.#prepare("UPDATE executions SET ended_at = ?, outcome = 'blocked' WHERE id = ?").run(now, open.id);
      this.#prepare("UPDATE evidence_claims SET review_status = 'rejected' WHERE workspace_id = ? AND work_order_id = ? AND review_status = 'submitted'")
        .run(workspaceId, id);
      // A reason that lives only in the ledger is a reason nobody reads; keep it on the row the UI renders.
      this.#mergeWorkOrderPayload(workspaceId, id, { blocker: { reason: event.reason, at: now } });
    }
    // A session running when its order is discarded ends with it; left open, every reader that counts an open session to now
    // (plan vs actual, the work rhythm) went on adding the wall clock — a demo order discarded mid-timer read as 350 hours of work.
    if (event.type === "archived" && open) this.#prepare("UPDATE executions SET ended_at = ?, outcome = 'archived' WHERE id = ?").run(now, open.id);
    if (event.type === "plan.approved") this.#mergeWorkOrderPayload(workspaceId, id, { blocker: undefined });
  }

  #mergeWorkOrderPayload(workspaceId: string, id: string, patch: Record<string, unknown>): void {
    const row = this.#prepare("SELECT payload_json FROM work_orders WHERE workspace_id = ? AND id = ?")
      .get(workspaceId, id) as { payload_json: string } | undefined;
    if (!row) return;
    this.#prepare("UPDATE work_orders SET payload_json = ? WHERE workspace_id = ? AND id = ?")
      .run(JSON.stringify({ ...JSON.parse(row.payload_json), ...patch }), workspaceId, id);
  }

  /**
   * Tags a WorkOrder's `(identityId, family)` bucket after the fact — the one field seeded and
   * pre-`family` WorkOrders never got, which leaves calibration permanently blind to them (see
   * `#recordDurationObservationIfCalibratable`: no `family`, no observation, ever). This only helps a
   * still-open order's *own future* completion; an order already `accepted` had its one write chance at
   * acceptance time and does not get a missed observation back retroactively.
   *
   * Unlike `#mergeWorkOrderPayload`, this is audited: it goes through `appendEvent`'s own idempotency
   * check first, so a repeated call is a safe no-op rather than a second silent overwrite.
   */
  backfillWorkOrderFamily(workspaceId: string, ownerId: string, workOrderId: string, family: string,
    idempotencyKey: string): { changed: boolean } {
    return this.#db.transaction(() => {
      const order = this.listWorkOrders(workspaceId).find((item) => item.id === workOrderId);
      if (!order) throw new Error("WORK_ORDER_NOT_FOUND");
      const previousFamily = (order.payload as { family?: string } | undefined)?.family ?? null;
      const { inserted } = this.appendEvent({ ownerId, workspaceId, idempotencyKey,
        type: "job.ran", entityId: workOrderId, payload: { previousFamily, family, job: "work_order.family_backfill", state: "done" } });
      if (!inserted) return { changed: false };
      this.#mergeWorkOrderPayload(workspaceId, workOrderId, { family });
      return { changed: true };
    }).immediate();
  }

  /**
   * Publishes a manually-created WorkOrder for a capture, atomically: the WorkOrder must not appear
   * without the capture leaving `captures`, and vice versa, the same "publish as a unit" guarantee
   * `saveBackplanDrafts` gives the backplanner. Skips Codex entirely — `payload.manualPromotion` marks
   * the result so nothing downstream mistakes it for an analysed proposal.
   */
  promoteCaptureManually(workspaceId: string, captureId: string, workOrder: StoredWorkOrder,
    idempotencyKey: string): { ok: true } | { ok: false; code: string } {
    return this.#db.transaction((): { ok: true } | { ok: false; code: string } => {
      if (this.#prepare("SELECT 1 FROM events WHERE workspace_id = ? AND idempotency_key = ?")
        .get(workspaceId, idempotencyKey)) return { ok: true };
      const capture = this.listCaptures(workspaceId).find((item) => item.id === captureId);
      if (!capture) return { ok: false, code: "CAPTURE_NOT_FOUND" };
      if (capture.state === "discarded") return { ok: false, code: "CAPTURE_DISCARDED" };
      if (capture.state === "promoted") return { ok: false, code: "CAPTURE_ALREADY_PROMOTED" };
      if (capture.state === "analyzing") return { ok: false, code: "CAPTURE_IS_ANALYZING" };
      if (this.listWorkOrders(workspaceId).some((item) => item.id === workOrder.id))
        return { ok: false, code: "WORK_ORDER_ID_COLLISION" };
      this.saveWorkOrder(workOrder);
      this.#prepare("UPDATE captures SET state = 'promoted' WHERE workspace_id = ? AND id = ?").run(workspaceId, captureId);
      this.appendEvent({ ownerId: workOrder.ownerId, workspaceId, idempotencyKey,
        type: "person.decided", entityId: captureId, payload: { workOrderId: workOrder.id, subject: "capture", decision: "promoted_manually" } });
      return { ok: true };
    }).immediate();
  }

  /**
   * When a work order with byproducts is approved, each byproduct becomes its own small landing order on the
   * other line: it depends on the main order (it is scheduled after it, never in its way), carries its own
   * evidence for its own milestone (the gate judges each separately, so nothing is counted twice), and takes
   * effect by itself — inside the machine, reversible, recorded as `work_order.auto_approved` with the one-day
   * undo every default-effective order has. Created once per (main order, line); re-approving changes nothing.
   */
  #materializeByproducts(workspaceId: string, primary: StoredWorkOrder): void {
    const byproducts = ((primary.payload as { byproducts?: Array<{ lineId: string; milestoneId: string; artifact: string;
      landing: { minutes: number; description: string }; why: string }> } | undefined)?.byproducts) ?? [];
    if (!byproducts.length) return;
    const existing = new Set(this.listWorkOrders(workspaceId).map((order) => order.id));
    const milestones = new Map(this.listMilestones(workspaceId).map((milestone) => [milestone.id, milestone]));
    for (const byproduct of byproducts) {
      const id = `landing-${primary.id}-${byproduct.lineId}`.slice(0, 128);
      if (existing.has(id)) continue;
      const minutes = Math.max(5, Math.round(byproduct.landing.minutes));
      const milestone = byproduct.milestoneId ? milestones.get(byproduct.milestoneId) : undefined;
      this.saveWorkOrder({ id, ownerId: primary.ownerId, workspaceId, identityId: byproduct.lineId,
        projectId: milestone?.projectId ?? `${byproduct.lineId}-default`, milestoneId: milestone ? milestone.id : "",
        intent: tFor(readLocale(this, workspaceId))("落地：{{artifact}}", { artifact: byproduct.artifact }).slice(0, 200), state: "approved", riskTier: "routine",
        estimate: { p25Minutes: Math.max(1, Math.round(minutes * 0.7)), p50Minutes: minutes, p85Minutes: Math.round(minutes * 1.6),
          source: "llm_prior", observationCount: 0, confidence: "low" },
        // A byproduct is a small artifact (`byproductArtifactId`) its main task produces and this task uses, landed within
        // `BYPRODUCT_LAG_DAYS` of the main task's delivery; the hand-off gives it the main task's files.
        payload: { family: "preparation", byproductOf: primary.id, inheritsFrom: primary.id, dependsOn: [primary.id],
          uses: [byproductArtifactId(primary.id, byproduct.lineId)],
          contextVersion: (primary.payload as { contextVersion?: string } | undefined)?.contextVersion ?? "",
          humanCore: [{ id: `${id}-core`, intent: byproduct.landing.description, energy: "medium", interruptible: true }],
          automationParts: [], materialContract: [],
          evidenceContract: [{ kind: "record", description: byproduct.artifact.slice(0, 280), why: byproduct.why.slice(0, 280), required: true }] } });
      this.appendEvent({ ownerId: primary.ownerId, workspaceId, idempotencyKey: `work_order.auto_approved:${id}`, type: "work_order.changed",
        entityId: id, payload: { reason: tFor(readLocale(this, workspaceId))("「{{task}}」的顺带产出，排在它之后", { task: primary.intent.slice(0, 40) }), change: "auto_approved" } });
      this.appendEvent({ ownerId: primary.ownerId, workspaceId, idempotencyKey: `byproduct.planned:${id}`, type: "work_order.changed",
        entityId: id, payload: { primaryId: primary.id, lineId: byproduct.lineId, milestoneId: milestone?.id ?? "", artifact: byproduct.artifact, change: "byproduct_planned" } });
    }
  }

  #openExecution(workspaceId: string, workOrderId: string):
    { id: string; ownerId: string; startedAt: string; durationObserved: boolean; interruptions: StoredExecution["interruptions"] } | undefined {
    const row = this.#prepare(
      "SELECT id, owner_id, started_at, payload_json FROM executions WHERE workspace_id = ? AND work_order_id = ? AND ended_at IS NULL ORDER BY started_at DESC"
    ).get(workspaceId, workOrderId) as { id: string; owner_id: string; started_at: string; payload_json: string } | undefined;
    if (!row) return undefined;
    const payload = JSON.parse(row.payload_json) as { durationObserved: boolean; interruptions: StoredExecution["interruptions"] };
    return { id: row.id, ownerId: row.owner_id, startedAt: row.started_at, durationObserved: payload.durationObserved, interruptions: payload.interruptions };
  }

  /**
   * Real active minutes are the honest signal only when a live timer actually ran the whole way
   * (`durationObserved`) — a backfilled completion has no clock to trust. Silently does nothing when
   * that's not the case, when the caller couldn't resolve a baseline (no `family` yet, or a pre-`family`
   * WorkOrder), or when no execution ever closed for this order — none of those are errors, they're just
   * "nothing to learn from here yet." `ON CONFLICT DO NOTHING` inside `recordDurationObservation` makes a
   * revoke-then-reaccept cycle (same closed execution, evidence.accepted fired twice) a safe no-op.
   */
  #recordDurationObservationIfCalibratable(workspaceId: string, workOrderId: string, ownerId: string,
    order: StoredWorkOrder | undefined, baseline: { p25Minutes: number; p50Minutes: number; p85Minutes: number } | undefined): void {
    if (!order || !baseline) return;
    const family = (order.payload as { family?: string } | undefined)?.family;
    if (!family) return;
    // Every closed, timed session of this order, not only the last one: work split across two sittings
    // used to be recorded as just the second sitting, so the person looked faster than they are.
    // A session is counted by what the person reported for it at completion (one tap, or the screen record's
    // suggestion they confirmed) when they did — that is the only number available for work done away from the
    // timer — and otherwise by its own timer.
    type Session = { id: string; started_at: string; ended_at: string; pause_minutes: number; payload_json: string };
    const rows = (this.#prepare(
      "SELECT id, started_at, ended_at, pause_minutes, payload_json FROM executions WHERE workspace_id = ? AND work_order_id = ? AND ended_at IS NOT NULL ORDER BY started_at"
    ).all(workspaceId, workOrderId) as Session[])
      .map((row) => ({ row, payload: JSON.parse(row.payload_json) as { durationObserved: boolean; reportedMinutes?: number; reportedSource?: "one_tap" | "activity" | "inferred_confirmed" } }))
      .filter(({ payload }) => payload.durationObserved || (payload.reportedMinutes ?? 0) > 0);
    const last = rows.at(-1)?.row;
    if (!last) return;
    const wallClockMinutes = rows.reduce((sum, { row }) => sum + Math.round((Date.parse(row.ended_at) - Date.parse(row.started_at)) / 60_000), 0);
    const pauseMinutes = rows.reduce((sum, { row }) => sum + row.pause_minutes, 0);
    const observedMinutes = rows.reduce((sum, { row, payload }) => sum + ((payload.reportedMinutes ?? 0) > 0 ? payload.reportedMinutes!
      : Math.round((Date.parse(row.ended_at) - Date.parse(row.started_at)) / 60_000) - row.pause_minutes), 0);
    const reported = rows.map(({ payload }) => payload.reportedSource).filter(Boolean);
    // A confirmed 拟计时 draft is the screen record's suggestion confirmed: `activity`.
    const actualSource = reported.includes("one_tap") ? "one_tap" as const : reported.includes("activity") || reported.includes("inferred_confirmed") ? "activity" as const : "timer" as const;
    if (observedMinutes < 1) return;
    // One observation per work order. A revoke-then-reaccept with no new session is a no-op; one with a new
    // session replaces the earlier row, whose minutes the new sum already contains — inserting beside it
    // counted them twice.
    const existing = this.#prepare("SELECT execution_id, observed_minutes FROM duration_observations WHERE workspace_id = ? AND work_order_id = ?")
      .get(workspaceId, workOrderId) as { execution_id: string; observed_minutes: number } | undefined;
    if (existing?.execution_id === last.id && existing.observed_minutes === observedMinutes) return;
    this.#prepare("DELETE FROM duration_observations WHERE workspace_id = ? AND work_order_id = ?").run(workspaceId, workOrderId);
    this.recordDurationObservation({
      ownerId, workspaceId, workOrderId, executionId: last.id, identityId: order.identityId, family,
      observedMinutes, wallClockMinutes, pauseMinutes,
      // A reported duration already excludes the interruptions the person lived through; only a timer can be dominated by them.
      interruptionDominant: actualSource === "timer" && pauseMinutes >= wallClockMinutes * 0.5,
      baseline, observedAt: last.ended_at,
      llm: order.estimate.source === "llm_prior" ? { p50Minutes: order.estimate.p50Minutes, p85Minutes: order.estimate.p85Minutes } : null,
      actualSource, contextVersion: String((order.payload as { contextVersion?: string } | undefined)?.contextVersion ?? "")
    });
  }

  #writeInterruptions(executionId: string, interruptions: StoredExecution["interruptions"], durationObserved: boolean): void {
    const pausedMs = interruptions.reduce((total, item) =>
      total + (item.resumedAt ? Date.parse(item.resumedAt) - Date.parse(item.pausedAt) : 0), 0);
    this.#prepare("UPDATE executions SET pause_minutes = ?, payload_json = ? WHERE id = ?")
      .run(Math.round(pausedMs / 60_000), JSON.stringify({ durationObserved, interruptions }), executionId);
  }

  // Pause and resume are execution facts, not formal WorkOrder states: the order stays `active`
  // throughout and only the interruption record changes.
  /**
   * A work session the person confirmed after the fact (docs/loop-and-scout.md §3): 「按预估完成」 / 「超出 30 分钟」 on a block that
   * ended. An open session (they pressed start and never stopped) is ended with the confirmed minutes; with none, a closed session is
   * written over the block's own times. The order's state does not move — finishing the task is `human.completed`'s job. The minutes
   * count towards the task's duration observation when it is completed (`reportedMinutes`, like a one-tap report at completion).
   */
  recordConfirmedSession(workspaceId: string, workOrderId: string, ownerId: string,
    session: { startedAt: string; endedAt: string; minutes: number; source: "one_tap" | "activity"; key: string }): { executionId: string; changed: boolean } {
    return this.#db.transaction(() => {
      const minutes = Math.round(Math.min(24 * 60, Math.max(1, session.minutes)));
      const appended = this.appendEvent({ ownerId, workspaceId, idempotencyKey: session.key, type: "execution.changed", entityId: workOrderId,
        payload: { startedAt: session.startedAt, endedAt: session.endedAt, minutes, source: session.source, change: "confirmed" } });
      const open = this.#openExecution(workspaceId, workOrderId);
      if (!appended.inserted) return { executionId: open?.id ?? "", changed: false };
      if (open) {
        const endedAt = notBefore(session.endedAt, open.interruptions.at(-1)?.resumedAt ?? open.interruptions.at(-1)?.pausedAt ?? open.startedAt);
        const last = open.interruptions.at(-1);
        const interruptions = last && !last.resumedAt ? [...open.interruptions.slice(0, -1), { ...last, resumedAt: endedAt }] : open.interruptions;
        if (interruptions !== open.interruptions) this.#writeInterruptions(open.id, interruptions, open.durationObserved);
        this.#prepare("UPDATE executions SET ended_at = ?, outcome = 'confirmed', payload_json = ? WHERE id = ?")
          .run(endedAt, JSON.stringify({ durationObserved: open.durationObserved, interruptions, reportedMinutes: minutes, reportedSource: session.source }), open.id);
        return { executionId: open.id, changed: true };
      }
      const id = randomUUID();
      this.#prepare(`
        INSERT INTO executions (id, owner_id, workspace_id, work_order_id, started_at, ended_at, pause_minutes, outcome, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, 0, 'confirmed', ?)
      `).run(id, ownerId, workspaceId, workOrderId, session.startedAt, notBefore(session.endedAt, session.startedAt),
        JSON.stringify({ durationObserved: false, interruptions: [], reportedMinutes: minutes, reportedSource: session.source }));
      return { executionId: id, changed: true };
    }).immediate();
  }

  /**
   * A 拟计时 draft the person confirmed (docs/plans/2026-11-11-walkthrough-decisions.md §1): a closed session over the drafted stretch,
   * observed (`durationObserved`) with the drafted work minutes as its length and marked `inferred_confirmed`, so it is measured time and
   * counts towards the task's duration observation (as `activity`). Unlike `recordConfirmedSession` it never touches a running timer: the
   * stretch is in the past, the timer is now. Once per `key`.
   */
  recordInferredSession(workspaceId: string, workOrderId: string, ownerId: string,
    session: { startedAt: string; endedAt: string; minutes: number; key: string; stepId?: string }): { executionId: string; changed: boolean } {
    return this.#db.transaction(() => {
      const minutes = Math.round(Math.min(24 * 60, Math.max(1, session.minutes)));
      const appended = this.appendEvent({ ownerId, workspaceId, idempotencyKey: session.key, type: "execution.changed", entityId: workOrderId,
        payload: { startedAt: session.startedAt, endedAt: session.endedAt, minutes, source: "inferred_confirmed", ...(session.stepId ? { stepId: session.stepId } : {}), change: "confirmed" } });
      if (!appended.inserted) return { executionId: "", changed: false };
      const id = randomUUID();
      this.#prepare(`
        INSERT INTO executions (id, owner_id, workspace_id, work_order_id, started_at, ended_at, pause_minutes, outcome, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, 0, 'confirmed', ?)
      `).run(id, ownerId, workspaceId, workOrderId, session.startedAt, notBefore(session.endedAt, session.startedAt),
        JSON.stringify({ durationObserved: true, interruptions: [], reportedMinutes: minutes, reportedSource: "inferred_confirmed", source: "inferred_confirmed" }));
      return { executionId: id, changed: true };
    }).immediate();
  }

  /**
   * Opens a timed session on an order already `active` with none open: after a confirmed session closed the last one, pressing start
   * again has to time something (the state machine has no transition for it — the order never left `active`).
   */
  openSession(workspaceId: string, workOrderId: string, ownerId: string, at?: string): { executionId: string } {
    return this.#db.transaction(() => {
      const open = this.#openExecution(workspaceId, workOrderId);
      if (open) return { executionId: open.id };
      const id = randomUUID();
      this.#prepare(`
        INSERT INTO executions (id, owner_id, workspace_id, work_order_id, started_at, ended_at, pause_minutes, outcome, payload_json)
        VALUES (?, ?, ?, ?, ?, NULL, 0, NULL, ?)
      `).run(id, ownerId, workspaceId, workOrderId, at ?? new Date().toISOString(), JSON.stringify({ durationObserved: true, interruptions: [] }));
      return { executionId: id };
    }).immediate();
  }

  pauseExecution(workspaceId: string, workOrderId: string, reason: string, at?: string): { changed: boolean } {
    return this.#db.transaction(() => {
      const open = this.#openExecution(workspaceId, workOrderId);
      if (!open) throw new Error("NO_ACTIVE_EXECUTION");
      if (open.interruptions.at(-1) && !open.interruptions.at(-1)!.resumedAt) return { changed: false };
      const pausedAt = notBefore(at ?? new Date().toISOString(), open.interruptions.at(-1)?.resumedAt ?? open.startedAt);
      this.#writeInterruptions(open.id, [...open.interruptions, { pausedAt, reason }], open.durationObserved);
      this.appendEvent({ ownerId: open.ownerId, workspaceId, idempotencyKey: `execution:${open.id}:pause:${open.interruptions.length}`,
        type: "execution.changed", entityId: workOrderId, payload: { executionId: open.id, reason, change: "paused" } });
      return { changed: true };
    }).immediate();
  }

  resumeExecution(workspaceId: string, workOrderId: string, at?: string): { changed: boolean } {
    return this.#db.transaction(() => {
      const open = this.#openExecution(workspaceId, workOrderId);
      if (!open) throw new Error("NO_ACTIVE_EXECUTION");
      const last = open.interruptions.at(-1);
      if (!last || last.resumedAt) return { changed: false };
      const resumedAt = notBefore(at ?? new Date().toISOString(), last.pausedAt);
      this.#writeInterruptions(open.id, [...open.interruptions.slice(0, -1), { ...last, resumedAt }], open.durationObserved);
      this.appendEvent({ ownerId: open.ownerId, workspaceId, idempotencyKey: `execution:${open.id}:resume:${open.interruptions.length - 1}`,
        type: "execution.changed", entityId: workOrderId, payload: { executionId: open.id, reason: last.reason, change: "resumed" } });
      return { changed: true };
    }).immediate();
  }

  /**
   * The open session's work ended at `at`, said afterwards (「早停了」 on the 「超时」 message, a forgotten timer stopped by the nudge pass,
   * or a correction through the execution route). The session stays open and paused from `at`, as the floating timer's 结束 leaves it, so
   * resuming or completing works as before; pauses that began after `at` are dropped (the work had already stopped), and a pause that
   * straddles `at` is kept open from its own start. `at` is clamped to the session's start and to now. Once per `at`.
   */
  stopSessionAt(workspaceId: string, workOrderId: string, at: string, reason: string, now = new Date().toISOString()): { changed: boolean; stoppedAt?: string } {
    return this.#db.transaction(() => {
      const open = this.#openExecution(workspaceId, workOrderId);
      if (!open) throw new Error("NO_ACTIVE_EXECUTION");
      const stopMs = Math.min(Date.parse(now), Math.max(Date.parse(open.startedAt), Date.parse(at)));
      if (!Number.isFinite(stopMs)) throw new Error("STOP_TIME_INVALID");
      const stoppedAt = new Date(stopMs).toISOString();
      const before = open.interruptions.filter((item) => Date.parse(item.pausedAt) < stopMs);
      const last = before.at(-1);
      // Already paused by then: the work stopped where that pause began.
      const interruptions = last && (!last.resumedAt || Date.parse(last.resumedAt) > stopMs)
        ? [...before.slice(0, -1), { pausedAt: last.pausedAt, reason: last.reason }]
        : [...before, { pausedAt: stoppedAt, reason }];
      if (JSON.stringify(interruptions) === JSON.stringify(open.interruptions)) return { changed: false, stoppedAt: interruptions.at(-1)!.pausedAt };
      this.#writeInterruptions(open.id, interruptions, open.durationObserved);
      this.appendEvent({ ownerId: open.ownerId, workspaceId, idempotencyKey: `execution:${open.id}:stopped:${stoppedAt}`,
        type: "execution.changed", entityId: workOrderId, payload: { executionId: open.id, at: stoppedAt, reason, change: "stopped_at" } });
      return { changed: true, stoppedAt: interruptions.at(-1)!.pausedAt };
    }).immediate();
  }

  listExecutions(workspaceId: string, workOrderId?: string): StoredExecution[] {
    const rows = (workOrderId
      ? this.#prepare("SELECT * FROM executions WHERE workspace_id = ? AND work_order_id = ? ORDER BY started_at, id").all(workspaceId, workOrderId)
      : this.#prepare("SELECT * FROM executions WHERE workspace_id = ? ORDER BY started_at, id").all(workspaceId)) as Array<Record<string, string | number | null>>;
    return rows.map((row) => {
      const payload = JSON.parse(String(row.payload_json)) as {
        durationObserved?: boolean; interruptions?: StoredExecution["interruptions"]; checklistAnswers?: ChecklistAnswer[]; source?: string;
      };
      return {
        id: String(row.id), ownerId: String(row.owner_id), workspaceId: String(row.workspace_id),
        workOrderId: String(row.work_order_id), startedAt: String(row.started_at),
        ...(row.ended_at ? { endedAt: String(row.ended_at) } : {}),
        pauseMinutes: Number(row.pause_minutes), durationObserved: payload.durationObserved === true,
        ...(row.outcome ? { outcome: String(row.outcome) as NonNullable<StoredExecution["outcome"]> } : {}),
        interruptions: payload.interruptions ?? [],
        ...(payload.checklistAnswers?.length ? { checklistAnswers: payload.checklistAnswers } : {}),
        ...(payload.source === "inferred_confirmed" ? { source: "inferred_confirmed" as const } : {})
      };
    });
  }

  listEvidenceClaims(workspaceId: string): StoredEvidenceClaim[] {
    const rows = this.#prepare(
      "SELECT * FROM evidence_claims WHERE workspace_id = ? ORDER BY created_at, id"
    ).all(workspaceId) as Array<Record<string, string>>;
    return rows.map((row) => ({
      id: row.id!, ownerId: row.owner_id!, workspaceId: row.workspace_id!, workOrderId: row.work_order_id!,
      kind: row.kind as StoredEvidenceClaim["kind"], uri: row.uri!,
      description: String((JSON.parse(row.payload_json!) as { description?: string }).description ?? ""),
      reviewStatus: row.review_status as StoredEvidenceClaim["reviewStatus"], createdAt: row.created_at!
    }));
  }

  saveMaterial(material: StoredMaterial): void {
    this.#prepare(`
      INSERT INTO materials (id, owner_id, workspace_id, work_order_id, uri, media_type, source_refs_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, work_order_id, uri) DO NOTHING
    `).run(material.id, material.ownerId, material.workspaceId, material.workOrderId, material.uri,
      material.mediaType, JSON.stringify(material.sourceRefs), material.createdAt);
  }

  listMaterials(workspaceId: string, workOrderId?: string): StoredMaterial[] {
    const rows = (workOrderId
      ? this.#prepare("SELECT * FROM materials WHERE workspace_id = ? AND work_order_id = ? ORDER BY created_at, id").all(workspaceId, workOrderId)
      : this.#prepare("SELECT * FROM materials WHERE workspace_id = ? ORDER BY created_at, id").all(workspaceId)) as Array<Record<string, string>>;
    return rows.map((row) => ({ id: row.id!, ownerId: row.owner_id!, workspaceId: row.workspace_id!,
      workOrderId: row.work_order_id!, uri: row.uri!, mediaType: row.media_type!,
      sourceRefs: JSON.parse(row.source_refs_json!) as string[], createdAt: row.created_at! }));
  }

  saveCaptureAttachment(attachment: StoredCaptureAttachment): void {
    this.#prepare(`
      INSERT INTO capture_attachments (id, owner_id, workspace_id, capture_id, uri, media_type, file_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, capture_id, uri) DO NOTHING
    `).run(attachment.id, attachment.ownerId, attachment.workspaceId, attachment.captureId, attachment.uri,
      attachment.mediaType, attachment.fileName, attachment.createdAt);
  }

  listCaptureAttachments(workspaceId: string, captureId?: string): StoredCaptureAttachment[] {
    const rows = (captureId
      ? this.#prepare("SELECT * FROM capture_attachments WHERE workspace_id = ? AND capture_id = ? ORDER BY created_at, id").all(workspaceId, captureId)
      : this.#prepare("SELECT * FROM capture_attachments WHERE workspace_id = ? ORDER BY created_at, id").all(workspaceId)) as Array<Record<string, string>>;
    return rows.map((row) => ({ id: row.id!, ownerId: row.owner_id!, workspaceId: row.workspace_id!,
      captureId: row.capture_id!, uri: row.uri!, mediaType: row.media_type!,
      fileName: row.file_name!, createdAt: row.created_at! }));
  }

  /** The day's conversation of the one input box, made on first use. */
  conversationFor(workspaceId: string, day: string, now = new Date().toISOString()): StoredConversation {
    this.#prepare(`INSERT INTO conversations (id, workspace_id, day, created_at, updated_at, kind) VALUES (?, ?, ?, ?, ?, 'day')
      ON CONFLICT(workspace_id, day) WHERE kind = 'day' DO NOTHING`).run(`conv-${workspaceId.slice(0, 8)}-${day}`, workspaceId, day, now, now);
    return this.#conversation(this.#prepare("SELECT * FROM conversations WHERE workspace_id = ? AND day = ? AND kind = 'day'").get(workspaceId, day) as Record<string, string>);
  }

  /** A thread the person started in 小帮手 (`day` is the day it was started). */
  createConversationThread(workspaceId: string, input: { id: string; title: string; day: string }, now = new Date().toISOString()): StoredConversation {
    this.#prepare(`INSERT INTO conversations (id, workspace_id, day, created_at, updated_at, kind, title) VALUES (?, ?, ?, ?, ?, 'thread', ?)`)
      .run(input.id, workspaceId, input.day, now, now, input.title);
    return this.getConversation(workspaceId, input.id)!;
  }

  /** 小帮手's thread list: the person's threads and the days', most recently used first; archived ones only when asked. */
  listConversationThreads(workspaceId: string, options: { archived?: boolean; limit?: number } = {}): StoredConversation[] {
    return (this.#prepare(`SELECT * FROM conversations WHERE workspace_id = ? AND ${options.archived ? "archived_at != ''" : "archived_at = ''"}
      AND (kind = 'thread' OR EXISTS (SELECT 1 FROM conversation_messages m WHERE m.workspace_id = conversations.workspace_id AND m.conversation_id = conversations.id AND m.role = 'person'))
      ORDER BY updated_at DESC LIMIT ?`).all(workspaceId, options.limit ?? 100) as Array<Record<string, string>>).map((row) => this.#conversation(row));
  }

  renameConversation(workspaceId: string, id: string, title: string): void {
    this.#prepare("UPDATE conversations SET title = ? WHERE workspace_id = ? AND id = ?").run(title, workspaceId, id);
  }

  /** Archived threads leave the list but keep every message (and stay searchable); `false` brings one back. */
  archiveConversation(workspaceId: string, id: string, archived: boolean, now = new Date().toISOString()): void {
    this.#prepare("UPDATE conversations SET archived_at = ? WHERE workspace_id = ? AND id = ?").run(archived ? now : "", workspaceId, id);
  }

  /** The version of 「给 Crossline 的话」 this conversation's Codex thread has been given. */
  setConversationInstructionsSeen(workspaceId: string, id: string, version: number): void {
    this.#prepare("UPDATE conversations SET instructions_seen = ? WHERE workspace_id = ? AND id = ?").run(version, workspaceId, id);
  }

  getConversation(workspaceId: string, id: string): StoredConversation | undefined {
    const row = this.#prepare("SELECT * FROM conversations WHERE workspace_id = ? AND id = ?").get(workspaceId, id) as Record<string, string> | undefined;
    return row ? this.#conversation(row) : undefined;
  }

  listConversations(workspaceId: string, limit = 60): StoredConversation[] {
    return (this.#prepare("SELECT * FROM conversations WHERE workspace_id = ? ORDER BY day DESC LIMIT ?").all(workspaceId, limit) as Array<Record<string, string>>)
      .map((row) => this.#conversation(row));
  }

  setConversationThread(workspaceId: string, id: string, codexThreadId: string | null): void {
    this.#prepare("UPDATE conversations SET codex_thread_id = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
      .run(codexThreadId, new Date().toISOString(), workspaceId, id);
  }

  appendConversationMessage(message: Omit<StoredConversationMessage, "createdAt"> & { createdAt?: string }): StoredConversationMessage {
    const createdAt = message.createdAt ?? new Date().toISOString();
    this.#prepare(`INSERT INTO conversation_messages (id, workspace_id, conversation_id, role, text, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(message.id, message.workspaceId, message.conversationId, message.role, message.text, JSON.stringify(message.payload ?? {}), createdAt);
    this.#prepare("UPDATE conversations SET updated_at = ? WHERE workspace_id = ? AND id = ?").run(createdAt, message.workspaceId, message.conversationId);
    return { ...message, payload: message.payload ?? {}, createdAt };
  }

  /** A card's state changes as the person acts on it (executed, edited, dismissed); the message's words never do. */
  updateConversationPayload(workspaceId: string, messageId: string, payload: Record<string, unknown>): void {
    this.#prepare("UPDATE conversation_messages SET payload_json = ? WHERE workspace_id = ? AND id = ?").run(JSON.stringify(payload), workspaceId, messageId);
  }

  /** Only the second look (先快后准) rewrites an answer's words, and only when it changed what the card proposes. */
  updateConversationText(workspaceId: string, messageId: string, text: string): void {
    this.#prepare("UPDATE conversation_messages SET text = ? WHERE workspace_id = ? AND id = ? AND role = 'assistant'").run(text, workspaceId, messageId);
  }

  /** The person's 「撤回」 of a line and its reply (apps/web/lib/conversation-withdraw.ts): the only messages ever removed. */
  deleteConversationMessages(workspaceId: string, ids: string[]): number {
    if (!ids.length) return 0;
    return this.#prepare(`DELETE FROM conversation_messages WHERE workspace_id = ? AND id IN (${ids.map(() => "?").join(",")})`).run(workspaceId, ...ids).changes;
  }

  getConversationMessage(workspaceId: string, id: string): StoredConversationMessage | undefined {
    const row = this.#prepare("SELECT * FROM conversation_messages WHERE workspace_id = ? AND id = ?").get(workspaceId, id) as Record<string, string> | undefined;
    return row ? this.#message(row) : undefined;
  }

  listConversationMessages(workspaceId: string, conversationId: string): StoredConversationMessage[] {
    return (this.#prepare("SELECT * FROM conversation_messages WHERE workspace_id = ? AND conversation_id = ? ORDER BY created_at, rowid")
      .all(workspaceId, conversationId) as Array<Record<string, string>>).map((row) => this.#message(row));
  }

  /** The system's own messages since a moment, newest last (the nudge engine's memory, and what the worker delivers when the person is away). */
  listRecentNudges(workspaceId: string, sinceIso: string): StoredConversationMessage[] {
    return (this.#prepare("SELECT * FROM conversation_messages WHERE workspace_id = ? AND role = 'nudge' AND created_at >= ? ORDER BY created_at, rowid")
      .all(workspaceId, sinceIso) as Array<Record<string, string>>).map((row) => this.#message(row));
  }

  /** Every conversation is searchable (a note the person jotted lives only here). */
  searchConversationMessages(workspaceId: string, query: string, limit = 30): StoredConversationMessage[] {
    const q = `%${query.replace(/[!%_]/g, (char) => `!${char}`)}%`;
    return (this.#prepare("SELECT * FROM conversation_messages WHERE workspace_id = ? AND text LIKE ? ESCAPE '!' ORDER BY created_at DESC LIMIT ?")
      .all(workspaceId, q, limit) as Array<Record<string, string>>).map((row) => this.#message(row));
  }

  #conversation(row: Record<string, string>): StoredConversation {
    return { id: row.id!, workspaceId: row.workspace_id!, day: row.day!, ...(row.codex_thread_id ? { codexThreadId: row.codex_thread_id } : {}),
      createdAt: row.created_at!, updatedAt: row.updated_at!, kind: row.kind === "thread" ? "thread" : "day", title: row.title ?? "",
      ...(row.archived_at ? { archivedAt: row.archived_at } : {}), instructionsSeen: Number(row.instructions_seen ?? 0) };
  }

  #message(row: Record<string, string>): StoredConversationMessage {
    return { id: row.id!, workspaceId: row.workspace_id!, conversationId: row.conversation_id!, role: row.role as ConversationRole, text: row.text!,
      payload: JSON.parse(row.payload_json || "{}") as Record<string, unknown>, createdAt: row.created_at! };
  }

  saveAssistantThread(thread: StoredAssistantThread): void {
    this.#prepare(`
      INSERT INTO assistant_threads (id, owner_id, workspace_id, codex_thread_id, work_order_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET codex_thread_id = excluded.codex_thread_id, updated_at = excluded.updated_at
    `).run(thread.id, thread.ownerId, thread.workspaceId, thread.codexThreadId ?? null,
      thread.workOrderId ?? null, thread.createdAt, thread.updatedAt);
  }

  getAssistantThread(workspaceId: string, id: string): StoredAssistantThread | undefined {
    const row = this.#prepare("SELECT * FROM assistant_threads WHERE workspace_id = ? AND id = ?")
      .get(workspaceId, id) as Record<string, string> | undefined;
    if (!row) return undefined;
    return {
      id: row.id!, ownerId: row.owner_id!, workspaceId: row.workspace_id!,
      ...(row.codex_thread_id ? { codexThreadId: row.codex_thread_id } : {}),
      ...(row.work_order_id ? { workOrderId: row.work_order_id } : {}),
      createdAt: row.created_at!, updatedAt: row.updated_at!
    };
  }

  // --- Projects, source documents, onboarding sessions, profile facts, diligence reports -------------
  // One block because they are one feature: what we know about the person and where it came from.

  saveProject(project: StoredProject): void {
    const before = this.#prepare("SELECT name, identity_id FROM workspace_projects WHERE workspace_id = ? AND id = ?")
      .get(project.workspaceId, project.id) as { name: string; identity_id: string } | undefined;
    this.#prepare(`
      INSERT INTO workspace_projects (id, owner_id, workspace_id, identity_id, name, status, summary, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, id) DO UPDATE SET identity_id = excluded.identity_id, name = excluded.name,
        status = excluded.status, summary = excluded.summary, updated_at = excluded.updated_at
    `).run(project.id, project.ownerId, project.workspaceId, project.identityId, project.name, project.status,
      project.summary, project.createdAt, project.updatedAt);
    // Renamed or moved to another line: its files' passages are indexed under the new heading.
    if (before && (before.name !== project.name || before.identity_id !== project.identityId))
      this.#refreshHeadings(project.workspaceId, "document_id IN (SELECT id FROM source_documents WHERE workspace_id = ? AND project_id = ?)", [project.workspaceId, project.id]);
  }

  listProjects(workspaceId: string, options: { identityId?: string; includeArchived?: boolean } = {}): StoredProject[] {
    const rows = this.#prepare(
      "SELECT * FROM workspace_projects WHERE workspace_id = ? ORDER BY created_at, rowid"
    ).all(workspaceId) as Array<Record<string, string>>;
    return rows
      .filter((row) => (options.includeArchived || row.status !== "archived")
        && (!options.identityId || row.identity_id === options.identityId))
      .map((row) => ({ id: row.id!, ownerId: row.owner_id!, workspaceId: row.workspace_id!, identityId: row.identity_id!,
        name: row.name!, status: row.status as StoredProject["status"], summary: row.summary ?? "",
        createdAt: row.created_at!, updatedAt: row.updated_at! }));
  }

  /**
   * Stores a source document once per file content: the same syllabus dropped twice is one row. Returns
   * the row that now exists, which is the existing one on a repeat.
   */
  saveSourceDocument(doc: StoredSourceDocument): StoredSourceDocument {
    this.#db.transaction(() => {
      if (this.#prepare("SELECT 1 FROM source_documents WHERE workspace_id = ? AND sha256 = ?").get(doc.workspaceId, doc.sha256)) return;
      this.#prepare(`
        INSERT INTO source_documents (id, owner_id, workspace_id, project_id, kind, file_name, media_type, sha256, uri,
          extracted_text, extraction_status, extraction_note, created_at, ref_no)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(doc.id, doc.ownerId, doc.workspaceId, doc.projectId ?? null, doc.kind, doc.fileName, doc.mediaType,
        doc.sha256, doc.uri, doc.extractedText, doc.extractionStatus, doc.extractionNote ?? null, doc.createdAt,
        this.#nextNumber(doc.workspaceId, "source_documents.ref_no", "SELECT MAX(ref_no) AS n FROM source_documents WHERE workspace_id = ?"));
      this.#indexDocument(doc.workspaceId, doc.id);
    }).immediate();
    return this.listSourceDocuments(doc.workspaceId).find((item) => item.sha256 === doc.sha256)!;
  }

  /**
   * The next number of a per-workspace sequence that never gives a number twice, even after the row that held it is deleted: a
   * high-water mark kept in `workspace_counters`, never below what the table itself holds (a restore or an older file has no mark).
   * Call inside a transaction.
   */
  #nextNumber(workspaceId: string, name: string, maxQuery: string): number {
    const kept = (this.#prepare("SELECT value FROM workspace_counters WHERE workspace_id = ? AND name = ?").get(workspaceId, name) as { value: number } | undefined)?.value ?? 0;
    const held = Number((this.#prepare(maxQuery).get(workspaceId) as { n: number | null } | undefined)?.n ?? 0);
    const next = Math.max(kept, held) + 1;
    this.#prepare(`INSERT INTO workspace_counters (workspace_id, name, value) VALUES (?, ?, ?)
      ON CONFLICT(workspace_id, name) DO UPDATE SET value = excluded.value`).run(workspaceId, name, next);
    return next;
  }

  /**
   * Read once per change of the ledger (2026-10-26): every file's whole text comes with the list (3 MB on the owner's 141 files, 34 ms a
   * read), and one count of the decisions waiting read it 25 times. Each caller gets its own copies; the fields are all strings and numbers.
   */
  readonly #sourceDocuments = new Map<string, { token: string; documents: StoredSourceDocument[] }>();

  listSourceDocuments(workspaceId: string, options: { projectId?: string } = {}): StoredSourceDocument[] {
    if (this.#db.inTransaction) return this.#readSourceDocuments(workspaceId).filter((doc) => !options.projectId || doc.projectId === options.projectId);
    const token = this.changeToken();
    let kept = this.#sourceDocuments.get(workspaceId);
    if (kept?.token !== token) {
      kept = { token, documents: this.#readSourceDocuments(workspaceId) };
      this.#sourceDocuments.set(workspaceId, kept);
      if (this.#sourceDocuments.size > 16) this.#sourceDocuments.delete(this.#sourceDocuments.keys().next().value!);
    }
    return kept.documents.filter((doc) => !options.projectId || doc.projectId === options.projectId).map((doc) => ({ ...doc }));
  }

  #readSourceDocuments(workspaceId: string): StoredSourceDocument[] {
    const rows = this.#prepare("SELECT * FROM source_documents WHERE workspace_id = ? ORDER BY created_at, rowid")
      .all(workspaceId) as Array<Record<string, string | number | null>>;
    return rows.map((row) => ({
      id: String(row.id), ownerId: String(row.owner_id), workspaceId: String(row.workspace_id),
      ...(row.project_id ? { projectId: String(row.project_id) } : {}),
      ...(typeof row.ref_no === "number" ? { refNo: row.ref_no } : {}),
      kind: row.kind as StoredSourceDocument["kind"], fileName: String(row.file_name), mediaType: String(row.media_type),
      sha256: String(row.sha256), uri: String(row.uri), extractedText: String(row.extracted_text ?? ""),
      extractionStatus: row.extraction_status as StoredSourceDocument["extractionStatus"],
      ...(row.extraction_note ? { extractionNote: String(row.extraction_note) } : {}), createdAt: String(row.created_at)
    }));
  }

  /** Text extraction runs after upload, in the worker, so it is recorded separately from the file itself. */
  setSourceDocumentExtraction(workspaceId: string, id: string,
    result: { status: StoredSourceDocument["extractionStatus"]; text?: string; note?: string }): void {
    this.#db.transaction(() => {
      this.#prepare(
        "UPDATE source_documents SET extraction_status = ?, extracted_text = ?, extraction_note = ? WHERE workspace_id = ? AND id = ?"
      ).run(result.status, result.text ?? "", result.note ?? null, workspaceId, id);
      this.#indexDocument(workspaceId, id);
    })();
  }

  /** Whether any row in any workspace reads this stored file, so a copy is deleted only once nothing does. */
  sourceDocumentUriInUse(uri: string): boolean {
    return Boolean(this.#prepare("SELECT 1 FROM source_documents WHERE uri = ? LIMIT 1").get(uri));
  }

  /**
   * Removes one document row (an authorized folder's file the person excluded or took back). Returns its stored file and whether any
   * row in any workspace still points at it, so the caller deletes the copy only when nothing else reads it.
   */
  deleteSourceDocument(workspaceId: string, id: string): { uri: string; uriInUse: boolean } | undefined {
    return this.#db.transaction(() => {
      const row = this.#prepare("SELECT uri FROM source_documents WHERE workspace_id = ? AND id = ?").get(workspaceId, id) as { uri: string } | undefined;
      if (!row) return undefined;
      this.#prepare("DELETE FROM source_documents WHERE workspace_id = ? AND id = ?").run(workspaceId, id);
      this.#prepare("DELETE FROM doc_chunks WHERE workspace_id = ? AND document_id = ?").run(workspaceId, id);
      // The file's words go with it; facts that cited them keep their quote but no longer point at its sentences.
      const gone = new Set((this.#prepare("SELECT id FROM evidence_sentences WHERE workspace_id = ? AND source_kind = 'document' AND source_id = ?")
        .all(workspaceId, id) as Array<{ id: number }>).map((sentence) => sentence.id));
      if (gone.size) {
        // Kept as blank, retired rows: the ids stay spent, so no later sentence takes a number an earlier turn showed for this file.
        this.#prepare("UPDATE evidence_sentences SET retired = 1, text = '' WHERE workspace_id = ? AND source_kind = 'document' AND source_id = ?").run(workspaceId, id);
        const facts = this.#prepare("SELECT identity_id, project_id, slot, source_sentences FROM profile_facts WHERE workspace_id = ? AND source_sentences <> '[]'")
          .all(workspaceId) as Array<{ identity_id: string; project_id: string; slot: string; source_sentences: string }>;
        for (const fact of facts) {
          const ids = sentenceIds(fact.source_sentences);
          if (ids.some((sentence) => gone.has(sentence))) this.setProfileFactSentences(workspaceId,
            { identityId: fact.identity_id, projectId: fact.project_id, slot: fact.slot }, ids.filter((sentence) => !gone.has(sentence)));
        }
      }
      return { uri: row.uri, uriInUse: Boolean(this.#prepare("SELECT 1 FROM source_documents WHERE uri = ? LIMIT 1").get(row.uri)) };
    })();
  }

  assignSourceDocumentProject(workspaceId: string, id: string, projectId: string | null): void {
    this.#db.transaction(() => {
      this.#prepare("UPDATE source_documents SET project_id = ? WHERE workspace_id = ? AND id = ?")
        .run(projectId, workspaceId, id);
      // The passages' heading names the project: filed elsewhere, they are found under the new one.
      this.#refreshHeadings(workspaceId, "document_id = ?", [id]);
    })();
  }

  /** The heading every passage of a document is indexed under: 「文件名 · 项目 · 线」 (「未归项目」 for a file filed under none). */
  #headingOf(workspaceId: string, documentId: string): string | undefined {
    const row = this.#prepare(`SELECT d.file_name AS file, p.name AS project, p.identity_id AS line FROM source_documents d
      LEFT JOIN workspace_projects p ON p.workspace_id = d.workspace_id AND p.id = d.project_id WHERE d.workspace_id = ? AND d.id = ?`)
      .get(workspaceId, documentId) as { file: string; project: string | null; line: string | null } | undefined;
    return row ? [row.file, row.project ?? "未归项目", row.line ?? ""].filter(Boolean).join(" · ") : undefined; // i18n-ignore: a passage heading in the search index (model-facing)
  }

  /** Cuts one document's text into passages and indexes them, replacing what it had (none when it has no readable text). */
  #indexDocument(workspaceId: string, documentId: string): void {
    this.#prepare("DELETE FROM doc_chunks WHERE workspace_id = ? AND document_id = ?").run(workspaceId, documentId);
    const row = this.#prepare("SELECT extracted_text AS text, extraction_status AS status FROM source_documents WHERE workspace_id = ? AND id = ?")
      .get(workspaceId, documentId) as { text: string; status: string } | undefined;
    if (!row || row.status !== "done" || !row.text.trim()) return;
    const heading = this.#headingOf(workspaceId, documentId) ?? "";
    const insert = this.#prepare("INSERT INTO doc_chunks (workspace_id, document_id, ord, start_at, heading, body) VALUES (?, ?, ?, ?, ?, ?)");
    chunkText(row.text).forEach((chunk, ord) => insert.run(workspaceId, documentId, ord, chunk.start, heading, chunk.text));
  }

  /** Every document's passages again, for one workspace or all (migration 19 and a restore). */
  #indexDocuments(workspaceId?: string): void {
    const ids = this.#prepare(`SELECT workspace_id AS ws, id FROM source_documents ${workspaceId ? "WHERE workspace_id = ?" : ""}`)
      .all(...(workspaceId ? [workspaceId] : [])) as Array<{ ws: string; id: string }>;
    for (const { ws, id } of ids) this.#indexDocument(ws, id);
  }

  /** Rebuilds the passage index of one workspace from its documents. Returns how many passages it now holds. */
  reindexDocuments(workspaceId: string): number {
    this.#db.transaction(() => {
      this.#prepare("DELETE FROM doc_chunks WHERE workspace_id = ?").run(workspaceId);
      this.#indexDocuments(workspaceId);
    })();
    return Number((this.#prepare("SELECT COUNT(*) AS n FROM doc_chunks WHERE workspace_id = ?").get(workspaceId) as { n: number }).n);
  }

  #refreshHeadings(workspaceId: string, where: string, params: unknown[]): void {
    const documents = this.#prepare(`SELECT DISTINCT document_id AS id FROM doc_chunks WHERE workspace_id = ? AND ${where}`)
      .all(workspaceId, ...params) as Array<{ id: string }>;
    const update = this.#prepare("UPDATE doc_chunks SET heading = ? WHERE workspace_id = ? AND document_id = ? AND heading <> ?");
    for (const { id } of documents) { const heading = this.#headingOf(workspaceId, id) ?? ""; update.run(heading, workspaceId, id, heading); }
  }

  #docChunk(row: Record<string, string | number | null>): DocChunk {
    return { id: Number(row.id), documentId: String(row.document_id), ord: Number(row.ord), start: Number(row.start_at), heading: String(row.heading),
      body: String(row.body), fileName: String(row.file_name ?? ""), ...(row.project_id ? { projectId: String(row.project_id) } : {}),
      ...(row.identity_id ? { identityId: String(row.identity_id) } : {}) };
  }

  /**
   * The passages of this workspace's files that match a query, best first (docs/context-selection.md). Terms of three characters or more
   * go through the trigram index (bm25, the heading weighted double); two-character ones (「组会」, 「HW」) are matched by LIKE and add to
   * the score. A passage of `projectId` counts double and one of `identityId`'s line 1.4×; `within` keeps only those. Read-only.
   */
  searchDocChunks(workspaceId: string, query: string, options: { projectId?: string; identityId?: string; within?: "project" | "line" | "all";
    documentIds?: string[]; limit?: number } = {}): DocChunkHit[] {
    const terms = searchTerms(query);
    const scores = new Map<number, number>();
    if (terms.long.length) {
      try {
        const rows = this.#prepare(`SELECT c.id AS id, bm25(doc_chunks_fts, 2.0, 1.0) AS rank FROM doc_chunks_fts JOIN doc_chunks c ON c.id = doc_chunks_fts.rowid
          WHERE doc_chunks_fts MATCH ? AND c.workspace_id = ? ORDER BY rank LIMIT 400`).all(ftsMatchExpression(terms.long), workspaceId) as Array<{ id: number; rank: number }>;
        for (const row of rows) scores.set(row.id, -row.rank);
      } catch { /* an expression the index cannot read finds nothing, never fails the caller */ }
    }
    const top = Math.max(1, ...scores.values());
    // A two-character word alone is a weak signal (「输入」 is in every file about voice input): with longer terms in the query it only
    // lifts passages they already found; with none, it is all there is to search by.
    const longFound = new Set(scores.keys());
    const like = this.#prepare("SELECT id FROM doc_chunks WHERE workspace_id = ? AND (body LIKE ? ESCAPE '!' OR heading LIKE ? ESCAPE '!') LIMIT 800");
    for (const term of terms.short) {
      const pattern = `%${term.replace(/[!%_]/g, (char) => `!${char}`)}%`;
      for (const row of like.all(workspaceId, pattern, pattern) as Array<{ id: number }>)
        if (!terms.long.length || longFound.has(row.id)) scores.set(row.id, (scores.get(row.id) ?? 0) + top * 0.3);
    }
    if (!scores.size) return [];
    const ids = [...scores.keys()];
    const rows: Array<Record<string, string | number | null>> = [];
    for (let at = 0; at < ids.length; at += 500) {
      const slice = ids.slice(at, at + 500);
      rows.push(...this.#prepare(`SELECT c.*, d.file_name, d.project_id, p.identity_id FROM doc_chunks c
        JOIN source_documents d ON d.workspace_id = c.workspace_id AND d.id = c.document_id
        LEFT JOIN workspace_projects p ON p.workspace_id = d.workspace_id AND p.id = d.project_id
        WHERE c.workspace_id = ? AND c.id IN (${slice.map(() => "?").join(", ")})`).all(workspaceId, ...slice) as Array<Record<string, string | number | null>>);
    }
    const allowed = options.documentIds ? new Set(options.documentIds) : undefined;
    const ownProject = (chunk: DocChunk) => Boolean(options.projectId) && chunk.projectId === options.projectId;
    const ownLine = (chunk: DocChunk) => Boolean(options.identityId) && chunk.identityId === options.identityId;
    return rows.map((row) => this.#docChunk(row))
      .filter((chunk) => !allowed || allowed.has(chunk.documentId))
      .filter((chunk) => options.within === "project" ? ownProject(chunk) : options.within === "line" ? ownProject(chunk) || ownLine(chunk) : true)
      .map((chunk) => ({ ...chunk, score: scores.get(chunk.id)! * (ownProject(chunk) ? 2 : ownLine(chunk) ? 1.4 : 1) }))
      .sort((a, b) => b.score - a.score || a.id - b.id)
      .slice(0, options.limit ?? 40);
  }

  /** One passage by id, only within this workspace, with the ids of the passages before and after it in its file. */
  readDocChunk(workspaceId: string, id: number): (DocChunk & { previousId?: number; nextId?: number; total: number }) | undefined {
    const row = this.#prepare(`SELECT c.*, d.file_name, d.project_id, p.identity_id FROM doc_chunks c
      JOIN source_documents d ON d.workspace_id = c.workspace_id AND d.id = c.document_id
      LEFT JOIN workspace_projects p ON p.workspace_id = d.workspace_id AND p.id = d.project_id
      WHERE c.workspace_id = ? AND c.id = ?`).get(workspaceId, id) as Record<string, string | number | null> | undefined;
    if (!row) return undefined;
    const chunk = this.#docChunk(row);
    const near = (ord: number) => (this.#prepare("SELECT id FROM doc_chunks WHERE workspace_id = ? AND document_id = ? AND ord = ?")
      .get(workspaceId, chunk.documentId, ord) as { id: number } | undefined)?.id;
    const previousId = near(chunk.ord - 1), nextId = near(chunk.ord + 1);
    const total = Number((this.#prepare("SELECT COUNT(*) AS n FROM doc_chunks WHERE workspace_id = ? AND document_id = ?")
      .get(workspaceId, chunk.documentId) as { n: number }).n);
    return { ...chunk, total, ...(previousId !== undefined ? { previousId } : {}), ...(nextId !== undefined ? { nextId } : {}) };
  }

  /** How many passages each of the workspace's documents is cut into (a document with no readable text is absent). */
  docChunkCounts(workspaceId: string): Map<string, number> {
    return new Map((this.#prepare("SELECT document_id AS id, COUNT(*) AS n FROM doc_chunks WHERE workspace_id = ? GROUP BY document_id")
      .all(workspaceId) as Array<{ id: string; n: number }>).map((row) => [row.id, Number(row.n)]));
  }

  /** A document's first passages in order (the opening of a file of the task that no search term reached). */
  documentChunks(workspaceId: string, documentId: string, limit = 3): DocChunk[] {
    return (this.#prepare(`SELECT c.*, d.file_name, d.project_id, p.identity_id FROM doc_chunks c
      JOIN source_documents d ON d.workspace_id = c.workspace_id AND d.id = c.document_id
      LEFT JOIN workspace_projects p ON p.workspace_id = d.workspace_id AND p.id = d.project_id
      WHERE c.workspace_id = ? AND c.document_id = ? ORDER BY c.ord LIMIT ?`).all(workspaceId, documentId, limit) as Array<Record<string, string | number | null>>)
      .map((row) => this.#docChunk(row));
  }

  saveOnboardingSession(session: StoredOnboardingSession): void {
    this.#prepare(`
      INSERT INTO onboarding_sessions (id, owner_id, workspace_id, codex_thread_id, state, coverage_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, id) DO UPDATE SET codex_thread_id = excluded.codex_thread_id, state = excluded.state,
        coverage_json = excluded.coverage_json, updated_at = excluded.updated_at
    `).run(session.id, session.ownerId, session.workspaceId, session.codexThreadId ?? null, session.state,
      JSON.stringify(session.coverage), session.createdAt, session.updatedAt);
  }

  #onboardingSessionFrom(row: Record<string, string>): StoredOnboardingSession {
    return { id: row.id!, ownerId: row.owner_id!, workspaceId: row.workspace_id!,
      ...(row.codex_thread_id ? { codexThreadId: row.codex_thread_id } : {}),
      state: row.state as StoredOnboardingSession["state"], coverage: JSON.parse(row.coverage_json ?? "{}"),
      createdAt: row.created_at!, updatedAt: row.updated_at! };
  }

  /**
   * The workspace's current onboarding conversation: the most recently touched one. A line's own interview (`line-<id>`) is not it, nor the
   * notes the extraction reads (`NOTES_SESSION`), which no dialogue answers.
   */
  getLatestOnboardingSession(workspaceId: string): StoredOnboardingSession | undefined {
    const row = this.#prepare(
      "SELECT * FROM onboarding_sessions WHERE workspace_id = ? AND id NOT LIKE 'line-%' AND id <> 'notes' ORDER BY updated_at DESC, rowid DESC LIMIT 1"
    ).get(workspaceId) as Record<string, string> | undefined;
    return row ? this.#onboardingSessionFrom(row) : undefined;
  }

  /**
   * Records a question in the ledger (`question_ledger`) once per `key` and returns its number. A question asked again keeps its number;
   * an answered or assumed one never goes back to open or pending (re-asking what was answered is the duplicate the ledger exists to
   * catch), and a dropped one opens again when it is asked again.
   */
  recordQuestion(workspaceId: string, question: { kind: LedgerQuestion["kind"]; key: string; text: string; options?: string[]; identityId?: string;
    projectId?: string; status: "pending" | "open" | "dropped"; repeats?: number; at: string }): number {
    return this.#db.transaction(() => {
      const row = this.#prepare("SELECT id, status FROM question_ledger WHERE workspace_id = ? AND key = ?").get(workspaceId, question.key) as
        { id: number; status: LedgerQuestion["status"] } | undefined;
      if (row) {
        const settled = row.status === "answered" || row.status === "assumed";
        const status = settled ? row.status : row.status === "open" && question.status === "pending" ? "open" : question.status;
        this.#prepare(`UPDATE question_ledger SET text = ?, options_json = ?, identity_id = ?, project_id = ?, status = ?, repeats = COALESCE(?, repeats),
          updated_at = ? WHERE workspace_id = ? AND id = ?`).run(question.text, JSON.stringify(question.options ?? []), question.identityId ?? "",
          question.projectId ?? "", status, question.repeats ?? null, question.at, workspaceId, row.id);
        return row.id;
      }
      const id = Number((this.#prepare("SELECT COALESCE(MAX(id), 0) + 1 AS id FROM question_ledger WHERE workspace_id = ?").get(workspaceId) as { id: number }).id);
      this.#prepare(`INSERT INTO question_ledger (workspace_id, id, kind, key, text, options_json, identity_id, project_id, status, repeats, asked_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(workspaceId, id, question.kind, question.key, question.text, JSON.stringify(question.options ?? []),
        question.identityId ?? "", question.projectId ?? "", question.status, question.repeats ?? null, question.at, question.at);
      return id;
    }).immediate();
  }

  /** The person's answer to a numbered question (or the assumption that stands in for one), with the sentences it was given in. */
  answerQuestion(workspaceId: string, id: number, answer: { text: string; sentences?: number[]; status?: "answered" | "assumed"; at: string }): void {
    this.#prepare(`UPDATE question_ledger SET status = ?, answer = ?, answer_sentences = ?, answered_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?`)
      .run(answer.status ?? "answered", answer.text, JSON.stringify(answer.sentences ?? []), answer.at, answer.at, workspaceId, id);
  }

  /** Takes an unanswered question out of what is asked (its cause went away, or it repeated an answered one). Answers are never undone. */
  dropQuestion(workspaceId: string, id: number, at: string): void {
    this.#prepare("UPDATE question_ledger SET status = 'dropped', updated_at = ? WHERE workspace_id = ? AND id = ? AND status IN ('pending','open')")
      .run(at, workspaceId, id);
  }

  /**
   * The one exception to 「answers are never undone」: answers given in replies the person withdrew (`withdrawOnboardingMessages`) are taken
   * back, and the question waits again — the app's own (`gap:`) as pending, the rest as open.
   */
  reopenQuestions(workspaceId: string, ids: number[], at: string): void {
    if (!ids.length) return;
    this.#prepare(`UPDATE question_ledger SET status = CASE WHEN key LIKE 'gap:%' THEN 'pending' ELSE 'open' END, answer = '', answer_sentences = '[]',
      answered_at = NULL, updated_at = ? WHERE workspace_id = ? AND status IN ('answered','assumed') AND id IN (${ids.map(() => "?").join(",")})`)
      .run(at, workspaceId, ...ids);
  }

  listQuestions(workspaceId: string, options: { kind?: LedgerQuestion["kind"]; statuses?: LedgerQuestion["status"][]; keyPrefix?: string } = {}): LedgerQuestion[] {
    const rows = this.#prepare("SELECT * FROM question_ledger WHERE workspace_id = ? ORDER BY id").all(workspaceId) as Array<Record<string, string | number | null>>;
    return rows.map(questionRow).filter((question) => (!options.kind || question.kind === options.kind)
      && (!options.statuses || options.statuses.includes(question.status)) && (!options.keyPrefix || question.key.startsWith(options.keyPrefix)));
  }

  questionByKey(workspaceId: string, key: string): LedgerQuestion | undefined {
    const row = this.#prepare("SELECT * FROM question_ledger WHERE workspace_id = ? AND key = ?").get(workspaceId, key) as Record<string, string | number | null> | undefined;
    return row ? questionRow(row) : undefined;
  }

  /**
   * Runs several writes as one transaction: all of them land or none does. The interview's extraction writes facts, projects, dates and the
   * portrait from one answer, and a throw half-way used to leave half of it written and the run to be repeated over it.
   */
  atomically<T>(work: () => T): T {
    return this.#db.transaction(work).immediate();
  }

  /** Every interview conversation of the workspace, the line interviews included. */
  listOnboardingSessions(workspaceId: string): StoredOnboardingSession[] {
    return (this.#prepare("SELECT * FROM onboarding_sessions WHERE workspace_id = ? ORDER BY created_at, rowid").all(workspaceId) as Array<Record<string, string>>)
      .map((row) => this.#onboardingSessionFrom(row));
  }

  getOnboardingSession(workspaceId: string, id: string): StoredOnboardingSession | undefined {
    const row = this.#prepare("SELECT * FROM onboarding_sessions WHERE workspace_id = ? AND id = ?")
      .get(workspaceId, id) as Record<string, string> | undefined;
    return row ? this.#onboardingSessionFrom(row) : undefined;
  }

  /** Appends at the next sequence number, atomically, and returns it. */
  appendOnboardingMessage(message: Omit<StoredOnboardingMessage, "seq">): number {
    return this.#db.transaction(() => {
      const next = (this.#prepare(
        "SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM onboarding_messages WHERE workspace_id = ? AND session_id = ?"
      ).get(message.workspaceId, message.sessionId) as { n: number }).n;
      this.#prepare(
        "INSERT INTO onboarding_messages (session_id, workspace_id, seq, role, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      ).run(message.sessionId, message.workspaceId, next, message.role, JSON.stringify(message.content), message.createdAt);
      return next;
    })();
  }

  /** The conversation in order; a withdrawn message (`withdrawOnboardingMessages`) is not listed. */
  listOnboardingMessages(workspaceId: string, sessionId: string): StoredOnboardingMessage[] {
    const rows = this.#prepare(
      "SELECT * FROM onboarding_messages WHERE workspace_id = ? AND session_id = ? AND json_extract(content_json, '$.withdrawn') IS NULL ORDER BY seq"
    ).all(workspaceId, sessionId) as Array<Record<string, string | number>>;
    return rows.map((row) => ({ sessionId: String(row.session_id), workspaceId: String(row.workspace_id),
      seq: Number(row.seq), role: row.role as StoredOnboardingMessage["role"],
      content: JSON.parse(String(row.content_json)), createdAt: String(row.created_at) }));
  }

  /**
   * The person's 「撤回」 of the end of an interview (2026-11-29): every message from `fromSeq` on loses its words and stays only as a
   * numbered placeholder (`{"withdrawn":true}`) that no reader lists. The row is kept so its number stays spent: `appendOnboardingMessage`
   * takes MAX(seq)+1, and a deleted tail would hand the next message a number a reply id (`reply-N`), an evidence source (`<session>#<seq>`)
   * or a question key (`iq:<session>:<seq>:…`) already used. The replies' sentences are retired and blanked as a removed file's are, and no
   * fact points at them any more. `toSeq` stops before the end (one note of the extraction's notes, the helper's 「撤回」). Returns the
   * messages as they were and the retired sentence ids.
   */
  withdrawOnboardingMessages(workspaceId: string, sessionId: string, fromSeq: number, at: string, toSeq = Number.MAX_SAFE_INTEGER): { messages: StoredOnboardingMessage[]; sentences: number[] } {
    return this.#db.transaction(() => {
      const messages = this.listOnboardingMessages(workspaceId, sessionId).filter((message) => message.seq >= fromSeq && message.seq <= toSeq);
      if (!messages.length) return { messages, sentences: [] };
      this.#prepare("UPDATE onboarding_messages SET content_json = ? WHERE workspace_id = ? AND session_id = ? AND seq >= ? AND seq <= ? AND json_extract(content_json, '$.withdrawn') IS NULL")
        .run(JSON.stringify({ withdrawn: true, at }), workspaceId, sessionId, fromSeq, toSeq);
      const sources = messages.filter((message) => message.role === "user").map((message) => `${sessionId}#${message.seq}`);
      const sentences = sources.length ? (this.#prepare(`SELECT id FROM evidence_sentences WHERE workspace_id = ? AND source_kind = 'reply' AND source_id IN (${sources.map(() => "?").join(",")})`)
        .all(workspaceId, ...sources) as Array<{ id: number }>).map((row) => row.id) : [];
      if (sentences.length) {
        const gone = new Set(sentences);
        this.#prepare(`UPDATE evidence_sentences SET retired = 1, text = '' WHERE workspace_id = ? AND source_kind = 'reply' AND source_id IN (${sources.map(() => "?").join(",")})`)
          .run(workspaceId, ...sources);
        const facts = this.#prepare("SELECT identity_id, project_id, slot, source_sentences FROM profile_facts WHERE workspace_id = ? AND source_sentences <> '[]'")
          .all(workspaceId) as Array<{ identity_id: string; project_id: string; slot: string; source_sentences: string }>;
        for (const fact of facts) {
          const ids = sentenceIds(fact.source_sentences);
          if (ids.some((id) => gone.has(id))) this.setProfileFactSentences(workspaceId,
            { identityId: fact.identity_id, projectId: fact.project_id, slot: fact.slot }, ids.filter((id) => !gone.has(id)));
        }
      }
      return { messages, sentences };
    }).immediate();
  }

  /**
   * One value per (identity, project, slot), last write wins. A fact the person confirmed is never
   * downgraded back to `inferred` by a later guess: confirming is a human act and inferring is not.
   */
  upsertProfileFact(fact: StoredProfileFact): void {
    this.#prepare(`
      INSERT INTO profile_facts (workspace_id, identity_id, project_id, slot, value, status, source_ref, source_quote, source_sentences, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, identity_id, project_id, slot) DO UPDATE SET
        value = CASE WHEN profile_facts.status = 'confirmed' AND excluded.status = 'inferred'
          THEN profile_facts.value ELSE excluded.value END,
        status = CASE WHEN profile_facts.status = 'confirmed' THEN 'confirmed' ELSE excluded.status END,
        source_ref = CASE WHEN profile_facts.status = 'confirmed' AND excluded.status = 'inferred'
          THEN profile_facts.source_ref ELSE excluded.source_ref END,
        source_quote = CASE WHEN profile_facts.status = 'confirmed' AND excluded.status = 'inferred'
          THEN profile_facts.source_quote ELSE excluded.source_quote END,
        source_sentences = CASE WHEN profile_facts.status = 'confirmed' AND excluded.status = 'inferred'
          THEN profile_facts.source_sentences ELSE excluded.source_sentences END,
        updated_at = excluded.updated_at
    `).run(fact.workspaceId, fact.identityId, fact.projectId, fact.slot, fact.value, fact.status,
      fact.sourceRef, fact.sourceQuote, JSON.stringify(fact.sourceSentences ?? []), fact.updatedAt);
  }

  /** Gives a fact its sentences without touching anything else (facts written before numbered evidence). */
  setProfileFactSentences(workspaceId: string, key: { identityId: string; projectId: string; slot: string }, ids: number[]): void {
    this.#prepare("UPDATE profile_facts SET source_sentences = ? WHERE workspace_id = ? AND identity_id = ? AND project_id = ? AND slot = ?")
      .run(JSON.stringify(ids), workspaceId, key.identityId, key.projectId, key.slot);
  }

  /**
   * The numbered sentences of one reply or file, cut on first use and kept: ids are per workspace, given once, and never move, so a
   * citation stored today means the same words next year. When the source's text changed (a file read again), its old sentences are
   * retired, never renumbered or deleted, and the new text gets new ids.
   */
  ensureEvidence(workspaceId: string, sourceKind: StoredSentence["sourceKind"], sourceId: string, text: string): StoredSentence[] {
    const hash = createHash("sha256").update(text).digest("hex").slice(0, 32);
    return this.#db.transaction(() => {
      const current = this.#prepare("SELECT source_hash FROM evidence_sentences WHERE workspace_id = ? AND source_kind = ? AND source_id = ? AND retired = 0 LIMIT 1")
        .get(workspaceId, sourceKind, sourceId) as { source_hash: string } | undefined;
      if (current?.source_hash === hash) return this.sentencesOf(workspaceId, sourceKind, sourceId);
      if (current) this.#prepare("UPDATE evidence_sentences SET retired = 1 WHERE workspace_id = ? AND source_kind = ? AND source_id = ?")
        .run(workspaceId, sourceKind, sourceId);
      const segments = segmentText(text);
      // Reserve the whole run of ids at once: never one a removed file's sentence held.
      const first = this.#nextNumber(workspaceId, "evidence_sentences.id", "SELECT MAX(id) AS n FROM evidence_sentences WHERE workspace_id = ?");
      if (segments.length > 1) this.#prepare("UPDATE workspace_counters SET value = ? WHERE workspace_id = ? AND name = ?")
        .run(first + segments.length - 1, workspaceId, "evidence_sentences.id");
      const next = first;
      const insert = this.#prepare(`INSERT INTO evidence_sentences (workspace_id, id, source_kind, source_id, source_hash, ord, start_at, end_at, text, segmenter, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const at = new Date().toISOString();
      segments.forEach((segment, ord) => insert.run(workspaceId, next + ord, sourceKind, sourceId, hash, ord, segment.start, segment.end,
        segment.text, SEGMENTER_VERSION, at));
      return this.sentencesOf(workspaceId, sourceKind, sourceId);
    }).immediate();
  }

  /** The current (not retired) sentences of one source, in order. */
  sentencesOf(workspaceId: string, sourceKind: StoredSentence["sourceKind"], sourceId: string): StoredSentence[] {
    return (this.#prepare("SELECT * FROM evidence_sentences WHERE workspace_id = ? AND source_kind = ? AND source_id = ? AND retired = 0 ORDER BY ord")
      .all(workspaceId, sourceKind, sourceId) as Array<Record<string, string | number>>).map(sentenceRow);
  }

  /** Sentences by id, retired ones included (a stored citation still reads the words it was made on). */
  sentencesById(workspaceId: string, ids: number[]): StoredSentence[] {
    if (!ids.length) return [];
    return (this.#prepare(`SELECT * FROM evidence_sentences WHERE workspace_id = ? AND id IN (${ids.map(() => "?").join(",")}) ORDER BY id`)
      .all(workspaceId, ...ids) as Array<Record<string, string | number>>).map(sentenceRow);
  }

  /**
   * `order: "recorded"` lists them in the order each was first written (the row id, which an update keeps): a prompt that shows the facts
   * then changes only where one was added or changed, not from the top (the extraction's prompt cache, 2026-11-28).
   */
  listProfileFacts(workspaceId: string, options: { identityId?: string; projectId?: string; order?: "recorded" } = {}): StoredProfileFact[] {
    const rows = this.#cachedAll<Record<string, string>>(`SELECT * FROM profile_facts WHERE workspace_id = ? ORDER BY ${options.order === "recorded" ? "rowid" : "identity_id, project_id, slot"}`, [workspaceId]);
    return rows.filter((row) => (!options.identityId || row.identity_id === options.identityId)
      && (options.projectId === undefined || row.project_id === options.projectId))
      .map((row) => ({ workspaceId: row.workspace_id!, identityId: row.identity_id!, projectId: row.project_id ?? "",
        slot: row.slot!, value: row.value!, status: row.status as StoredProfileFact["status"],
        sourceRef: row.source_ref!, sourceQuote: row.source_quote ?? "", updatedAt: row.updated_at!,
        ...(sentenceIds(row.source_sentences).length ? { sourceSentences: sentenceIds(row.source_sentences) } : {}),
        ...(Number(row.use_count ?? 0) > 0 ? { useCount: Number(row.use_count) } : {}), ...(row.last_used_at ? { lastUsedAt: String(row.last_used_at) } : {}) }));
  }

  /** The person rejecting a fact the interview inferred (or correcting one it got wrong). */
  deleteProfileFact(workspaceId: string, identityId: string, projectId: string, slot: string): boolean {
    return this.#prepare(
      "DELETE FROM profile_facts WHERE workspace_id = ? AND identity_id = ? AND project_id = ? AND slot = ?"
    ).run(workspaceId, identityId, projectId, slot).changes > 0;
  }

  /**
   * Adds one reading to the screen-activity record: it extends the last segment when it is the same window (and not
   * long after it), and starts a new one otherwise. `intervalSeconds` is how much time one reading stands for.
   */
  recordActivityReading(input: { workspaceId: string; at: string; intervalSeconds: number; app: string; title: string; category: string; idle: boolean }): void {
    const end = new Date(Date.parse(input.at) + input.intervalSeconds * 1000).toISOString();
    const last = this.#prepare("SELECT id, end_at, app, title, category, idle FROM activity_segments WHERE workspace_id = ? ORDER BY id DESC LIMIT 1")
      .get(input.workspaceId) as { id: number; end_at: string; app: string; title: string; category: string; idle: number } | undefined;
    const sameWindow = last && last.app === input.app && last.title === input.title && last.category === input.category && Boolean(last.idle) === input.idle;
    // A reading that arrives more than two intervals after the last one is a gap (asleep, worker off), not a continuation.
    const close = last && Date.parse(input.at) - Date.parse(last.end_at) <= input.intervalSeconds * 2000;
    if (sameWindow && close && Date.parse(end) > Date.parse(last.end_at)) {
      this.#prepare("UPDATE activity_segments SET end_at = ? WHERE id = ?").run(end, last.id);
      return;
    }
    this.#prepare("INSERT INTO activity_segments (workspace_id, start_at, end_at, app, title, category, idle) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(input.workspaceId, input.at, end, input.app, input.title, input.category, input.idle ? 1 : 0);
  }

  /**
   * A linked device's segments (docs/device-mode.md): everything from `sinceIso` on is replaced by what the device sent. They arrive with
   * no title at all — the column is written empty here, whatever the caller has — and `app` is the device's opaque token, not a name.
   */
  replaceDeviceActivitySegments(workspaceId: string, sinceIso: string, segments: Array<{ start: string; end: string; app: string; category: string; idle: boolean }>): number {
    return this.#db.transaction(() => {
      this.#prepare("DELETE FROM activity_segments WHERE workspace_id = ? AND start_at >= ?").run(workspaceId, sinceIso);
      const insert = this.#prepare("INSERT INTO activity_segments (workspace_id, start_at, end_at, app, title, category, idle) VALUES (?, ?, ?, ?, '', ?, ?)");
      let written = 0;
      for (const segment of segments) if (segment.start >= sinceIso) { insert.run(workspaceId, segment.start, segment.end, segment.app, segment.category, segment.idle ? 1 : 0); written += 1; }
      return written;
    }).immediate();
  }

  /**
   * A linked device's segments with their titles (2026-11-24, masked on the device): one row per workspace, start and app — a segment
   * sent again (it grew, or the send was retried) updates that row instead of adding one. A segment whose end is before `titlesBefore`
   * keeps no title, so a late resend cannot bring back what retention blanked.
   */
  upsertDeviceActivitySegments(workspaceId: string, segments: Array<{ start: string; end: string; app: string; category: string; idle: boolean; title?: string }>,
    titlesBefore: string): number {
    return this.#db.transaction(() => {
      const find = this.#prepare("SELECT id FROM activity_segments WHERE workspace_id = ? AND start_at = ? AND app = ? ORDER BY id LIMIT 1");
      const update = this.#prepare("UPDATE activity_segments SET end_at = ?, title = ?, category = ?, idle = ? WHERE id = ?");
      const insert = this.#prepare("INSERT INTO activity_segments (workspace_id, start_at, end_at, app, title, category, idle) VALUES (?, ?, ?, ?, ?, ?, ?)");
      let written = 0;
      for (const segment of segments) {
        const title = segment.idle || segment.end < titlesBefore ? "" : segment.title ?? "";
        const row = find.get(workspaceId, segment.start, segment.app) as { id: number } | undefined;
        if (row) update.run(segment.end, title, segment.category, segment.idle ? 1 : 0, row.id);
        else insert.run(workspaceId, segment.start, segment.end, segment.app, title, segment.category, segment.idle ? 1 : 0);
        written += 1;
      }
      return written;
    }).immediate();
  }

  /** Every segment of a workspace goes (a device's detail consent turned off). */
  deleteActivitySegments(workspaceId: string): number {
    return Number(this.#prepare("DELETE FROM activity_segments WHERE workspace_id = ?").run(workspaceId).changes);
  }

  /** Segments that ended after `sinceIso`, without their titles. */
  listActivitySegments(workspaceId: string, sinceIso: string): StoredActivitySegment[] {
    const rows = this.#prepare("SELECT start_at, end_at, app, category, idle FROM activity_segments WHERE workspace_id = ? AND end_at >= ? ORDER BY start_at")
      .all(workspaceId, sinceIso) as Array<{ start_at: string; end_at: string; app: string; category: string; idle: number }>;
    return rows.map((row) => ({ workspaceId, start: row.start_at, end: row.end_at, app: row.app, category: row.category, idle: Boolean(row.idle) }));
  }

  /** The newest entries with their titles, for the one screen that shows the person what is kept. */
  recentActivityEntries(workspaceId: string, limit: number): RecentActivityEntry[] {
    const rows = this.#prepare("SELECT start_at, end_at, app, title, category, idle FROM activity_segments WHERE workspace_id = ? ORDER BY id DESC LIMIT ?")
      .all(workspaceId, limit) as Array<{ start_at: string; end_at: string; app: string; title: string; category: string; idle: number }>;
    return rows.map((row) => ({ workspaceId, start: row.start_at, end: row.end_at, app: row.app, title: row.title, category: row.category, idle: Boolean(row.idle) }));
  }

  /**
   * Entries with their titles since an instant, oldest first, for the worker's 拟计时 pass only (`apps/worker/src/time-drafts.ts`): the
   * titles of stretches no rule or block placed go to the attribution model (the owner's decision of 2026-11-11).
   */
  activityEntriesSince(workspaceId: string, sinceIso: string): RecentActivityEntry[] {
    const rows = this.#prepare("SELECT start_at, end_at, app, title, category, idle FROM activity_segments WHERE workspace_id = ? AND end_at > ? ORDER BY start_at, id")
      .all(workspaceId, sinceIso) as Array<{ start_at: string; end_at: string; app: string; title: string; category: string; idle: number }>;
    return rows.map((row) => ({ workspaceId, start: row.start_at, end: row.end_at, app: row.app, title: row.title, category: row.category, idle: Boolean(row.idle) }));
  }

  /**
   * Retention: titles older than `titlesBefore` are blanked (the minutes, app and category stay), and rows older than
   * `rowsBefore` are deleted. Returns how many titles were blanked and rows deleted.
   */
  pruneActivity(workspaceId: string, titlesBefore: string, rowsBefore: string): { blanked: number; deleted: number } {
    const blanked = this.#prepare("UPDATE activity_segments SET title = '' WHERE workspace_id = ? AND end_at < ? AND title <> ''").run(workspaceId, titlesBefore).changes;
    const deleted = this.#prepare("DELETE FROM activity_segments WHERE workspace_id = ? AND end_at < ?").run(workspaceId, rowsBefore).changes;
    return { blanked: Number(blanked), deleted: Number(deleted) };
  }

  /** Blanks every stored title, whatever its age. */
  clearActivityTitles(workspaceId: string): number {
    return Number(this.#prepare("UPDATE activity_segments SET title = '' WHERE workspace_id = ? AND title <> ''").run(workspaceId).changes);
  }

  saveModelUsage(usage: StoredModelUsage): void {
    this.#prepare(`
      INSERT INTO model_usage (workspace_id, skill, tier, model, effort, spend_mode, thread_id, ok, error_code, repairs, turns,
        input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, total_tokens, duration_ms, at, purpose)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(usage.workspaceId, usage.skill, usage.tier, usage.model, usage.effort, usage.spendMode, usage.threadId, usage.ok ? 1 : 0,
      usage.errorCode, usage.repairs, usage.turns, usage.inputTokens, usage.cachedInputTokens, usage.outputTokens, usage.reasoningTokens,
      usage.totalTokens, usage.durationMs, usage.at, usage.purpose ?? "");
  }

  /**
   * Token sums since `sinceIso` per purpose and model: what the weighted cost of a span is computed from (weights and prices are linear,
   * so sums are enough; `runCost` in core applies them). The quota saver reads the person's week with it.
   */
  modelUsageByPurpose(workspaceId: string, sinceIso: string): Array<{ purpose: string; model: string; runs: number; inputTokens: number; cachedInputTokens: number; outputTokens: number }> {
    return (this.#prepare(`
      SELECT purpose, model, COUNT(*) AS runs, SUM(input_tokens) AS input_tokens, SUM(cached_input_tokens) AS cached_input_tokens, SUM(output_tokens) AS output_tokens
      FROM model_usage WHERE workspace_id = ? AND at >= ? GROUP BY purpose, model
    `).all(workspaceId, sinceIso) as Array<Record<string, string | number>>).map((row) => ({ purpose: String(row.purpose), model: String(row.model),
      runs: Number(row.runs), inputTokens: Number(row.input_tokens), cachedInputTokens: Number(row.cached_input_tokens), outputTokens: Number(row.output_tokens) }));
  }

  /** Per Skill and model since `sinceIso`, biggest spender first. */
  /**
   * Records one thing learned about how the person works. `refId` makes a repeated signal (the same task's estimate changed twice)
   * replace its earlier entry instead of piling up.
   */
  addPreference(entry: Omit<StoredPreference, "id" | "createdAt" | "deletedAt"> & { createdAt?: string }): StoredPreference {
    const createdAt = entry.createdAt ?? new Date().toISOString();
    const existing = entry.refId ? this.#prepare("SELECT id FROM preference_entries WHERE workspace_id = ? AND source = ? AND ref_id = ? AND deleted_at IS NULL")
      .get(entry.workspaceId, entry.source, entry.refId) as { id: string } | undefined : undefined;
    const id = existing?.id ?? `pref-${randomUUID()}`;
    // A signal given again is live again, whatever lapsed before.
    this.#prepare(`INSERT INTO preference_entries (workspace_id, id, source, scope, text, weight, ref_id, created_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL) ON CONFLICT(workspace_id, id) DO UPDATE SET scope = excluded.scope, text = excluded.text,
      weight = excluded.weight, created_at = excluded.created_at, invalidated_at = NULL`)
      .run(entry.workspaceId, id, entry.source, entry.scope, entry.text.slice(0, 500), entry.weight, entry.refId, createdAt);
    return { ...entry, id, createdAt, deletedAt: null };
  }

  /**
   * The live preferences a model is given: those for one of `scopes` or for everything, at most `limit` — what the person stated (or kept)
   * first, then the most used, the most recently used, the weightiest, the newest (decided 2026-10-21). Every analysis, step plan and
   * milestone design reads them through here; a lapsed one is left out.
   */
  preferenceEntries(workspaceId: string, scopes: string[], limit = 20): StoredPreference[] {
    const wanted = new Set([...scopes, "all"]);
    const stated = (entry: StoredPreference) => Number(Boolean(entry.confirmedAt) || STATED_PREFERENCE_SOURCES.has(entry.source));
    return this.listPreferences(workspaceId).filter((entry) => wanted.has(entry.scope) || scopes.some((scope) => entry.scope.startsWith(`${scope}:`)))
      .sort((a, b) => stated(b) - stated(a) || (b.useCount ?? 0) - (a.useCount ?? 0) || (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? "")
        || b.weight - a.weight || b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
  }

  /** `preferenceEntries` as the lines a model is given. */
  preferenceLines(workspaceId: string, scopes: string[], limit = 20): string[] {
    return this.preferenceEntries(workspaceId, scopes, limit).map((entry) => entry.text);
  }

  /** `includeInvalidated`: lapsed entries too (Settings lists them to restore). */
  listPreferences(workspaceId: string, options: { includeDeleted?: boolean; includeInvalidated?: boolean } = {}): StoredPreference[] {
    const rows = this.#prepare(`SELECT * FROM preference_entries WHERE workspace_id = ?${options.includeDeleted ? "" : " AND deleted_at IS NULL"}${
      options.includeInvalidated ? "" : " AND invalidated_at IS NULL"} ORDER BY created_at DESC`)
      .all(workspaceId) as Array<Record<string, string | number | null>>;
    return rows.map((row) => ({ workspaceId, id: String(row.id), source: String(row.source) as StoredPreference["source"], scope: String(row.scope),
      text: String(row.text), weight: Number(row.weight), refId: String(row.ref_id ?? ""), createdAt: String(row.created_at),
      deletedAt: row.deleted_at === null ? null : String(row.deleted_at),
      ...(Number(row.use_count ?? 0) > 0 ? { useCount: Number(row.use_count) } : {}), ...(row.last_used_at ? { lastUsedAt: String(row.last_used_at) } : {}),
      ...(row.invalidated_at ? { invalidatedAt: String(row.invalidated_at) } : {}), ...(row.confirmed_at ? { confirmedAt: String(row.confirmed_at) } : {}) }));
  }

  /** The person keeping a lapsed preference: live again and confirmed, so it never lapses again. */
  restorePreference(workspaceId: string, id: string, at = new Date().toISOString()): boolean {
    return this.#prepare(`UPDATE preference_entries SET invalidated_at = NULL, confirmed_at = ? WHERE workspace_id = ? AND id = ?
      AND deleted_at IS NULL AND invalidated_at IS NOT NULL`).run(at, workspaceId, id).changes > 0;
  }

  /**
   * Keeps one lesson. A rule offers the same `source` + `sourceRef` every day it runs, so a lesson is written once — a lapsed one is not
   * written again; `inserted` says whether this call added it.
   */
  saveLesson(input: Omit<StoredLesson, "id" | "useCount" | "lastUsedAt" | "invalidatedAt" | "createdAt"> & { createdAt?: string }): { inserted: boolean; id: string } {
    const id = `lesson-${randomUUID()}`;
    const inserted = this.#prepare(`INSERT OR IGNORE INTO run_lessons (workspace_id, id, line_id, archetype_id, kind, text, source, source_ref, keywords, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(input.workspaceId, id, input.lineId || null, input.archetypeId || null, input.kind,
      input.text.trim().slice(0, 300), input.source, input.sourceRef, input.keywords.slice(0, 300), input.createdAt ?? new Date().toISOString()).changes > 0;
    if (inserted) return { inserted, id };
    const row = this.#prepare("SELECT id FROM run_lessons WHERE workspace_id = ? AND source = ? AND source_ref = ?")
      .get(input.workspaceId, input.source, input.sourceRef) as { id: string };
    return { inserted, id: row.id };
  }

  listLessons(workspaceId: string, options: { includeInvalidated?: boolean } = {}): StoredLesson[] {
    const rows = this.#prepare(`SELECT * FROM run_lessons WHERE workspace_id = ?${options.includeInvalidated ? "" : " AND invalidated_at IS NULL"} ORDER BY created_at, rowid`)
      .all(workspaceId) as Array<Record<string, string | number | null>>;
    return rows.map((row) => ({ workspaceId, id: String(row.id), lineId: row.line_id === null ? null : String(row.line_id),
      archetypeId: row.archetype_id === null ? null : String(row.archetype_id), kind: String(row.kind) as StoredLesson["kind"], text: String(row.text),
      source: String(row.source), sourceRef: String(row.source_ref), keywords: String(row.keywords), createdAt: String(row.created_at),
      useCount: Number(row.use_count), lastUsedAt: row.last_used_at === null ? null : String(row.last_used_at),
      invalidatedAt: row.invalidated_at === null ? null : String(row.invalidated_at) }));
  }

  /** What an answer that took effect cited (`usedRefs`): each counted once more, used now. Returns how many rows moved. */
  markUsed(workspaceId: string, refs: UsedRef[], at = new Date().toISOString()): number {
    const fact = this.#prepare("UPDATE profile_facts SET use_count = use_count + 1, last_used_at = ? WHERE workspace_id = ? AND identity_id = ? AND project_id = ? AND slot = ?");
    const pref = this.#prepare("UPDATE preference_entries SET use_count = use_count + 1, last_used_at = ? WHERE workspace_id = ? AND id = ?");
    const lesson = this.#prepare("UPDATE run_lessons SET use_count = use_count + 1, last_used_at = ? WHERE workspace_id = ? AND id = ?");
    return this.#db.transaction(() => refs.reduce((sum, ref) => sum + (ref.kind === "fact" ? fact.run(at, workspaceId, ref.identityId, ref.projectId, ref.slot)
      : ref.kind === "pref" ? pref.run(at, workspaceId, ref.id) : lesson.run(at, workspaceId, ref.id)).changes, 0))();
  }

  /**
   * What lapses unused (decided 2026-10-21; no model call): a preference read off an edit (estimate, importance, postponing) not cited for
   * 30 days, unless the person kept it; a lesson not cited for 60. Neither is deleted: Settings lists a lapsed preference to restore.
   */
  expireUnused(workspaceId: string, now = new Date()): { preferences: number; lessons: number } {
    const at = now.toISOString();
    const before = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
    const sources = [...LAPSING_PREFERENCE_SOURCES];
    const preferences = this.#prepare(`UPDATE preference_entries SET invalidated_at = ? WHERE workspace_id = ? AND deleted_at IS NULL
      AND invalidated_at IS NULL AND confirmed_at IS NULL AND source IN (${sources.map(() => "?").join(", ")}) AND COALESCE(last_used_at, created_at) < ?`)
      .run(at, workspaceId, ...sources, before(PREFERENCE_LAPSE_DAYS)).changes;
    const lessons = this.#prepare("UPDATE run_lessons SET invalidated_at = ? WHERE workspace_id = ? AND invalidated_at IS NULL AND COALESCE(last_used_at, created_at) < ?")
      .run(at, workspaceId, before(LESSON_LAPSE_DAYS)).changes;
    return { preferences, lessons };
  }

  saveLearnedArchetype(workspaceId: string, archetype: { id: string; label: string } & Record<string, unknown>, basis: unknown, at = new Date().toISOString()): void {
    this.#prepare(`INSERT INTO learned_archetypes (workspace_id, id, label, archetype_json, basis_json, created_at, retired_at) VALUES (?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(workspace_id, id) DO UPDATE SET label = excluded.label, archetype_json = excluded.archetype_json, basis_json = excluded.basis_json, retired_at = NULL`)
      .run(workspaceId, archetype.id, archetype.label, JSON.stringify(archetype), JSON.stringify(basis ?? {}), at);
  }

  listLearnedArchetypes(workspaceId: string, options: { includeRetired?: boolean } = {}): Array<{ id: string; label: string; archetype: unknown; basis: unknown; createdAt: string; retiredAt: string | null }> {
    const rows = this.#prepare(`SELECT * FROM learned_archetypes WHERE workspace_id = ?${options.includeRetired ? "" : " AND retired_at IS NULL"} ORDER BY created_at`)
      .all(workspaceId) as Array<Record<string, string | null>>;
    return rows.map((row) => ({ id: String(row.id), label: String(row.label), archetype: JSON.parse(String(row.archetype_json)),
      basis: JSON.parse(String(row.basis_json ?? "{}")), createdAt: String(row.created_at), retiredAt: row.retired_at ?? null }));
  }

  retireLearnedArchetype(workspaceId: string, id: string, at = new Date().toISOString()): boolean {
    return this.#prepare("UPDATE learned_archetypes SET retired_at = ? WHERE workspace_id = ? AND id = ? AND retired_at IS NULL").run(at, workspaceId, id).changes > 0;
  }

  /** Undoing a removal (the operation's 撤销): the entry reaches the models again. */
  undeletePreference(workspaceId: string, id: string): boolean {
    return this.#prepare("UPDATE preference_entries SET deleted_at = NULL WHERE workspace_id = ? AND id = ? AND deleted_at IS NOT NULL").run(workspaceId, id).changes > 0;
  }

  /** The person removing something the system learned: it stops reaching any model, and stays on record as removed. */
  deletePreference(workspaceId: string, id: string, at = new Date().toISOString()): boolean {
    return this.#prepare("UPDATE preference_entries SET deleted_at = ? WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL").run(at, workspaceId, id).changes > 0;
  }

  /** Tokens and runs per UTC day since `sinceIso`, oldest first: the settings page's seven-day trend. */
  dailyModelUsage(workspaceId: string, sinceIso: string): Array<{ day: string; runs: number; totalTokens: number }> {
    const rows = this.#prepare(`
      SELECT substr(at, 1, 10) AS day, COUNT(*) AS runs, SUM(total_tokens) AS total_tokens
      FROM model_usage WHERE workspace_id = ? AND at >= ? GROUP BY day ORDER BY day
    `).all(workspaceId, sinceIso) as Array<{ day: string; runs: number; total_tokens: number }>;
    return rows.map((row) => ({ day: row.day, runs: Number(row.runs), totalTokens: Number(row.total_tokens) }));
  }

  /** Runs that ended in failure since `sinceIso`, per Skill and code (a lesson's rule reads repeats). */
  failedModelRuns(workspaceId: string, sinceIso: string): Array<{ skill: string; errorCode: string; runs: number; lastAt: string }> {
    return (this.#prepare(`SELECT skill, error_code, COUNT(*) AS runs, MAX(at) AS last_at FROM model_usage WHERE workspace_id = ? AND at >= ? AND ok = 0
      AND error_code <> '' GROUP BY skill, error_code ORDER BY runs DESC`).all(workspaceId, sinceIso) as Array<{ skill: string; error_code: string; runs: number; last_at: string }>)
      .map((row) => ({ skill: row.skill, errorCode: row.error_code, runs: Number(row.runs), lastAt: row.last_at }));
  }

  /** The workspace each Codex thread ran for, from `model_usage` (importing Codex's memories into the right account). */
  threadWorkspaces(threadIds: string[]): Map<string, string> {
    const out = new Map<string, string>();
    const query = this.#prepare("SELECT workspace_id FROM model_usage WHERE thread_id = ? GROUP BY workspace_id");
    for (const threadId of new Set(threadIds)) {
      const rows = query.all(threadId) as Array<{ workspace_id: string }>;
      // A thread seen under two workspaces cannot be placed; it is skipped rather than given to either.
      if (rows.length === 1) out.set(threadId, rows[0]!.workspace_id);
    }
    return out;
  }

  /** Finished work whose observed minutes passed `ratio` × the analysis's cautious (p85) estimate. */
  durationOverruns(workspaceId: string, ratio: number): Array<{ workOrderId: string; observedMinutes: number; p85Minutes: number; observedAt: string }> {
    return (this.#prepare(`SELECT work_order_id, observed_minutes, COALESCE(llm_p85_minutes, baseline_p85_minutes) AS p85, observed_at FROM duration_observations
      WHERE workspace_id = ? AND censored = 0 AND COALESCE(llm_p85_minutes, baseline_p85_minutes) > 0
        AND observed_minutes > ? * COALESCE(llm_p85_minutes, baseline_p85_minutes)`).all(workspaceId, ratio) as Array<Record<string, string | number>>)
      .map((row) => ({ workOrderId: String(row.work_order_id), observedMinutes: Number(row.observed_minutes), p85Minutes: Number(row.p85), observedAt: String(row.observed_at) }));
  }

  /** Each Skill's latest run: when, and whether it ended well (the background tasks page). */
  lastModelRuns(workspaceId: string): Array<{ skill: string; at: string; ok: boolean }> {
    return (this.#prepare(`SELECT skill, at, ok FROM model_usage m WHERE workspace_id = ? AND at = (SELECT MAX(at) FROM model_usage x WHERE x.workspace_id = m.workspace_id AND x.skill = m.skill)`)
      .all(workspaceId) as Array<{ skill: string; at: string; ok: number }>).map((row) => ({ skill: row.skill, at: row.at, ok: row.ok === 1 }));
  }

  summarizeModelUsage(workspaceId: string, sinceIso: string): ModelUsageSummary[] {
    const rows = this.#prepare(`
      SELECT skill, model, COUNT(*) AS runs, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS failed, SUM(repairs) AS repairs,
        SUM(input_tokens) AS input_tokens, SUM(cached_input_tokens) AS cached_input_tokens, SUM(output_tokens) AS output_tokens, SUM(reasoning_tokens) AS reasoning_tokens,
        SUM(total_tokens) AS total_tokens, AVG(duration_ms) AS avg_ms, MAX(duration_ms) AS max_ms
      FROM model_usage WHERE workspace_id = ? AND at >= ? GROUP BY skill, model ORDER BY total_tokens DESC, runs DESC
    `).all(workspaceId, sinceIso) as Array<Record<string, number | string>>;
    return rows.map((row) => ({ skill: String(row.skill), model: String(row.model), runs: Number(row.runs), failed: Number(row.failed),
      repairs: Number(row.repairs), inputTokens: Number(row.input_tokens), cachedInputTokens: Number(row.cached_input_tokens), outputTokens: Number(row.output_tokens),
      reasoningTokens: Number(row.reasoning_tokens), totalTokens: Number(row.total_tokens), averageSeconds: Math.round(Number(row.avg_ms) / 100) / 10, longestSeconds: Math.round(Number(row.max_ms) / 100) / 10 }));
  }

  /**
   * What an installed copy's usage sender reads (`apps/worker/src/telemetry.ts`), each strictly after its own cursor: ledger events
   * by rowid, model runs by id, interview replies by time. Rows, not meaning: the sender keeps only what
   * `packages/core/src/telemetry.ts` whitelists, and an interview reply contributes its number and the stage it answered, never its text.
   */
  telemetrySince(workspaceId: string, cursor: { eventRow: number; usageId: number; roundAt: string }, limit = 500): {
    events: Array<{ row: number; type: string; entityId: string; payload: unknown; createdAt: string }>;
    usage: Array<{ id: number; skill: string; ok: boolean; code: string; repairs: number; ms: number; input: number; cached: number; output: number; at: string }>;
    rounds: Array<{ seq: number; createdAt: string; stage?: string }>;
  } {
    const events = (this.#prepare("SELECT rowid AS row, type, entity_id, payload_json, created_at FROM events WHERE workspace_id = ? AND rowid > ? ORDER BY rowid LIMIT ?")
      .all(workspaceId, cursor.eventRow, limit) as Array<{ row: number; type: string; entity_id: string; payload_json: string; created_at: string }>)
      .map((row) => ({ row: Number(row.row), type: row.type, entityId: row.entity_id, createdAt: row.created_at,
        payload: (() => { try { return JSON.parse(row.payload_json) as unknown; } catch { return {}; } })() }));
    const usage = (this.#prepare(`SELECT id, skill, ok, error_code, repairs, duration_ms, input_tokens, cached_input_tokens, output_tokens, at
      FROM model_usage WHERE workspace_id = ? AND id > ? ORDER BY id LIMIT ?`).all(workspaceId, cursor.usageId, limit) as Array<Record<string, string | number>>)
      .map((row) => ({ id: Number(row.id), skill: String(row.skill), ok: Number(row.ok) === 1, code: String(row.error_code), repairs: Number(row.repairs),
        ms: Number(row.duration_ms), input: Number(row.input_tokens), cached: Number(row.cached_input_tokens), output: Number(row.output_tokens), at: String(row.at) }));
    const rounds = (this.#prepare(`SELECT user.seq AS seq, user.created_at AS created_at,
        (SELECT content_json FROM onboarding_messages a WHERE a.workspace_id = user.workspace_id AND a.session_id = user.session_id
          AND a.role = 'assistant' AND a.seq < user.seq ORDER BY a.seq DESC LIMIT 1) AS asked
      FROM onboarding_messages user WHERE user.workspace_id = ? AND user.role = 'user' AND user.created_at > ? ORDER BY user.created_at LIMIT ?`)
      .all(workspaceId, cursor.roundAt, limit) as Array<{ seq: number; created_at: string; asked: string | null }>)
      .map((row) => {
        let stage: unknown;
        try { stage = (JSON.parse(row.asked ?? "{}") as { stage?: unknown }).stage; } catch { /* no stage */ }
        return { seq: Number(row.seq), createdAt: row.created_at, ...(typeof stage === "string" ? { stage } : {}) };
      });
    return { events, usage, rounds };
  }

  saveMilestoneAnchor(anchor: StoredMilestoneAnchor): void {
    // A save that does not mention the artifact references (an edited date from the input box) keeps the stored ones.
    const stored = anchor.outputs === undefined || anchor.inputs === undefined
      ? this.listMilestoneAnchors(anchor.workspaceId).find((item) => item.milestoneId === anchor.milestoneId) : undefined;
    this.#prepare(`
      INSERT INTO milestone_anchors (workspace_id, milestone_id, stage, deadline, baseline, target, stakeholders_json,
        source_fact_ids_json, depends_on_json, updated_at, outputs_json, inputs_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, milestone_id) DO UPDATE SET stage = excluded.stage, deadline = excluded.deadline,
        baseline = excluded.baseline, target = excluded.target, stakeholders_json = excluded.stakeholders_json,
        source_fact_ids_json = excluded.source_fact_ids_json, depends_on_json = excluded.depends_on_json, updated_at = excluded.updated_at,
        outputs_json = excluded.outputs_json, inputs_json = excluded.inputs_json
    `).run(anchor.workspaceId, anchor.milestoneId, anchor.stage, anchor.deadline, anchor.baseline, anchor.target,
      JSON.stringify(anchor.stakeholders), JSON.stringify(anchor.sourceFactIds), JSON.stringify(anchor.dependsOn), anchor.updatedAt,
      JSON.stringify(anchor.outputs ?? stored?.outputs ?? []), JSON.stringify(anchor.inputs ?? stored?.inputs ?? []));
  }

  saveWaitingItem(item: Omit<StoredWaitingItem, "createdAt" | "updatedAt"> & { createdAt?: string }): { inserted: boolean } {
    const now = new Date().toISOString();
    const result = this.#prepare(`
      INSERT INTO waiting_items (id, owner_id, workspace_id, title, who, expected_at, approximate, follow_up_at, state, blocks_json, source, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
    `).run(item.id, item.ownerId, item.workspaceId, item.title, item.who, item.expectedAt, item.approximate ? 1 : 0,
      item.followUpAt, item.state, JSON.stringify(item.blocks), item.source, item.createdAt ?? now, now);
    if (result.changes) this.appendEvent({ ownerId: item.ownerId, workspaceId: item.workspaceId, idempotencyKey: `waiting.created:${item.id}`,
      type: "waiting.changed", entityId: item.id, payload: { title: item.title, who: item.who, expectedAt: item.expectedAt, blocks: item.blocks, change: "created" } });
    return { inserted: result.changes > 0 };
  }

  listWaitingItems(workspaceId: string, options: { state?: StoredWaitingItem["state"] } = {}): StoredWaitingItem[] {
    const rows = this.#prepare(`SELECT * FROM waiting_items WHERE workspace_id = ?${options.state ? " AND state = ?" : ""} ORDER BY follow_up_at, id`)
      .all(...(options.state ? [workspaceId, options.state] : [workspaceId])) as Array<Record<string, string | number>>;
    return rows.map((row) => ({ id: String(row.id), ownerId: String(row.owner_id), workspaceId: String(row.workspace_id),
      title: String(row.title), who: String(row.who), expectedAt: String(row.expected_at), approximate: Number(row.approximate) === 1,
      followUpAt: String(row.follow_up_at), state: row.state as StoredWaitingItem["state"], blocks: JSON.parse(String(row.blocks_json)) as string[],
      source: row.source as StoredWaitingItem["source"], createdAt: String(row.created_at), updatedAt: String(row.updated_at) }));
  }

  /** More work held up by the same open item (a second ask turned out to be waiting for the same thing). */
  addWaitingBlocks(workspaceId: string, id: string, blocks: string[], ownerId: string): { changed: boolean } {
    return this.#db.transaction(() => {
      const item = this.listWaitingItems(workspaceId, { state: "open" }).find((row) => row.id === id);
      if (!item) throw new Error("WAITING_ITEM_NOT_OPEN");
      const added = blocks.filter((block) => !item.blocks.includes(block));
      if (!added.length) return { changed: false };
      const next = [...item.blocks, ...added];
      this.#prepare("UPDATE waiting_items SET blocks_json = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
        .run(JSON.stringify(next), new Date().toISOString(), workspaceId, id);
      this.appendEvent({ ownerId, workspaceId, idempotencyKey: `waiting.blocks_added:${id}:${next.join(",")}`, type: "waiting.changed",
        entityId: id, payload: { added, change: "blocks_added" } });
      return { changed: true };
    }).immediate();
  }

  /**
   * The person's answer to 「…到了吗？」: it arrived (the work it held up may now be scheduled), it was
   * dropped, or not yet — ask again on `followUpAt`. Each answer is its own event; answering a closed item is refused.
   */
  answerWaitingItem(workspaceId: string, id: string, answer: { kind: "arrived" } | { kind: "cancelled" } | { kind: "deferred"; followUpAt: string },
    ownerId: string): { changed: boolean } {
    return this.#db.transaction(() => {
      const item = this.listWaitingItems(workspaceId).find((row) => row.id === id);
      if (!item) throw new Error("WAITING_ITEM_NOT_FOUND");
      if (item.state !== "open") return { changed: false };
      const now = new Date().toISOString();
      if (answer.kind === "deferred") {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(answer.followUpAt)) throw new Error("WAITING_FOLLOW_UP_INVALID");
        this.#prepare("UPDATE waiting_items SET follow_up_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?").run(answer.followUpAt, now, workspaceId, id);
      } else {
        this.#prepare("UPDATE waiting_items SET state = ?, updated_at = ? WHERE workspace_id = ? AND id = ?").run(answer.kind, now, workspaceId, id);
      }
      const attempt = this.listEvents(workspaceId, { type: "waiting.changed", change: ["arrived", "cancelled", "deferred"], entityId: id }).length;
      this.appendEvent({ ownerId, workspaceId, idempotencyKey: `waiting.${answer.kind}:${id}:${attempt}`, type: "waiting.changed", entityId: id,
        payload: answer.kind === "deferred" ? { followUpAt: answer.followUpAt, change: answer.kind } : { change: answer.kind } });
      return { changed: true };
    }).immediate();
  }

  /**
   * Opens a closed waiting item again (an undo of 「到了」/「不等了」/「推迟」): back to open, with the follow-up day it had before the answer.
   * Effects the answer already had elsewhere (a re-split it triggered) are not reversed; the item simply waits again.
   */
  reopenWaitingItem(workspaceId: string, id: string, followUpAt: string, ownerId: string): { changed: boolean } {
    return this.#db.transaction(() => {
      const item = this.listWaitingItems(workspaceId).find((row) => row.id === id);
      if (!item) throw new Error("WAITING_ITEM_NOT_FOUND");
      if (item.state === "open" && item.followUpAt === followUpAt) return { changed: false };
      this.#prepare("UPDATE waiting_items SET state = 'open', follow_up_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
        .run(followUpAt, new Date().toISOString(), workspaceId, id);
      const attempt = this.listEvents(workspaceId, { type: "waiting.changed", change: "reopened", entityId: id }).length;
      this.appendEvent({ ownerId, workspaceId, idempotencyKey: `waiting.reopened:${id}:${attempt}`, type: "waiting.changed", entityId: id,
        payload: { followUpAt, change: "reopened" } });
      return { changed: true };
    }).immediate();
  }

  /**
   * Saves a task's step plan. Steps already done or skipped are kept (their ids too); the rest are replaced by the new plan, so a
   * replan after the first steps never undoes recorded progress. One event per version.
   */
  saveStepPlan(workspaceId: string, workOrderId: string, plan: StepPlanInput, ownerId: string, reason: string): StoredStepPlan {
    return this.#db.transaction(() => {
      const previous = this.getStepPlan(workspaceId, workOrderId);
      const version = (previous?.version ?? 0) + 1;
      const now = new Date().toISOString();
      const kept = (previous?.steps ?? []).filter((step) => step.status !== "planned");
      const keptIds = new Set(kept.map((step) => step.id));
      this.#prepare("DELETE FROM task_steps WHERE workspace_id = ? AND work_order_id = ? AND status = 'planned'").run(workspaceId, workOrderId);
      const rename = new Map(plan.steps.map((step, index) => [step.id, keptIds.has(step.id) ? step.id : `v${version}s${index + 1}`]));
      // A question names the step that needs its answer (`neededBy`); it follows the step's stored id.
      const questions = (plan.questions ?? []).map((question) => question.neededBy && rename.has(question.neededBy) ? { ...question, neededBy: rename.get(question.neededBy)! } : question);
      this.#prepare(`INSERT INTO task_step_plans (workspace_id, work_order_id, version, archetype_id, quantity_json, rationale, planned_at, detail_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id, work_order_id) DO UPDATE SET version = excluded.version,
        archetype_id = excluded.archetype_id, quantity_json = excluded.quantity_json, rationale = excluded.rationale, planned_at = excluded.planned_at,
        detail_json = excluded.detail_json`)
        .run(workspaceId, workOrderId, version, plan.archetypeId, JSON.stringify(plan.quantity), plan.rationale, now,
          JSON.stringify({ units: plan.units ?? [], questions, ...(plan.importance ? { importance: plan.importance } : {}),
            ...(plan.familiarity ? { familiarity: plan.familiarity } : {}), ...(plan.needs?.length ? { needs: plan.needs } : {}) }));
      // New ids continue after the kept ones so a dependency on a done step still points at it.
      const offset = kept.length;
      const insert = this.#prepare(`INSERT INTO task_steps (workspace_id, work_order_id, id, seq, role, title, deliverable, done_criterion, share,
        p25_minutes, p50_minutes, p85_minutes, depends_on_json, not_before, due_by, schedulable, executor, tick_outcome, status, progress_quarter, updated_at, detail_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', 0, ?, ?)`);
      plan.steps.forEach((step, index) => {
        if (keptIds.has(step.id)) return;
        insert.run(workspaceId, workOrderId, rename.get(step.id)!, offset + index, step.role, step.title, step.deliverable, step.doneCriterion,
          step.share, step.estimate.p25Minutes, step.estimate.p50Minutes, step.estimate.p85Minutes,
          JSON.stringify(step.dependsOn.map((dep) => rename.get(dep) ?? dep)), step.notBefore, step.dueBy, step.schedulable ? 1 : 0,
          step.executor, step.tickOutcome, now, JSON.stringify({ covers: step.covers ?? [], why: step.why ?? "", ...(step.aiAssist?.tool ? { aiAssist: step.aiAssist } : {}), ...(step.firstAction ? { firstAction: step.firstAction } : {}),
            ...(step.product ? { product: step.product } : {}), ...(step.uses?.length ? { uses: step.uses } : {}), ...(step.provides ? { provides: step.provides } : {}),
            ...(step.attends ? { attends: true } : {}), ...(step.workout ? { workout: true } : {}),
            ...(typeof step.external === "boolean" ? { external: step.external } : {}) }));
      });
      this.appendEvent({ ownerId, workspaceId, idempotencyKey: `task.steps_planned:${workOrderId}:${version}`, type: "task.changed",
        entityId: workOrderId, payload: { version, archetypeId: plan.archetypeId, steps: plan.steps.length, kept: kept.length, reason, change: "steps_planned" } });
      return this.getStepPlan(workspaceId, workOrderId)!;
    }).immediate();
  }

  getStepPlan(workspaceId: string, workOrderId: string): StoredStepPlan | undefined {
    return this.listStepPlans(workspaceId, workOrderId)[0];
  }

  listStepPlans(workspaceId: string, workOrderId?: string): StoredStepPlan[] {
    const plans = this.#cachedAll<Record<string, string | number>>(`SELECT * FROM task_step_plans WHERE workspace_id = ?${workOrderId ? " AND work_order_id = ?" : ""}`,
      workOrderId ? [workspaceId, workOrderId] : [workspaceId]);
    if (!plans.length) return [];
    const steps = this.#cachedAll<Record<string, string | number>>(`SELECT * FROM task_steps WHERE workspace_id = ?${workOrderId ? " AND work_order_id = ?" : ""} ORDER BY work_order_id, seq`,
      workOrderId ? [workspaceId, workOrderId] : [workspaceId]);
    const byOrder = new Map<string, StoredTaskStep[]>();
    for (const row of steps) {
      const list = byOrder.get(String(row.work_order_id)) ?? [];
      list.push({ id: String(row.id), workOrderId: String(row.work_order_id), seq: Number(row.seq), role: String(row.role), title: String(row.title),
        deliverable: String(row.deliverable), doneCriterion: String(row.done_criterion), share: Number(row.share),
        estimate: { p25Minutes: Number(row.p25_minutes), p50Minutes: Number(row.p50_minutes), p85Minutes: Number(row.p85_minutes) },
        dependsOn: JSON.parse(String(row.depends_on_json)) as string[], notBefore: String(row.not_before), dueBy: String(row.due_by),
        schedulable: Number(row.schedulable) === 1, executor: row.executor as StoredTaskStep["executor"], tickOutcome: String(row.tick_outcome),
        status: row.status as StoredTaskStep["status"], progressQuarter: Number(row.progress_quarter), updatedAt: String(row.updated_at),
        ...(JSON.parse(String(row.detail_json ?? "{}")) as Pick<StoredTaskStep, "covers" | "why" | "aiAssist" | "firstAction" | "product" | "uses" | "provides" | "attends" | "workout" | "external">) });
      byOrder.set(String(row.work_order_id), list);
    }
    return plans.map((row) => ({ workOrderId: String(row.work_order_id), version: Number(row.version), archetypeId: String(row.archetype_id),
      quantity: JSON.parse(String(row.quantity_json)) as StoredStepPlan["quantity"], rationale: String(row.rationale),
      plannedAt: String(row.planned_at),
      ...(() => { const detail = JSON.parse(String(row.detail_json ?? "{}")) as Partial<Pick<StoredStepPlan, "units" | "questions" | "importance" | "familiarity" | "needs">>;
        return { units: detail.units ?? [], questions: detail.questions ?? [], ...(detail.importance ? { importance: detail.importance } : {}),
          ...(detail.familiarity ? { familiarity: detail.familiarity } : {}),
          ...(detail.needs?.length ? { needs: detail.needs } : {}) }; })(),
      steps: byOrder.get(String(row.work_order_id)) ?? [] }));
  }

  /** The person's own estimate for one step (dragged on the card or the calendar). */
  updateStepEstimate(workspaceId: string, workOrderId: string, stepId: string,
    estimate: { p25Minutes: number; p50Minutes: number; p85Minutes: number }, ownerId: string): { changed: boolean } {
    return this.#db.transaction(() => {
      const step = this.getStepPlan(workspaceId, workOrderId)?.steps.find((item) => item.id === stepId);
      if (!step) throw new Error("STEP_NOT_FOUND");
      if (step.estimate.p50Minutes === estimate.p50Minutes) return { changed: false };
      this.#prepare("UPDATE task_steps SET p25_minutes = ?, p50_minutes = ?, p85_minutes = ?, updated_at = ? WHERE workspace_id = ? AND work_order_id = ? AND id = ?")
        .run(estimate.p25Minutes, estimate.p50Minutes, estimate.p85Minutes, new Date().toISOString(), workspaceId, workOrderId, stepId);
      const attempt = this.listEvents(workspaceId, { type: "task.changed", change: "step_estimated", entityId: workOrderId }).length;
      this.appendEvent({ ownerId, workspaceId, idempotencyKey: `task.step_estimated:${workOrderId}:${stepId}:${attempt}`, type: "task.changed",
        entityId: workOrderId, payload: { stepId, before: step.estimate, after: estimate, change: "step_estimated" } });
      return { changed: true };
    }).immediate();
  }

  /** Who does one step, as the person chose it on the task (`step-owner.ts`): the assistant's steps take no calendar time. */
  setStepExecutor(workspaceId: string, workOrderId: string, stepId: string, executor: "human" | "agent"): { changed: boolean } {
    const step = this.getStepPlan(workspaceId, workOrderId)?.steps.find((item) => item.id === stepId);
    if (!step) throw new Error("STEP_NOT_FOUND");
    if (step.executor === executor) return { changed: false };
    this.#prepare("UPDATE task_steps SET executor = ?, schedulable = ?, updated_at = ? WHERE workspace_id = ? AND work_order_id = ? AND id = ?")
      .run(executor, executor === "agent" || step.role === "wait" ? 0 : 1, new Date().toISOString(), workspaceId, workOrderId, stepId);
    return { changed: true };
  }

  /**
   * Where to pick a step up again, in the person's words when they stopped part way (2026-10-30): it becomes the step's first action,
   * which the next block's start reminder and the timer show. Unfinished work is resumed more readily than it is remembered
   * (Ghibellini & Meier 2025), so the note is for coming back, not a record. The previous first action is kept in the event.
   */
  setStepResumeNote(workspaceId: string, workOrderId: string, stepId: string, note: string, ownerId: string): { changed: boolean } {
    return this.#db.transaction(() => {
      const row = this.#prepare("SELECT detail_json FROM task_steps WHERE workspace_id = ? AND work_order_id = ? AND id = ?")
        .get(workspaceId, workOrderId, stepId) as { detail_json?: string } | undefined;
      if (!row) throw new Error("STEP_NOT_FOUND");
      const detail = JSON.parse(String(row.detail_json ?? "{}")) as { firstAction?: string };
      if (detail.firstAction === note) return { changed: false };
      this.#prepare("UPDATE task_steps SET detail_json = ?, updated_at = ? WHERE workspace_id = ? AND work_order_id = ? AND id = ?")
        .run(JSON.stringify({ ...detail, firstAction: note }), new Date().toISOString(), workspaceId, workOrderId, stepId);
      const attempt = this.listEvents(workspaceId, { type: "task.changed", change: "step_resume_noted", entityId: workOrderId }).length;
      this.appendEvent({ ownerId, workspaceId, idempotencyKey: `task.step_resume_noted:${workOrderId}:${stepId}:${attempt}`, type: "task.changed",
        entityId: workOrderId, payload: { stepId, note, before: detail.firstAction ?? "", change: "step_resume_noted" } });
      return { changed: true };
    }).immediate();
  }

  /** Progress on one step: quarters (0–4), done, or skipped. Each change is its own event. */
  updateStepProgress(workspaceId: string, workOrderId: string, stepId: string,
    change: { progressQuarter?: number; status?: StoredTaskStep["status"] }, ownerId: string, source: string): { changed: boolean } {
    return this.#db.transaction(() => {
      const step = this.getStepPlan(workspaceId, workOrderId)?.steps.find((item) => item.id === stepId);
      if (!step) throw new Error("STEP_NOT_FOUND");
      const quarter = change.status === "done" ? 4 : Math.max(0, Math.min(4, Math.round(change.progressQuarter ?? step.progressQuarter)));
      const status = change.status ?? (quarter === 4 ? "done" : step.status === "done" ? "planned" : step.status);
      if (quarter === step.progressQuarter && status === step.status) return { changed: false };
      this.#prepare("UPDATE task_steps SET progress_quarter = ?, status = ?, updated_at = ? WHERE workspace_id = ? AND work_order_id = ? AND id = ?")
        .run(quarter, status, new Date().toISOString(), workspaceId, workOrderId, stepId);
      const attempt = this.listEvents(workspaceId, { type: "task.changed", change: "step_progress", entityId: workOrderId }).length;
      this.appendEvent({ ownerId, workspaceId, idempotencyKey: `task.step_progress:${workOrderId}:${stepId}:${attempt}`, type: "task.changed",
        entityId: workOrderId, payload: { stepId, progressQuarter: quarter, status, source, change: "step_progress" } });
      return { changed: true };
    }).immediate();
  }

  listMilestoneAnchors(workspaceId: string): StoredMilestoneAnchor[] {
    const rows = this.#cachedAll<Record<string, string | number>>("SELECT * FROM milestone_anchors WHERE workspace_id = ? ORDER BY stage, milestone_id", [workspaceId]);
    return rows.map((row) => ({ workspaceId: String(row.workspace_id), milestoneId: String(row.milestone_id), stage: Number(row.stage),
      deadline: String(row.deadline), baseline: String(row.baseline), target: String(row.target),
      stakeholders: JSON.parse(String(row.stakeholders_json)), sourceFactIds: JSON.parse(String(row.source_fact_ids_json)),
      dependsOn: JSON.parse(String(row.depends_on_json)), updatedAt: String(row.updated_at),
      outputs: JSON.parse(String(row.outputs_json ?? "[]")), inputs: JSON.parse(String(row.inputs_json ?? "[]")) }));
  }

  saveDiligenceReport(report: StoredDiligenceReport): void {
    this.#prepare(`
      INSERT INTO diligence_reports (id, owner_id, workspace_id, scope, question, findings_json, proposals_json,
        sources_json, status, note, run_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, id) DO UPDATE SET findings_json = excluded.findings_json,
        proposals_json = excluded.proposals_json, sources_json = excluded.sources_json,
        status = excluded.status, note = excluded.note, run_at = excluded.run_at
    `).run(report.id, report.ownerId, report.workspaceId, report.scope, report.question,
      JSON.stringify(report.findings ?? []), JSON.stringify(report.proposals ?? []),
      JSON.stringify(report.sources ?? []), report.status, report.note ?? null, report.runAt);
  }

  listDiligenceReports(workspaceId: string): StoredDiligenceReport[] {
    const rows = this.#prepare("SELECT * FROM diligence_reports WHERE workspace_id = ? ORDER BY run_at DESC, rowid DESC")
      .all(workspaceId) as Array<Record<string, string | null>>;
    return rows.map((row) => ({ id: row.id!, ownerId: row.owner_id!, workspaceId: row.workspace_id!, scope: row.scope!,
      question: row.question!, findings: JSON.parse(row.findings_json ?? "[]"),
      proposals: JSON.parse(row.proposals_json ?? "[]"), sources: JSON.parse(row.sources_json ?? "[]"),
      status: row.status as StoredDiligenceReport["status"], ...(row.note ? { note: row.note } : {}), runAt: row.run_at! }));
  }

  saveAssistantAttachment(attachment: StoredAssistantAttachment): void {
    this.#prepare(`
      INSERT INTO assistant_attachments (id, owner_id, workspace_id, thread_id, uri, media_type, file_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, thread_id, uri) DO NOTHING
    `).run(attachment.id, attachment.ownerId, attachment.workspaceId, attachment.threadId, attachment.uri,
      attachment.mediaType, attachment.fileName, attachment.createdAt);
  }

  listAssistantAttachments(workspaceId: string, threadId?: string): StoredAssistantAttachment[] {
    const rows = (threadId
      ? this.#prepare("SELECT * FROM assistant_attachments WHERE workspace_id = ? AND thread_id = ? ORDER BY created_at, id").all(workspaceId, threadId)
      : this.#prepare("SELECT * FROM assistant_attachments WHERE workspace_id = ? ORDER BY created_at, id").all(workspaceId)) as Array<Record<string, string>>;
    return rows.map((row) => ({ id: row.id!, ownerId: row.owner_id!, workspaceId: row.workspace_id!,
      threadId: row.thread_id!, uri: row.uri!, mediaType: row.media_type!,
      fileName: row.file_name!, createdAt: row.created_at! }));
  }

  updateAnalysisAudit(workspaceId: string, id: string, audit: StoredCapture["audit"]): void {
    this.#db.transaction(() => {
      const capture = this.listCaptures(workspaceId).find((item) => item.id === id);
      if (!capture) throw new Error("CAPTURE_NOT_FOUND");
      this.#prepare("UPDATE captures SET audit_json = ? WHERE workspace_id = ? AND id = ?")
        .run(JSON.stringify({ ...capture.audit, ...audit }), workspaceId, id);
    })();
  }

  /** Keeps one record; a second one with the same `dedupeKey` is not written (`inserted: false`) and the first stays as it was. */
  addRecord(workspaceId: string, input: DomainRecordInput, now = new Date().toISOString()): { inserted: boolean; record: StoredDomainRecord } {
    const record: StoredDomainRecord = { merchantKey: "", account: "", categoryBy: "", status: "booked", possibleDupOf: "", refundOf: "", voidReason: "",
      ...input, id: randomUUID(), workspaceId, createdAt: now };
    const result = this.#prepare(`INSERT OR IGNORE INTO domain_records (workspace_id, id, domain, kind, at, value, unit, currency, category, note, source,
      source_ref, dedupe_key, created_at, merchant_key, account, category_by, status, possible_dup_of, refund_of) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(workspaceId, record.id, input.domain, input.kind, input.at, input.value, input.unit, input.currency, input.category, input.note, input.source,
        input.sourceRef, input.dedupeKey, now, record.merchantKey, record.account, record.categoryBy, record.status, record.possibleDupOf, record.refundOf);
    if (result.changes) return { inserted: true, record };
    const existing = this.listRecords(workspaceId, { includeDeleted: true }).find((item) => item.dedupeKey === input.dedupeKey)!;
    return { inserted: false, record: existing };
  }

  /** Records of a workspace, oldest first; `since` is a day (`YYYY-MM-DD`) compared with each record's own day. */
  listRecords(workspaceId: string, filter: { domain?: "wellness" | "wealth"; since?: string; includeDeleted?: boolean } = {}): StoredDomainRecord[] {
    const rows = this.#prepare(`SELECT * FROM domain_records WHERE workspace_id = ? ${filter.domain ? "AND domain = ?" : ""}
      ${filter.since ? "AND substr(at, 1, 10) >= ?" : ""} ${filter.includeDeleted ? "" : "AND deleted_at IS NULL"} ORDER BY at, created_at`)
      .all(workspaceId, ...(filter.domain ? [filter.domain] : []), ...(filter.since ? [filter.since] : [])) as Array<Record<string, unknown>>;
    return rows.map((row) => ({ id: String(row.id), workspaceId, domain: row.domain as "wellness" | "wealth", kind: row.kind as DomainRecordInput["kind"],
      at: String(row.at), value: Number(row.value), unit: String(row.unit), currency: String(row.currency), category: String(row.category), note: String(row.note),
      source: row.source as DomainRecordInput["source"], sourceRef: String(row.source_ref), dedupeKey: String(row.dedupe_key), createdAt: String(row.created_at),
      merchantKey: String(row.merchant_key ?? ""), account: String(row.account ?? ""), categoryBy: String(row.category_by ?? "") as StoredDomainRecord["categoryBy"],
      status: (row.status === "pending_review" ? "pending_review" : "booked") as StoredDomainRecord["status"], possibleDupOf: String(row.possible_dup_of ?? ""),
      refundOf: String(row.refund_of ?? ""), voidReason: String(row.void_reason ?? "") }));
  }

  /** Changes a record's ledger fields, category, kind or value in place (the ledger page, the matcher, the repair). */
  updateRecord(workspaceId: string, id: string, patch: Partial<Pick<StoredDomainRecord, "category" | "kind" | "value" | "at" | "note" | "merchantKey" | "account"
    | "categoryBy" | "status" | "possibleDupOf" | "refundOf" | "voidReason">>): boolean {
    const columns: Record<string, string> = { category: "category", kind: "kind", value: "value", at: "at", note: "note", merchantKey: "merchant_key", account: "account",
      categoryBy: "category_by", status: "status", possibleDupOf: "possible_dup_of", refundOf: "refund_of", voidReason: "void_reason" };
    const entries = Object.entries(patch).filter(([key, value]) => columns[key] && value !== undefined);
    if (!entries.length) return false;
    return this.#prepare(`UPDATE domain_records SET ${entries.map(([key]) => `${columns[key]} = ?`).join(", ")} WHERE workspace_id = ? AND id = ?`)
      .run(...entries.map(([, value]) => value as string | number), workspaceId, id).changes > 0;
  }

  /**
   * Keeps one found opportunity, one row per `key`. Seen again, its record and verdict follow the newer reading while the person's
   * decision, the 「以后再说」 day and the confirming mail stay; `inserted` says whether it is new (only a new one is offered).
   */
  saveOpportunity(workspaceId: string, input: { opportunity: Opportunity; terms: EligibilityTerm[]; verdict: EligibilityVerdict; feasibility?: Feasibility | undefined },
    now = new Date().toISOString()): { inserted: boolean; row: StoredOpportunity } {
    const { terms, verdict } = input;
    // Seen again (another watch, a mail, the scout), its lines are the union of every reading, each at its best relevance.
    const before = this.listOpportunities(workspaceId, { key: input.opportunity.key })[0];
    const opportunity = before?.lines?.length && input.opportunity.lines ? mergeLineTags(before, input.opportunity) : input.opportunity;
    const deadline = [...opportunity.deadlines].map((item) => item.day).sort()[0] ?? "";
    const data = JSON.stringify({ ...opportunity, terms, ...(input.feasibility ? { feasibility: input.feasibility } : {}) });
    const inserted = this.#prepare(`INSERT OR IGNORE INTO opportunities (workspace_id, id, key, line_id, need_id, kind, title, deadline, data_json, verdict, verdict_json,
      found_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(workspaceId, opportunity.id, opportunity.key, opportunity.lineId, opportunity.needId ?? "", opportunity.kind, opportunity.title, deadline, data,
        verdict.state, JSON.stringify(verdict), opportunity.foundAt, now).changes > 0;
    if (!inserted) {
      this.#prepare(`UPDATE opportunities SET line_id = ?, need_id = CASE WHEN ? = '' THEN need_id ELSE ? END, kind = ?, title = ?, deadline = ?, data_json = ?,
        verdict = ?, verdict_json = ?, updated_at = ? WHERE workspace_id = ? AND key = ?`)
        .run(opportunity.lineId, opportunity.needId ?? "", opportunity.needId ?? "", opportunity.kind, opportunity.title, deadline, data, verdict.state,
          JSON.stringify(verdict), now, workspaceId, opportunity.key);
    }
    return { inserted, row: this.listOpportunities(workspaceId, { key: opportunity.key })[0]! };
  }

  listOpportunities(workspaceId: string, filter: { key?: string; id?: string; lineId?: string } = {}): StoredOpportunity[] {
    // A line filter matches any line the record serves (§18), not only its first: read in code below.
    const where = [["key", filter.key], ["id", filter.id]].filter(([, value]) => value !== undefined) as Array<[string, string]>;
    const rows = this.#prepare(`SELECT * FROM opportunities WHERE workspace_id = ? ${where.map(([column]) => `AND ${column} = ?`).join(" ")} ORDER BY deadline = '', deadline, found_at`)
      .all(workspaceId, ...where.map(([, value]) => value)) as Array<Record<string, string>>;
    return rows.map((row) => {
      const data = JSON.parse(row.data_json!) as Opportunity & { terms?: EligibilityTerm[]; feasibility?: Feasibility };
      const { terms, feasibility, ...opportunity } = data;
      // The row's id is the one first given; a re-read from another source may have computed another.
      return { ...opportunity, id: row.id!, terms: terms ?? [], verdict: JSON.parse(row.verdict_json!) as EligibilityVerdict,
        decision: (row.decision || undefined) as OpportunityDecision | undefined, decidedAt: row.decided_at || undefined,
        laterUntil: row.later_until || undefined, confirmedBy: row.confirmed_by || undefined, updatedAt: row.updated_at!, ...(feasibility ? { feasibility } : {}) };
    }).filter((row) => filter.lineId === undefined || row.lineId === filter.lineId || (row.lines ?? []).some((tag) => tag.lineId === filter.lineId));
  }

  /** The person's answer on the offer card; `later` keeps it quiet until `laterUntil`, and a later answer replaces it. */
  decideOpportunity(workspaceId: string, id: string, decision: OpportunityDecision, now = new Date().toISOString(), laterUntil = ""): boolean {
    return this.#prepare("UPDATE opportunities SET decision = ?, decided_at = ?, later_until = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
      .run(decision, now, decision === "later" ? laterUntil : "", now, workspaceId, id).changes > 0;
  }

  /** A verdict judged again (the person answered a question, a fact changed), with the decision left as it was. */
  setOpportunityVerdict(workspaceId: string, id: string, verdict: EligibilityVerdict, now = new Date().toISOString()): boolean {
    return this.#prepare("UPDATE opportunities SET verdict = ?, verdict_json = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
      .run(verdict.state, JSON.stringify(verdict), now, workspaceId, id).changes > 0;
  }

  /** What confirmed the person's sign-up (`form:<runId>`, written when the form filling confirms it, §17.8). */
  confirmOpportunity(workspaceId: string, id: string, mailKey: string, now = new Date().toISOString()): boolean {
    return this.#prepare("UPDATE opportunities SET confirmed_by = ?, updated_at = ? WHERE workspace_id = ? AND id = ? AND confirmed_by = ''")
      .run(mailKey, now, workspaceId, id).changes > 0;
  }

  /** Keeps one piece of evidence of a record; a source item already kept is not kept again (`inserted: false`). */
  addRecordEvidence(workspaceId: string, evidence: RecordEvidenceRow, now = new Date().toISOString()): { inserted: boolean; id: string } {
    const id = randomUUID();
    const result = this.#prepare(`INSERT OR IGNORE INTO record_evidence (workspace_id, id, record_id, source, source_key, source_ref, role, kind, amount, currency, merchant,
      merchant_key, refs, last4, instrument, occurred_on, sender_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(workspaceId, id,
      evidence.recordId, evidence.source, evidence.sourceKey, evidence.sourceRef, evidence.role, evidence.kind, evidence.amount, evidence.currency, evidence.merchant,
      evidence.merchantKey, JSON.stringify(evidence.refs), evidence.last4, evidence.instrument, evidence.occurredOn, evidence.senderKey, now);
    if (result.changes) return { inserted: true, id };
    const existing = this.#prepare("SELECT id FROM record_evidence WHERE workspace_id = ? AND source_key = ?").get(workspaceId, evidence.sourceKey) as { id: string };
    return { inserted: false, id: existing.id };
  }

  /** The evidence of a workspace's records, or of the records named. */
  listRecordEvidence(workspaceId: string, recordIds?: string[]): Array<RecordEvidenceRow & { id: string; createdAt: string }> {
    const rows = this.#prepare("SELECT * FROM record_evidence WHERE workspace_id = ? ORDER BY created_at, rowid").all(workspaceId) as Array<Record<string, unknown>>;
    const wanted = recordIds ? new Set(recordIds) : undefined;
    return rows.filter((row) => !wanted || wanted.has(String(row.record_id))).map((row) => ({ id: String(row.id), recordId: String(row.record_id), source: String(row.source),
      sourceKey: String(row.source_key), sourceRef: String(row.source_ref), role: String(row.role), kind: String(row.kind), amount: Number(row.amount), currency: String(row.currency),
      merchant: String(row.merchant), merchantKey: String(row.merchant_key), refs: (() => { try { return JSON.parse(String(row.refs)) as string[]; } catch { return []; } })(),
      last4: String(row.last4), instrument: String(row.instrument), occurredOn: String(row.occurred_on), senderKey: String(row.sender_key), createdAt: String(row.created_at) }));
  }

  /** Moves evidence to another record (a merge, or a split into a record of its own). */
  moveRecordEvidence(workspaceId: string, evidenceIds: string[], recordId: string): number {
    let moved = 0;
    for (const id of evidenceIds) moved += this.#prepare("UPDATE record_evidence SET record_id = ? WHERE workspace_id = ? AND id = ?").run(recordId, workspaceId, id).changes;
    return moved;
  }

  /** Marks a record removed (kept for undo) or brings it back. */
  setRecordDeleted(workspaceId: string, id: string, deleted: boolean, at = new Date().toISOString()): boolean {
    return this.#prepare("UPDATE domain_records SET deleted_at = ? WHERE workspace_id = ? AND id = ?").run(deleted ? at : null, workspaceId, id).changes > 0;
  }

  // Assets and liabilities (docs/ledger-wealth.md): plain rows; an undo puts whole rows back.
  listWealthAccounts(workspaceId: string): WealthAccount[] {
    return (this.#prepare("SELECT * FROM wealth_accounts WHERE workspace_id = ? ORDER BY created_at, rowid").all(workspaceId) as Array<Record<string, unknown>>)
      .map((row) => ({ id: String(row.id), name: String(row.name), accountClass: String(row.account_class) as WealthAccount["accountClass"], currency: String(row.currency),
        note: String(row.note), archivedAt: String(row.archived_at), createdAt: String(row.created_at) }));
  }

  saveWealthAccount(workspaceId: string, account: WealthAccount): void {
    this.#prepare(`INSERT INTO wealth_accounts (workspace_id, id, name, account_class, currency, note, archived_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, id) DO UPDATE SET name = excluded.name, account_class = excluded.account_class, currency = excluded.currency, note = excluded.note,
      archived_at = excluded.archived_at`).run(workspaceId, account.id, account.name, account.accountClass, account.currency, account.note, account.archivedAt, account.createdAt);
  }

  listWealthSnapshots(workspaceId: string): WealthSnapshot[] {
    return (this.#prepare("SELECT * FROM wealth_snapshots WHERE workspace_id = ? ORDER BY on_day, created_at").all(workspaceId) as Array<Record<string, unknown>>)
      .map((row) => ({ id: String(row.id), accountId: String(row.account_id), on: String(row.on_day), value: Number(row.value),
        source: String(row.source) as WealthSnapshot["source"], createdAt: String(row.created_at) }));
  }

  /** One balance per account and day: a second one on the same day replaces the first (and keeps its id). */
  saveWealthSnapshot(workspaceId: string, snapshot: WealthSnapshot): void {
    this.#prepare(`INSERT INTO wealth_snapshots (workspace_id, id, account_id, on_day, value, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, account_id, on_day) DO UPDATE SET value = excluded.value, source = excluded.source, created_at = excluded.created_at`)
      .run(workspaceId, snapshot.id, snapshot.accountId, snapshot.on, snapshot.value, snapshot.source, snapshot.createdAt);
  }

  listWealthHoldings(workspaceId: string): WealthHolding[] {
    return (this.#prepare("SELECT * FROM wealth_holdings WHERE workspace_id = ? ORDER BY account_id, symbol").all(workspaceId) as Array<Record<string, unknown>>)
      .map((row) => ({ id: String(row.id), accountId: String(row.account_id), symbol: String(row.symbol), quantity: Number(row.quantity), price: Number(row.price),
        priceCurrency: String(row.price_currency), priceOn: String(row.price_on), updatedAt: String(row.updated_at) }));
  }

  /** One position per account and symbol: saving it again replaces the quantity (and the person's price). */
  saveWealthHolding(workspaceId: string, holding: WealthHolding): void {
    this.#prepare(`INSERT INTO wealth_holdings (workspace_id, id, account_id, symbol, quantity, price, price_currency, price_on, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, account_id, symbol) DO UPDATE SET quantity = excluded.quantity, price = excluded.price, price_currency = excluded.price_currency,
      price_on = excluded.price_on, updated_at = excluded.updated_at`).run(workspaceId, holding.id, holding.accountId, holding.symbol, holding.quantity, holding.price,
      holding.priceCurrency, holding.priceOn, holding.updatedAt);
  }

  /** Removes one row; an account takes its balances and positions with it. */
  deleteWealthRow(workspaceId: string, table: "wealth_accounts" | "wealth_snapshots" | "wealth_holdings", id: string): boolean {
    const deleted = this.#prepare(`DELETE FROM ${table} WHERE workspace_id = ? AND id = ?`).run(workspaceId, id).changes > 0;
    if (table === "wealth_accounts") for (const child of ["wealth_snapshots", "wealth_holdings"]) this.#prepare(`DELETE FROM ${child} WHERE workspace_id = ? AND account_id = ?`).run(workspaceId, id);
    return deleted;
  }

  /** Cached public prices dated on or after `since`, of the kinds asked. */
  listMarketPrices(filter: { kinds?: Array<MarketPrice["kind"]>; since?: string } = {}): MarketPrice[] {
    return (this.#prepare("SELECT * FROM market_prices WHERE day >= ? ORDER BY day, kind, symbol").all(filter.since ?? "") as Array<Record<string, unknown>>)
      .filter((row) => !filter.kinds || filter.kinds.includes(String(row.kind) as MarketPrice["kind"]))
      .map((row) => ({ kind: String(row.kind) as MarketPrice["kind"], symbol: String(row.symbol), day: String(row.day), price: Number(row.price), currency: String(row.currency),
        source: String(row.source), fetchedAt: String(row.fetched_at) }));
  }

  saveMarketPrices(rows: MarketPrice[]): number {
    const statement = this.#prepare(`INSERT INTO market_prices (kind, symbol, day, price, currency, source, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(kind, symbol, day) DO UPDATE SET price = excluded.price, currency = excluded.currency, source = excluded.source, fetched_at = excluded.fetched_at`);
    let saved = 0;
    this.#db.transaction(() => { for (const row of rows) saved += statement.run(row.kind, row.symbol, row.day, row.price, row.currency, row.source, row.fetchedAt).changes; })();
    return saved;
  }

  appendEvent(event: LedgerEventInput): { inserted: boolean; eventId: string } {
    const existing = this.#prepare(
      "SELECT event_id FROM events WHERE workspace_id = ? AND idempotency_key = ?"
    ).get(event.workspaceId, event.idempotencyKey) as { event_id: string } | undefined;
    if (existing) return { inserted: false, eventId: existing.event_id };

    const eventId = randomUUID();
    this.#prepare(`
      INSERT INTO events (
        event_id, owner_id, workspace_id, idempotency_key, type, entity_id, payload_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      eventId,
      event.ownerId,
      event.workspaceId,
      event.idempotencyKey,
      event.type,
      event.entityId,
      JSON.stringify(event.payload),
      new Date().toISOString()
    );
    return { inserted: true, eventId };
  }

  /**
   * Events in the order they happened, scoped to one workspace.
   *
   * The workspace used to be the caller's problem: this took no arguments, read the whole table and
   * `JSON.parse`d every row, and forty-odd call sites filtered afterwards — several of them only by
   * `type`, so they would have read another workspace's rows the moment a second one existed. Making
   * it a parameter fixes the scoping and the full scan together, since `events_workspace_type` can
   * only be used by a query that names the workspace.
   *
   * `type` and `entityId` narrow it further. Passing them matters: the worker's timer paths were
   * walking the entire ledger every tick to build a two-entry map.
   */
  /** When the latest event of these types was written, or undefined: a cheap "did anything change since" without reading the events. */
  latestEventAt(workspaceId: string, filter: EventFilter): string | undefined {
    const { where, values } = eventWhere(workspaceId, filter);
    const row = this.#prepare(`SELECT MAX(created_at) AS at FROM events WHERE ${where}`).get(...values) as { at?: string | null } | undefined;
    return row?.at ?? undefined;
  }

  listEvents(workspaceId: string, filter: EventFilter = {}): LedgerEvent[] {
    const { where, values } = eventWhere(workspaceId, filter);
    // rowid is the order things actually happened. Ordering by (created_at, event_id) let a random
    // UUID decide the sequence of same-millisecond events, which defeats an append-only ledger.
    const rows = this.#cachedAll<Record<string, string>>(`SELECT * FROM events WHERE ${where} ORDER BY rowid`, values);
    return rows.map((row) => ({
      eventId: row.event_id!,
      ownerId: row.owner_id!,
      workspaceId: row.workspace_id!,
      idempotencyKey: row.idempotency_key!,
      type: row.type! as EventType,
      entityId: row.entity_id!,
      payload: JSON.parse(row.payload_json!),
      createdAt: row.created_at!
    }));
  }

  saveMilestone(milestone: Omit<StoredMilestone, "successCriteria" | "verifiability">
    & Partial<Pick<StoredMilestone, "successCriteria" | "verifiability">>): void {
    const criteria = milestone.successCriteria ?? [];
    // An empty set is how a pre-v2 milestone is carried forward: honest, and refused by the gate.
    let verifiability: StoredMilestone["verifiability"] = "unstated";
    if (criteria.length) {
      const checked = validateSuccessCriteria(criteria);
      if (!checked.ok) throw new Error(checked.blocker.code);
      verifiability = checked.verifiability;
    }
    this.#prepare(`
      INSERT INTO milestones (
        id, owner_id, workspace_id, identity_id, title, version, status, updated_at, project_id,
        success_criteria_json, verifiability, template_id, confidence, evidence_question_bank_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, id, version) DO UPDATE SET
        title = excluded.title,
        status = excluded.status,
        updated_at = excluded.updated_at,
        project_id = COALESCE(excluded.project_id, milestones.project_id),
        success_criteria_json = excluded.success_criteria_json,
        verifiability = excluded.verifiability,
        template_id = excluded.template_id,
        confidence = excluded.confidence,
        evidence_question_bank_json = excluded.evidence_question_bank_json
    `).run(
      milestone.id,
      milestone.ownerId,
      milestone.workspaceId,
      milestone.identityId,
      milestone.title,
      milestone.version,
      milestone.status,
      new Date().toISOString(),
      milestone.projectId ?? null,
      JSON.stringify(criteria),
      verifiability,
      milestone.templateId ?? null,
      milestone.confidence ?? null,
      milestone.evidenceQuestionBank ? JSON.stringify(milestone.evidenceQuestionBank) : null
    );
  }

  #mapMilestoneRow(row: Record<string, string | number>): StoredMilestone {
    return {
      id: String(row.id),
      ownerId: String(row.owner_id),
      workspaceId: String(row.workspace_id),
      identityId: String(row.identity_id),
      title: String(row.title),
      version: Number(row.version),
      ...(row.project_id ? { projectId: String(row.project_id) } : {}),
      status: String(row.status) as StoredMilestone["status"],
      successCriteria: JSON.parse(String(row.success_criteria_json ?? "[]")) as SuccessCriterion[],
      verifiability: String(row.verifiability ?? "unstated") as StoredMilestone["verifiability"],
      ...(row.template_id ? { templateId: String(row.template_id) } : {}),
      ...(row.confidence ? { confidence: String(row.confidence) as "low" | "medium" | "high" } : {}),
      ...(row.evidence_question_bank_json
        ? { evidenceQuestionBank: JSON.parse(String(row.evidence_question_bank_json)) as EvidenceQuestionTemplate[] } : {})
    };
  }

  listMilestones(workspaceId: string): StoredMilestone[] {
    // The outer join used to match on `(id, version)` alone — harmless while two workspaces could never
    // both hold a row with the same id (the very bug migration 7 fixes), invisible until fixing that made
    // it possible for A and B to each have their own `(id, version)` pair land on the same literal
    // values, at which point this returned both rows to whichever workspace asked. `m.workspace_id = ?`
    // on the join, not just the subquery, is what keeps the two from being able to leak into each other.
    const rows = this.#cachedAll<Record<string, string | number>>(`
      SELECT m.* FROM milestones m
      JOIN (
        SELECT id, MAX(version) AS version FROM milestones
        WHERE workspace_id = ? GROUP BY id
      ) latest ON latest.id = m.id AND latest.version = m.version
      WHERE m.workspace_id = ?
      ORDER BY m.identity_id, m.id
    `, [workspaceId, workspaceId]);
    return rows.map((row) => this.#mapMilestoneRow(row));
  }

  /** Same latest-version join as `listMilestones`, narrowed to one id — index-covered
   * (`milestones_workspace(workspace_id, id)`) rather than the full-workspace scan `listMilestones`
   * does, for callers (like `task-detail.ts`'s single-id tier) that only need one milestone. */
  getMilestone(workspaceId: string, id: string): StoredMilestone | undefined {
    const row = this.#prepare(`
      SELECT m.* FROM milestones m
      JOIN (
        SELECT id, MAX(version) AS version FROM milestones
        WHERE workspace_id = ? AND id = ? GROUP BY id
      ) latest ON latest.id = m.id AND latest.version = m.version
      WHERE m.workspace_id = ? AND m.id = ?
    `).get(workspaceId, id, workspaceId, id) as Record<string, string | number> | undefined;
    return row ? this.#mapMilestoneRow(row) : undefined;
  }

  #mapMilestoneTemplateRow(row: Record<string, string>): StoredMilestoneTemplate {
    return {
      id: row.id!, kind: row.kind as MilestoneTemplateKind, identityId: row.identity_id!,
      titleHint: row.title_hint!,
      successCriteriaDefaults: JSON.parse(row.success_criteria_defaults_json!) as SuccessCriterion[],
      evidenceQuestionDefaults: JSON.parse(row.evidence_question_defaults_json!) as EvidenceQuestionTemplate[],
      source: row.source as MilestoneTemplateSource, createdAt: row.created_at!
    };
  }

  listMilestoneTemplates(workspaceId: string, identityId?: string): StoredMilestoneTemplate[] {
    const rows = (identityId
      ? this.#prepare("SELECT * FROM milestone_templates WHERE workspace_id = ? AND identity_id = ? ORDER BY id")
        .all(workspaceId, identityId)
      : this.#prepare("SELECT * FROM milestone_templates WHERE workspace_id = ? ORDER BY identity_id, id")
        .all(workspaceId)) as Array<Record<string, string>>;
    return rows.map((row) => this.#mapMilestoneTemplateRow(row));
  }

  /** Upsert by `(workspaceId, id)` — a template's own identity rarely changes, so this is a plain
   * replace rather than the versioned history `milestones` keeps for criteria a gate may already have
   * judged against. */
  saveMilestoneTemplate(template: Omit<StoredMilestoneTemplate, "createdAt"> & { workspaceId: string }): void {
    this.#prepare(`
      INSERT INTO milestone_templates (
        id, workspace_id, kind, identity_id, title_hint,
        success_criteria_defaults_json, evidence_question_defaults_json, source, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, id) DO UPDATE SET
        kind = excluded.kind, identity_id = excluded.identity_id, title_hint = excluded.title_hint,
        success_criteria_defaults_json = excluded.success_criteria_defaults_json,
        evidence_question_defaults_json = excluded.evidence_question_defaults_json,
        source = excluded.source
    `).run(
      template.id, template.workspaceId, template.kind, template.identityId, template.titleHint,
      JSON.stringify(template.successCriteriaDefaults), JSON.stringify(template.evidenceQuestionDefaults),
      template.source, new Date().toISOString()
    );
  }

  /** Seeds the built-in template library into a workspace exactly once — `INSERT OR IGNORE` on the same
   * `(workspace_id, id)` primary key `saveMilestoneTemplate` upserts on, so a second call (a second
   * request racing the first, or a workspace that already has its builtins) is a no-op rather than
   * stomping a user's own edit to a builtin row id. */
  seedMilestoneTemplates(workspaceId: string, templates: Array<Omit<StoredMilestoneTemplate, "createdAt" | "source">>): void {
    const insert = this.#prepare(`
      INSERT OR IGNORE INTO milestone_templates (
        id, workspace_id, kind, identity_id, title_hint,
        success_criteria_defaults_json, evidence_question_defaults_json, source, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'builtin', ?)
    `);
    const now = new Date().toISOString();
    this.#db.transaction(() => {
      for (const template of templates) {
        insert.run(template.id, workspaceId, template.kind, template.identityId, template.titleHint,
          JSON.stringify(template.successCriteriaDefaults), JSON.stringify(template.evidenceQuestionDefaults), now);
      }
    })();
  }

  saveMilestoneRelation(relation: Omit<StoredMilestoneRelation, RelationExtras> & Partial<Pick<StoredMilestoneRelation, RelationExtras>>): void {
    // A relation with no evidence decides nothing, so it is not allowed to claim approval.
    const status = relation.status === "approved" && !(relation.evidence ?? []).length ? "candidate" : relation.status;
    this.#prepare(`
      INSERT INTO milestone_relations (
        id, owner_id, workspace_id, from_milestone_id, to_milestone_id, kind, status,
        evidence_json, counterexample_json, cost_minutes, last_validated_at, explanation, refuted_when, updated_at,
        artifact_id, transfer_json, check_on, counterfactual
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, id) DO UPDATE SET
        from_milestone_id = excluded.from_milestone_id,
        to_milestone_id = excluded.to_milestone_id,
        kind = excluded.kind,
        status = excluded.status,
        evidence_json = excluded.evidence_json,
        counterexample_json = excluded.counterexample_json,
        cost_minutes = excluded.cost_minutes,
        last_validated_at = excluded.last_validated_at,
        explanation = excluded.explanation,
        refuted_when = excluded.refuted_when,
        updated_at = excluded.updated_at,
        artifact_id = excluded.artifact_id,
        transfer_json = excluded.transfer_json,
        check_on = excluded.check_on,
        counterfactual = excluded.counterfactual
    `).run(
      relation.id, relation.ownerId, relation.workspaceId, relation.fromMilestoneId,
      relation.toMilestoneId, relation.kind, status,
      JSON.stringify(relation.evidence ?? []), JSON.stringify(relation.counterexample ?? []),
      relation.costMinutes ?? null, relation.lastValidatedAt ?? null,
      relation.explanation ?? null, relation.refutedWhen ?? null, new Date().toISOString(),
      relation.artifactId ?? null, relation.transfer ? JSON.stringify(relation.transfer) : null, relation.checkOn ?? null, relation.counterfactual ?? null
    );
  }

  listMilestoneRelations(workspaceId: string): StoredMilestoneRelation[] {
    const rows = this.#prepare(
      "SELECT * FROM milestone_relations WHERE workspace_id = ? AND status <> 'archived' ORDER BY id"
    ).all(workspaceId) as Array<Record<string, string>>;
    return rows.map((row) => this.#relationOf(row));
  }

  /** One relation by id, archived ones included — a re-derivation must not bring back one the person removed or the gate refuted. */
  getMilestoneRelation(workspaceId: string, id: string): StoredMilestoneRelation | undefined {
    const row = this.#prepare("SELECT * FROM milestone_relations WHERE workspace_id = ? AND id = ?").get(workspaceId, id) as Record<string, string> | undefined;
    return row ? this.#relationOf(row) : undefined;
  }

  #relationOf(row: Record<string, string>): StoredMilestoneRelation {
    return ({
      id: row.id!, ownerId: row.owner_id!, workspaceId: row.workspace_id!,
      fromMilestoneId: row.from_milestone_id!, toMilestoneId: row.to_milestone_id!,
      kind: row.kind as StoredMilestoneRelation["kind"], status: row.status as StoredMilestoneRelation["status"],
      evidence: JSON.parse(String(row.evidence_json ?? "[]")),
      counterexample: JSON.parse(String(row.counterexample_json ?? "[]")),
      costMinutes: row.cost_minutes === null || row.cost_minutes === undefined ? null : Number(row.cost_minutes),
      lastValidatedAt: row.last_validated_at ?? null,
      explanation: row.explanation ?? null,
      refutedWhen: row.refuted_when ?? null,
      artifactId: row.artifact_id ?? null,
      transfer: row.transfer_json ? JSON.parse(row.transfer_json) as StoredMilestoneRelation["transfer"] : null,
      checkOn: row.check_on ?? null,
      counterfactual: row.counterfactual ?? null
    });
  }

  /**
   * Batch decision on candidate relations — the approval mode `requiredApproval("approve_milestone_relations")`
   * asks for.
   *
   * Only candidates are touched. A relation the user already approved, or that evidence has refuted,
   * is left exactly as it is: a batch action that silently re-decided settled relations would make the
   * whole review untrustworthy. Ids that are not candidates come back in `skipped` rather than being
   * reported as successes.
   */
  decideMilestoneRelations(workspaceId: string, ownerId: string, ids: string[], decision: "approved" | "archived",
    idempotencyKey: string): { decided: string[]; skipped: string[] } {
    const decided: string[] = [];
    const skipped: string[] = [];
    this.#db.transaction(() => {
      for (const id of ids) {
        const row = this.#prepare(
          "SELECT status, evidence_json FROM milestone_relations WHERE workspace_id = ? AND id = ?"
        ).get(workspaceId, id) as { status?: string; evidence_json?: string } | undefined;
        if (!row || row.status !== "candidate") { skipped.push(id); continue; }
        // The same rule `saveMilestoneRelation` enforces: a relation with no evidence decides nothing,
        // so it cannot be approved into one that does.
        if (decision === "approved" && !(JSON.parse(row.evidence_json ?? "[]") as unknown[]).length) {
          skipped.push(id);
          continue;
        }
        this.#prepare("UPDATE milestone_relations SET status = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
          .run(decision, new Date().toISOString(), workspaceId, id);
        decided.push(id);
      }
      if (decided.length) {
        this.appendEvent({
          ownerId, workspaceId, idempotencyKey,
          type: "milestone_relation.changed", entityId: decided[0]!,
          payload: { decision, relationIds: decided, skipped, change: "decided" }
        });
      }
    })();
    return { decided, skipped };
  }

  applyMilestoneGate(workspaceId: string, workOrderId: string, result: MilestoneGateResult,
    evidenceTexts: string[], idempotencyKey: string,
    durationCalibrationBaseline?: { p25Minutes: number; p50Minutes: number; p85Minutes: number }
  ): { changed: boolean; state: WorkOrderState } {
    // One transaction, not the dozen this used to be. The audit event, the transition, the payload
    // merge and any relation refutation each committed on their own, so a crash or a concurrent writer
    // between any two left the ledger and the row disagreeing — which is exactly the shape of the
    // "ledger says accepted, order still in evidence_review" state seen on the real database.
    return this.#db.transaction(() => {
    const order = this.listWorkOrders(workspaceId).find((item) => item.id === workOrderId);
    if (!order || order.state !== "evidence_review") throw new Error("EVIDENCE_REVIEW_NOT_READY");
    const milestone = this.listMilestones(workspaceId).find((item) => item.id === order.milestoneId && item.status === "approved");
    // No `verifiability` check: a milestone without criteria is judged on the order's own contract (see
    // `buildMilestoneGateContext`); it just has no progress to record.
    if (!milestone) throw new Error("MILESTONE_NOT_FOUND");
    // The same requirement strings the gate was handed. This is the write, so the bar `pass` claims to
    // have cleared is re-checked here rather than trusted from the caller.
    const contractRequirements = requiredContractRequirements(
      (order.payload as { evidenceContract?: Array<{ description?: string; kind?: string; required?: boolean }> }).evidenceContract);
    validateMilestoneGateResult(result, milestone.successCriteria, evidenceTexts, contractRequirements,
      Boolean(currentMineVersion(readMineSkill(this.getSetting(workspaceId, mineSkillSettingKey(order.identityId))))));
    // Milestone progress is recorded on every judgement, pass or not. The verdict says whether this one
    // work order delivered; this says how far the milestone itself has moved, which is the question the
    // person actually has and which no single verdict can answer.
    this.appendEvent({
      ownerId: order.ownerId, workspaceId, idempotencyKey: `${idempotencyKey}:progress`,
      type: "milestone_gate.judged", entityId: workOrderId,
      payload: {
        milestoneId: milestone.id, milestoneVersion: milestone.version, verdict: result.verdict,
        criteriaVerdict: result.criteriaVerdict.map((item) => ({ criterionId: item.criterionId, met: item.met }))
      }
    });
    if (result.verdict !== "pass") {
      const transitioned = this.transitionWorkOrder(workspaceId, workOrderId,
        { type: "blocked", reason: `MILESTONE_GATE_${result.verdict.toUpperCase()}` }, idempotencyKey);
      // The judgement is kept on a refusal too. Only the pass path stored it, so a held work order
      // showed the person the single word MILESTONE_GATE_INSUFFICIENT and threw away the per-criterion
      // reasoning that says what is actually missing — which is the one thing they could act on.
      this.#mergeWorkOrderPayload(workspaceId, workOrderId, { gateReview: result });
      for (const assessment of result.flywheelAssessment.filter((item) => item.supports === "contradicts")) {
        this.refuteMilestoneRelation(workspaceId, assessment.relationId, assessment.evidenceQuote,
          `${idempotencyKey}:refute:${assessment.relationId}`);
      }
      return transitioned;
    }
    const relationIds = result.flywheelAssessment.filter((item) => item.supports === "advances").map((item) => item.relationId);
    const transitioned = this.transitionWorkOrder(workspaceId, workOrderId,
      { type: "evidence.accepted", approvalId: "crossline-milestone-gate" }, idempotencyKey,
      { ...(durationCalibrationBaseline ? { durationCalibrationBaseline } : {}) });
    // A reused idempotency key makes the transition a no-op, and writing the acceptance audit anyway
    // produced a ledger that said `milestone_gate.auto_accepted` about an order still sitting in
    // `evidence_review`. A key that has already been spent is a caller bug, and it says so.
    if (!transitioned.changed) throw new Error("GATE_ALREADY_APPLIED");
    this.#mergeWorkOrderPayload(workspaceId, workOrderId, {
      gateReview: result,
      autoAcceptance: { acceptedAt: new Date().toISOString(), relationIds }
    });
    this.appendEvent({ ownerId: order.ownerId, workspaceId, idempotencyKey: `${idempotencyKey}:audit`,
      type: "milestone_gate.changed", entityId: workOrderId, payload: { milestoneId: milestone.id, relationIds, change: "auto_accepted" } });
    return transitioned;
    })["immediate"]();
  }

  revokeAutoAcceptance(workspaceId: string, workOrderId: string, reason: string, idempotencyKey: string): { changed: boolean; state: WorkOrderState } {
    // Read, check `state !== "accepted"`, transition, merge, append — five separate writes with no
    // outer transaction, so a revoke could half-happen.
    return this.#db.transaction(() => {
    const order = this.listWorkOrders(workspaceId).find((item) => item.id === workOrderId);
    const payload = order?.payload as { autoAcceptance?: Record<string, unknown> } | undefined;
    if (!order || order.state !== "accepted" || !payload?.autoAcceptance) throw new Error("AUTO_ACCEPTANCE_NOT_REVOCABLE");
    if (!reason.trim()) throw new Error("REVOCATION_REASON_REQUIRED");
    const transitioned = this.transitionWorkOrder(workspaceId, workOrderId,
      { type: "acceptance.revoked", reason: reason.trim() }, idempotencyKey);
    // `transitionWorkOrder` no-ops silently on a spent idempotency key (`{ changed: false }`), which is
    // right for a genuine retry but wrong here if it happens anyway: the caller is expected to key each
    // attempt uniquely, and a collision reaching this point means the transition did NOT happen, not
    // that it happened before. Proceeding to merge the payload and append the audit event under that
    // assumption is exactly the bug this guard closes — the caller reported success for a revoke that
    // never touched the work order's state.
    if (!transitioned.changed) throw new Error("REVOCATION_ALREADY_APPLIED");
    this.#mergeWorkOrderPayload(workspaceId, workOrderId, {
      autoAcceptance: { ...payload.autoAcceptance, revokedAt: new Date().toISOString(), revocationReason: reason.trim() }
    });
    this.appendEvent({ ownerId: order.ownerId, workspaceId, idempotencyKey: `${idempotencyKey}:audit`,
      type: "milestone_gate.changed", entityId: workOrderId, payload: { reason: reason.trim(), change: "auto_acceptance_revoked" } });
    return transitioned;
    })["immediate"]();
  }

  refuteMilestoneRelation(workspaceId: string, relationId: string, note: string, idempotencyKey: string): void {
    // The relation write, one payload merge per affected work order, and the ledger entry were all
    // separate; two concurrent merges on the same order also lost one of the patches.
    this.#db.transaction(() => {
    const relation = this.listMilestoneRelations(workspaceId).find((item) => item.id === relationId);
    if (!relation) throw new Error("MILESTONE_RELATION_NOT_FOUND");
    const observedAt = new Date().toISOString();
    this.saveMilestoneRelation({ ...relation, status: "refuted",
      counterexample: [...relation.counterexample, { note, observedAt }], lastValidatedAt: observedAt });
    for (const order of this.listWorkOrders(workspaceId).filter((item) => item.state === "accepted")) {
      const payload = order.payload as { autoAcceptance?: { relationIds?: string[]; [key: string]: unknown } };
      if (!payload.autoAcceptance?.relationIds?.includes(relationId)) continue;
      this.#mergeWorkOrderPayload(workspaceId, order.id, {
        autoAcceptance: { ...payload.autoAcceptance, questionedAt: observedAt, questionedByRelationId: relationId }
      });
    }
    this.appendEvent({ ownerId: relation.ownerId, workspaceId, idempotencyKey,
      type: "milestone_relation.changed", entityId: relationId, payload: { note, change: "refuted" } });
    })["immediate"]();
  }

  /**
   * A day's local activity is a rolling summary, not an observation: it is rewritten as the day goes
   * on. Self-reports stay immutable (`saveEnergyObservation` ignores conflicts) because a thing a
   * person said at a moment must never be silently rewritten.
   */
  upsertDailyActivity(input: { ownerId: string; workspaceId: string; day: string; aggregate: Record<string, number>; observedAt: string }): void {
    this.#prepare(`
      INSERT INTO energy_observations (
        id, owner_id, workspace_id, source, level, confidence, aggregate_json, observed_at
      ) VALUES (?, ?, ?, 'local_activity', 'uncalibrated', 'low', ?, ?)
      ON CONFLICT(id) DO UPDATE SET aggregate_json = excluded.aggregate_json, observed_at = excluded.observed_at
    `).run(`local-activity:${input.day}`, input.ownerId, input.workspaceId,
      JSON.stringify(input.aggregate), input.observedAt);
  }

  saveEnergyObservation(observation: StoredEnergyObservation): void {
    this.#prepare(`
      INSERT INTO energy_observations (
        id, owner_id, workspace_id, source, level, confidence, aggregate_json, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(
      observation.id, observation.ownerId, observation.workspaceId, observation.source,
      observation.level, observation.confidence, JSON.stringify(observation.aggregate),
      observation.observedAt
    );
  }

  /** Absent means never asked — which is different from asked and declined. */
  getSetting(workspaceId: string, key: string): string | undefined {
    const route = workflowSettingRoute(key);
    if (route) return this.#readWorkflowSetting(workspaceId, route);
    const row = this.#prepare("SELECT value FROM settings WHERE workspace_id = ? AND key = ?")
      .get(workspaceId, key) as { value: string } | undefined;
    return row?.value;
  }

  setSetting(workspaceId: string, key: string, value: string): void {
    const route = workflowSettingRoute(key);
    if (route) { this.#db.transaction(() => this.#writeWorkflowSetting(workspaceId, route, value, "change"))(); return; }
    this.#prepare(`
      INSERT INTO settings (workspace_id, key, value, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(workspace_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(workspaceId, key, value, new Date().toISOString());
  }

  // --- Workflows (migration 27) -------------------------------------------------------------------------------------------------

  #readWorkflowSetting(workspaceId: string, route: WorkflowSettingRoute): string | undefined {
    if (route.kind === "files") {
      return (this.#prepare("SELECT value FROM workflow_files WHERE workspace_id = ? AND workflow_id = ?").get(workspaceId, route.id) as { value: string } | undefined)?.value;
    }
    const rows = (route.kind === "list"
      ? this.#prepare("SELECT data_json FROM workflows WHERE workspace_id = ? AND kind = ? ORDER BY ord, id").pluck().all(workspaceId, route.workflowKind)
      : this.#prepare("SELECT data_json FROM workflow_versions WHERE workspace_id = ? AND kind = 'grown' AND workflow_id = ? ORDER BY version").pluck().all(workspaceId, route.id)) as string[];
    return rows.length ? `[${rows.join(",")}]` : undefined;
  }

  /** The old settings value written into the tables: a whole list replaces the rows of its kind; an automation whose definition changed gets a version. */
  #writeWorkflowSetting(workspaceId: string, route: WorkflowSettingRoute, value: string, source: "import" | "change"): void {
    const at = new Date().toISOString();
    if (route.kind === "files") {
      this.#prepare(`INSERT INTO workflow_files (workspace_id, workflow_id, value, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(workspace_id, workflow_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(workspaceId, route.id, value, at);
      return;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { parsed = []; }
    const items = (Array.isArray(parsed) ? parsed : []).filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
    if (route.kind === "versions") {
      this.#prepare("DELETE FROM workflow_versions WHERE workspace_id = ? AND kind = 'grown' AND workflow_id = ?").run(workspaceId, route.id);
      const insert = this.#prepare(`INSERT OR REPLACE INTO workflow_versions (workspace_id, kind, workflow_id, version, data_json, source, note, created_at)
        VALUES (?, 'grown', ?, ?, ?, 'grown', ?, ?)`);
      items.forEach((item, index) => insert.run(workspaceId, route.id, typeof item.version === "number" ? item.version : index + 1, JSON.stringify(item),
        typeof item.replacedBecause === "string" ? item.replacedBecause : "", typeof item.at === "string" ? item.at : at));
      return;
    }
    const listed = items.filter((item) => typeof item.id === "string" && item.id);
    const ids = listed.map((item) => item.id as string);
    const gone = (this.#prepare("SELECT id FROM workflows WHERE workspace_id = ? AND kind = ?").pluck().all(workspaceId, route.workflowKind) as string[])
      .filter((id) => !ids.includes(id));
    for (const id of gone) {
      this.#prepare("DELETE FROM workflows WHERE workspace_id = ? AND kind = ? AND id = ?").run(workspaceId, route.workflowKind, id);
      if (route.workflowKind === "automation") this.#prepare("DELETE FROM workflow_versions WHERE workspace_id = ? AND kind = 'automation' AND workflow_id = ?").run(workspaceId, id);
    }
    const upsert = this.#prepare(`INSERT INTO workflows (workspace_id, kind, id, ord, data_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, kind, id) DO UPDATE SET ord = excluded.ord, data_json = excluded.data_json, updated_at = excluded.updated_at`);
    listed.forEach((item, index) => {
      upsert.run(workspaceId, route.workflowKind, item.id, index, JSON.stringify(item), at);
      if (route.workflowKind === "automation") this.#noteAutomationVersion(workspaceId, item as unknown as Automation, source, at);
    });
  }

  #noteAutomationVersion(workspaceId: string, automation: Automation, source: "import" | "change", at: string): void {
    const definition = JSON.stringify(automationDefinition(automation));
    const last = this.#prepare(`SELECT version, data_json FROM workflow_versions WHERE workspace_id = ? AND kind = 'automation' AND workflow_id = ?
      ORDER BY version DESC LIMIT 1`).get(workspaceId, automation.id) as { version: number; data_json: string } | undefined;
    if (last?.data_json === definition) return;
    this.#prepare(`INSERT INTO workflow_versions (workspace_id, kind, workflow_id, version, data_json, source, created_at) VALUES (?, 'automation', ?, ?, ?, ?, ?)`)
      .run(workspaceId, automation.id, (last?.version ?? 0) + 1, definition, last ? source : source === "import" ? "import" : "created",
        source === "import" ? (automation.updatedAt || at) : at);
  }

  /**
   * Moves the workflow settings keys still in `settings` into the workflow tables (migration 27; a restored backup or a mirror written
   * before it). A value that does not read as JSON is kept, untouched, under `workflows.unreadable.<key>` rather than dropped.
   */
  adoptLegacyWorkflowSettings(workspaceId?: string): number {
    const rows = this.#prepare(`SELECT workspace_id, key, value FROM settings WHERE (key IN ('automations', 'skills.grown')
      OR key LIKE 'skills.grown.files.%' OR key LIKE 'skills.grown.versions.%') ${workspaceId ? "AND workspace_id = ?" : ""}`)
      .all(...(workspaceId ? [workspaceId] : [])) as Array<{ workspace_id: string; key: string; value: string }>;
    for (const row of rows) {
      const route = workflowSettingRoute(row.key);
      if (!route) continue;
      let readable = route.kind === "files";
      if (!readable) { try { readable = Array.isArray(JSON.parse(row.value)); } catch { readable = false; } }
      if (readable) this.#writeWorkflowSetting(row.workspace_id, route, row.value, "import");
      else this.#prepare(`INSERT OR REPLACE INTO settings (workspace_id, key, value, updated_at) VALUES (?, ?, ?, ?)`)
        .run(row.workspace_id, `workflows.unreadable.${row.key}`, row.value, new Date().toISOString());
      this.#prepare("DELETE FROM settings WHERE workspace_id = ? AND key = ?").run(row.workspace_id, row.key);
    }
    return rows.length;
  }

  /**
   * One authorized folder's index (migration 30, the owner's 「量大以后该搬到单独的表」 of 2026-12-01): what each file was when it was read,
   * keyed by its path relative to the folder (native separators). Readers: the folder pass, the folder tools, recordings, the deliverable
   * check, the classifier, measured capacity and the onboarding board. This computer's own: not in the change feed, spared by the device
   * mirror, never merged.
   */
  folderIndex(workspaceId: string, folderId: string): Record<string, FolderIndexEntry> {
    const rows = this.#prepare("SELECT relative, size, mtime_ms, document_id, extra_json FROM folder_index WHERE workspace_id = ? AND folder_id = ?")
      .all(workspaceId, folderId) as FolderIndexRow[];
    return Object.fromEntries(rows.map((row) => [row.relative, folderEntryOf(row)]));
  }

  /** Writes a folder's index as given: changed entries rewritten, missing ones deleted, the rest untouched. */
  saveFolderIndex(workspaceId: string, folderId: string, index: Record<string, FolderIndexEntry>): void {
    this.#db.transaction(() => {
      const before = new Map((this.#prepare("SELECT relative, size, mtime_ms, document_id, extra_json FROM folder_index WHERE workspace_id = ? AND folder_id = ?")
        .all(workspaceId, folderId) as FolderIndexRow[]).map((row) => [row.relative, [row.size, row.mtime_ms, row.document_id, row.extra_json].join("|")]));
      const upsert = this.#prepare(`INSERT INTO folder_index (workspace_id, folder_id, relative, size, mtime_ms, document_id, extra_json) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, folder_id, relative) DO UPDATE SET size = excluded.size, mtime_ms = excluded.mtime_ms, document_id = excluded.document_id,
          extra_json = excluded.extra_json`);
      for (const [relative, entry] of Object.entries(index)) {
        const { size, mtimeMs, documentId, ...extra } = entry;
        const row = [Number(size) || 0, Number(mtimeMs) || 0, documentId ?? "", JSON.stringify(extra)] as const;
        if (before.get(relative) !== row.join("|")) upsert.run(workspaceId, folderId, relative, ...row);
        before.delete(relative);
      }
      const remove = this.#prepare("DELETE FROM folder_index WHERE workspace_id = ? AND folder_id = ? AND relative = ?");
      for (const relative of before.keys()) remove.run(workspaceId, folderId, relative);
    })();
  }

  /** The folder's last walk rolled up by directory (folder-tree.ts): the rules digest it was taken under and its hashes. */
  folderTree<T>(workspaceId: string, folderId: string): { rules: string; dirs: T } | undefined {
    const row = this.#prepare("SELECT rules, dirs_json FROM folder_trees WHERE workspace_id = ? AND folder_id = ?").get(workspaceId, folderId) as
      { rules: string; dirs_json: string } | undefined;
    if (!row) return undefined;
    try {
      const dirs = JSON.parse(row.dirs_json) as unknown;
      return dirs && typeof dirs === "object" && !Array.isArray(dirs) ? { rules: row.rules, dirs: dirs as T } : undefined;
    } catch { return undefined; }
  }

  saveFolderTree(workspaceId: string, folderId: string, tree: { rules: string; dirs: unknown }): void {
    this.#prepare(`INSERT INTO folder_trees (workspace_id, folder_id, rules, dirs_json, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, folder_id) DO UPDATE SET rules = excluded.rules, dirs_json = excluded.dirs_json, updated_at = excluded.updated_at`)
      .run(workspaceId, folderId, tree.rules, JSON.stringify(tree.dirs), new Date().toISOString());
  }

  /** A folder taken off the list: its index and its tree go with it. */
  deleteFolderIndex(workspaceId: string, folderId: string): void {
    this.#db.transaction(() => {
      this.#prepare("DELETE FROM folder_index WHERE workspace_id = ? AND folder_id = ?").run(workspaceId, folderId);
      this.#prepare("DELETE FROM folder_trees WHERE workspace_id = ? AND folder_id = ?").run(workspaceId, folderId);
    })();
  }

  /**
   * Moves the folder settings still in `settings` (`sources.folder.index:<id>`, `sources.folder.tree:<id>`) into their tables (migration 30;
   * a restored backup or an old mirror written before it), then deletes the keys. An unreadable value is dropped: the next pass reads the
   * folder again, which is what an unreadable index already meant.
   */
  adoptLegacyFolderSettings(workspaceId?: string): number {
    const rows = this.#prepare(`SELECT workspace_id, key, value FROM settings WHERE (key LIKE 'sources.folder.index:%' OR key LIKE 'sources.folder.tree:%')
      ${workspaceId ? "AND workspace_id = ?" : ""}`).all(...(workspaceId ? [workspaceId] : [])) as Array<{ workspace_id: string; key: string; value: string }>;
    for (const row of rows) {
      const tree = row.key.startsWith("sources.folder.tree:");
      const folderId = row.key.slice(tree ? "sources.folder.tree:".length : "sources.folder.index:".length);
      let value: unknown;
      try { value = JSON.parse(row.value); } catch { value = undefined; }
      if (value && typeof value === "object" && !Array.isArray(value)) {
        if (tree) {
          const saved = value as { rules?: unknown; dirs?: unknown };
          if (typeof saved.rules === "string" && saved.dirs && typeof saved.dirs === "object") this.saveFolderTree(row.workspace_id, folderId, { rules: saved.rules, dirs: saved.dirs });
        } else {
          const index = Object.fromEntries(Object.entries(value as Record<string, unknown>)
            .filter((entry): entry is [string, FolderIndexEntry] => Boolean(entry[1]) && typeof entry[1] === "object" && !Array.isArray(entry[1])));
          this.saveFolderIndex(row.workspace_id, folderId, { ...this.folderIndex(row.workspace_id, folderId), ...index });
        }
      }
      this.#prepare("DELETE FROM settings WHERE workspace_id = ? AND key = ?").run(row.workspace_id, row.key);
    }
    return rows.length;
  }

  listWorkflowVersions(workspaceId: string, kind: WorkflowKind, workflowId: string): StoredWorkflowVersion[] {
    return (this.#prepare(`SELECT * FROM workflow_versions WHERE workspace_id = ? AND kind = ? AND workflow_id = ? ORDER BY version`)
      .all(workspaceId, kind, workflowId) as Array<Record<string, string | number>>).map((row) => ({
      kind, workflowId, version: Number(row.version), data: JSON.parse(String(row.data_json)) as unknown, source: String(row.source) as StoredWorkflowVersion["source"],
      note: String(row.note), turnId: String(row.turn_id), createdAt: String(row.created_at) }));
  }

  /** Says why the newest version of an automation was made (a turn of its conversation, a rollback); the version itself is written by the change. */
  annotateWorkflowVersion(workspaceId: string, kind: WorkflowKind, workflowId: string, change: { source: StoredWorkflowVersion["source"]; note: string; turnId?: string }): number | undefined {
    const last = this.#prepare("SELECT MAX(version) FROM workflow_versions WHERE workspace_id = ? AND kind = ? AND workflow_id = ?").pluck().get(workspaceId, kind, workflowId) as number | null;
    if (!last) return undefined;
    this.#prepare("UPDATE workflow_versions SET source = ?, note = ?, turn_id = ? WHERE workspace_id = ? AND kind = ? AND workflow_id = ? AND version = ?")
      .run(change.source, change.note.slice(0, 600), change.turnId ?? "", workspaceId, kind, workflowId, last);
    return last;
  }

  #threadOf(row: Record<string, string> | undefined): WorkflowThread | undefined {
    return row ? { workspaceId: row.workspace_id!, id: row.id!, workflowId: row.workflow_id!, kind: row.kind as WorkflowKind, codexThreadId: row.codex_thread_id!,
      lineId: row.line_id!, title: row.title!, createdAt: row.created_at!, updatedAt: row.updated_at! } : undefined;
  }
  getWorkflowThread(workspaceId: string, id: string): WorkflowThread | undefined {
    return this.#threadOf(this.#prepare("SELECT * FROM workflow_threads WHERE workspace_id = ? AND id = ?").get(workspaceId, id) as Record<string, string> | undefined);
  }
  /** The conversation of a workflow: the oldest one made for it (a workflow has one). */
  findWorkflowThread(workspaceId: string, workflowId: string): WorkflowThread | undefined {
    return this.#threadOf(this.#prepare("SELECT * FROM workflow_threads WHERE workspace_id = ? AND workflow_id = ? ORDER BY created_at LIMIT 1")
      .get(workspaceId, workflowId) as Record<string, string> | undefined);
  }
  listWorkflowThreads(workspaceId: string): WorkflowThread[] {
    return (this.#prepare("SELECT * FROM workflow_threads WHERE workspace_id = ? ORDER BY updated_at DESC").all(workspaceId) as Array<Record<string, string>>)
      .map((row) => this.#threadOf(row)!);
  }
  saveWorkflowThread(thread: WorkflowThread): void {
    this.#prepare(`INSERT INTO workflow_threads (workspace_id, id, workflow_id, kind, codex_thread_id, line_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, id) DO UPDATE SET workflow_id = excluded.workflow_id, kind = excluded.kind, codex_thread_id = excluded.codex_thread_id,
        line_id = excluded.line_id, title = excluded.title, updated_at = excluded.updated_at`)
      .run(thread.workspaceId, thread.id, thread.workflowId, thread.kind, thread.codexThreadId, thread.lineId, thread.title.slice(0, 200), thread.createdAt, thread.updatedAt);
  }
  listWorkflowTurns(workspaceId: string, threadId: string): WorkflowTurn[] {
    return (this.#prepare("SELECT * FROM workflow_turns WHERE workspace_id = ? AND thread_id = ? ORDER BY ord").all(workspaceId, threadId) as Array<Record<string, string | number>>)
      .map((row) => ({ workspaceId, id: String(row.id), threadId, ord: Number(row.ord), role: row.role as WorkflowTurn["role"], text: String(row.text),
        items: JSON.parse(String(row.items_json)) as WorkflowTurnItem[], state: row.state as WorkflowTurn["state"], createdAt: String(row.created_at), updatedAt: String(row.updated_at) }));
  }
  /** Adds a turn at the end of its thread (`ord` given by the ledger) or rewrites one already there (a streaming answer). */
  saveWorkflowTurn(turn: Omit<WorkflowTurn, "ord" | "updatedAt"> & { ord?: number }): WorkflowTurn {
    const at = new Date().toISOString();
    const ord = turn.ord ?? (this.#prepare("SELECT ord FROM workflow_turns WHERE workspace_id = ? AND id = ?").pluck().get(turn.workspaceId, turn.id) as number | undefined)
      ?? Number(this.#prepare("SELECT COALESCE(MAX(ord), 0) + 1 FROM workflow_turns WHERE workspace_id = ? AND thread_id = ?").pluck().get(turn.workspaceId, turn.threadId));
    this.#prepare(`INSERT INTO workflow_turns (workspace_id, id, thread_id, ord, role, text, items_json, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, id) DO UPDATE SET text = excluded.text, items_json = excluded.items_json, state = excluded.state, updated_at = excluded.updated_at`)
      .run(turn.workspaceId, turn.id, turn.threadId, ord, turn.role, turn.text.slice(0, 20_000), JSON.stringify(turn.items.slice(0, 60)), turn.state, turn.createdAt, at);
    this.#prepare("UPDATE workflow_threads SET updated_at = ? WHERE workspace_id = ? AND id = ?").run(at, turn.workspaceId, turn.threadId);
    return { ...turn, ord, updatedAt: at };
  }

  /** Every setting whose key starts with one of `prefixes` (what an undo snapshot compares before and after). */
  listSettings(workspaceId: string, prefixes: readonly string[]): Map<string, string> {
    const rows = this.#prepare("SELECT key, value FROM settings WHERE workspace_id = ?").all(workspaceId) as Array<{ key: string; value: string }>;
    return new Map(rows.filter((row) => prefixes.some((prefix) => row.key.startsWith(prefix))).map((row) => [row.key, row.value]));
  }

  /** Back to never set — what undoing the first save of a setting restores. */
  deleteSetting(workspaceId: string, key: string): void {
    const route = workflowSettingRoute(key);
    if (route) { this.#db.transaction(() => this.#writeWorkflowSetting(workspaceId, route, route.kind === "files" ? "" : "[]", "change"))();
      if (route.kind === "files") this.#prepare("DELETE FROM workflow_files WHERE workspace_id = ? AND workflow_id = ?").run(workspaceId, route.id); return; }
    this.#prepare("DELETE FROM settings WHERE workspace_id = ? AND key = ?").run(workspaceId, key);
  }

  /**
   * Structured background facts per identity — current experiment/paper title, key file paths, the kind
   * of thing onboarding digs up and a capture's own compaction step keeps in sync. Lives under
   * `background.<identityId>` in the existing generic `settings` table (no migration needed, same
   * substrate `schedule.availability`/`calendar.sources` already use), as typed wrappers here rather than
   * in `apps/web/lib/crossline.ts` (where the other settings wrappers live) because both the web app
   * (reads, via `task-detail.ts`) and the worker (writes, via `background-facts-runner.ts`) need this —
   * two separate packages that can't import each other's `lib/`, but both already depend on this one.
   */
  getBackgroundFacts(workspaceId: string, identityId: string): StoredBackgroundFact[] {
    const raw = this.getSetting(workspaceId, `background.${identityId}`);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed as StoredBackgroundFact[] : [];
    } catch { return []; }
  }

  /** Merges by `key` — last-write-wins per key, not a wholesale replace, so a compaction step run against
   * one capture never erases facts an earlier capture or onboarding turn already established. */
  mergeBackgroundFacts(workspaceId: string, identityId: string,
    incoming: Array<{ key: string; value: string; why: string; sourceQuote: string }>): void {
    if (!incoming.length) return;
    const byKey = new Map(this.getBackgroundFacts(workspaceId, identityId).map((fact) => [fact.key, fact]));
    const now = new Date().toISOString();
    for (const fact of incoming) byKey.set(fact.key, { ...fact, updatedAt: now });
    this.setSetting(workspaceId, `background.${identityId}`, JSON.stringify([...byKey.values()]));
  }

  /**
   * When the person last did something themselves (docs/review-2026-10-13.md §6.1): said something in the input box, timed or confirmed
   * work, answered a question, captured or discarded something, edited a milestone, reported a step's progress or their energy. A page
   * left open is not activity, and nothing the system did on its own counts. Background spending follows this.
   */
  lastPersonActivity(workspaceId: string): string | undefined {
    return (this.#prepare(`SELECT MAX(at) AS at FROM (${PERSON_ACTIVITY_SQL})`).get({ ws: workspaceId, since: "" }) as { at: string | null }).at ?? undefined;
  }

  /**
   * Every own action of the person since `since` (ISO; "" for all), oldest first (`PERSON_ACTIVITY_SQL` says what counts). The
   * return page finds the person's last absence in the gaps between them.
   */
  personActivityTimes(workspaceId: string, since: string): string[] {
    const rows = this.#prepare(`SELECT at FROM (${PERSON_ACTIVITY_SQL}) WHERE at IS NOT NULL ORDER BY at`).all({ ws: workspaceId, since }) as Array<{ at: string }>;
    return rows.map((row) => row.at);
  }

  /** Deletes a workspace's observations from one source (the camera's, when its consent is withdrawn). Returns how many went. */
  deleteEnergyObservations(workspaceId: string, source: StoredEnergyObservation["source"]): number {
    return this.#prepare("DELETE FROM energy_observations WHERE workspace_id = ? AND source = ?").run(workspaceId, source).changes;
  }

  /** One self-reported observation taken back (an undo of the input box's 「记录精力」); other sources are never removed one by one. */
  deleteSelfReportedEnergy(workspaceId: string, id: string): boolean {
    return this.#prepare("DELETE FROM energy_observations WHERE workspace_id = ? AND id = ? AND source = 'self_report'").run(workspaceId, id).changes > 0;
  }

  /** A session written by `recordConfirmedSession` (minutes the person reported) taken back by an undo; a timed session is never removed. */
  deleteConfirmedExecution(workspaceId: string, id: string): boolean {
    return this.#prepare("DELETE FROM executions WHERE workspace_id = ? AND id = ? AND outcome = 'confirmed'").run(workspaceId, id).changes > 0;
  }

  listEnergyObservations(workspaceId: string): StoredEnergyObservation[] {
    const rows = this.#prepare(
      "SELECT * FROM energy_observations WHERE workspace_id = ? ORDER BY observed_at DESC, id"
    ).all(workspaceId) as Array<Record<string, string | null>>;
    return rows.map((row) => ({
      id: row.id!, ownerId: row.owner_id!, workspaceId: row.workspace_id!,
      source: row.source as StoredEnergyObservation["source"],
      level: row.level as StoredEnergyObservation["level"],
      confidence: row.confidence as StoredEnergyObservation["confidence"],
      aggregate: JSON.parse(row.aggregate_json!) as Record<string, number>,
      observedAt: row.observed_at!
    }));
  }


  listCapacityCommitments(workspaceId: string): CapacityCommitment[] {
    const rows = this.#prepare(
      "SELECT * FROM capacity_commitments WHERE workspace_id = ? ORDER BY id"
    ).all(workspaceId) as Array<Record<string, string | number | null>>;
    return rows.map((row) => ({
      id: String(row.id),
      ownerId: String(row.owner_id),
      workspaceId: String(row.workspace_id),
      title: String(row.title),
      minimumMinutes: Number(row.minimum_minutes),
      ...(row.source_task_id ? { sourceTaskId: String(row.source_task_id) } : {})
    }));
  }

  #mapWorkOrderRow(row: Record<string, string>): StoredWorkOrder {
    return {
      id: row.id!, ownerId: row.owner_id!, workspaceId: row.workspace_id!, identityId: row.identity_id!,
      projectId: row.project_id!, milestoneId: row.milestone_id!, intent: row.intent!, state: row.state!,
      riskTier: row.risk_tier as StoredWorkOrder["riskTier"],
      estimate: JSON.parse(row.estimate_json!) as StoredWorkOrder["estimate"],
      payload: JSON.parse(row.payload_json!)
    };
  }

  listWorkOrders(workspaceId: string): StoredWorkOrder[] {
    const rows = this.#cachedAll<Record<string, string>>("SELECT * FROM work_orders WHERE workspace_id = ? ORDER BY updated_at, id", [workspaceId]);
    return rows.map((row) => this.#mapWorkOrderRow(row));
  }

  /** Index-covered point lookup (`(workspace_id, id)` is the table's own primary key) for callers that
   * only need one work order — `task-detail.ts`'s single-id tier — instead of `listWorkOrders`'s full
   * per-workspace scan. */
  getWorkOrder(workspaceId: string, id: string): StoredWorkOrder | undefined {
    const row = this.#prepare(
      "SELECT * FROM work_orders WHERE workspace_id = ? AND id = ?"
    ).get(workspaceId, id) as Record<string, string> | undefined;
    return row ? this.#mapWorkOrderRow(row) : undefined;
  }

  saveWorkOrder(workOrder: StoredWorkOrder): void {
    this.#prepare(`
      INSERT INTO work_orders (
        id, owner_id, workspace_id, identity_id, project_id, milestone_id,
        intent, state, risk_tier, estimate_json, payload_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, id) DO UPDATE SET
        identity_id = excluded.identity_id,
        project_id = excluded.project_id,
        milestone_id = excluded.milestone_id,
        intent = excluded.intent,
        state = excluded.state,
        risk_tier = excluded.risk_tier,
        estimate_json = excluded.estimate_json,
        payload_json = excluded.payload_json,
        updated_at = excluded.updated_at
    `).run(
      workOrder.id, workOrder.ownerId, workOrder.workspaceId, workOrder.identityId,
      workOrder.projectId, workOrder.milestoneId, workOrder.intent, workOrder.state,
      workOrder.riskTier, JSON.stringify(workOrder.estimate), JSON.stringify(workOrder.payload),
      new Date().toISOString()
    );
  }

  /** Publish one backplan as a unit so a crash cannot leave half a set of draft steps. */
  saveBackplanDrafts(workspaceId: string, drafts: StoredWorkOrder[], event: LedgerEventInput): boolean {
    return this.#db.transaction(() => {
      if (this.#prepare("SELECT 1 FROM events WHERE workspace_id = ? AND idempotency_key = ?")
        .get(workspaceId, event.idempotencyKey)) return false;
      const existing = new Set(this.listWorkOrders(workspaceId).map((item) => item.id));
      if (drafts.some((draft) => draft.workspaceId !== workspaceId || draft.state !== "awaiting_plan_approval"
        || existing.has(draft.id)))
        throw new Error("BACKPLAN_DRAFT_COLLISION");
      for (const draft of drafts) this.saveWorkOrder(draft);
      this.appendEvent(event);
      return true;
    })["immediate"]();
  }

  savePlanVersion(plan: StoredPlanVersion): void {
    this.#prepare(`
      INSERT INTO plan_versions (id, owner_id, workspace_id, version, status, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, id) DO UPDATE SET status = excluded.status, payload_json = excluded.payload_json
    `).run(plan.id, plan.ownerId, plan.workspaceId, plan.version, plan.status, JSON.stringify(plan.payload), new Date().toISOString());
  }

  listPlanVersions(workspaceId: string): StoredPlanVersion[] {
    const rows = this.#prepare(
      "SELECT * FROM plan_versions WHERE workspace_id = ? ORDER BY version DESC, created_at DESC"
    ).all(workspaceId) as Array<Record<string, string | number>>;
    return rows.map((row) => ({
      id: String(row.id), ownerId: String(row.owner_id), workspaceId: String(row.workspace_id),
      version: Number(row.version), status: String(row.status) as StoredPlanVersion["status"],
      payload: JSON.parse(String(row.payload_json))
    }));
  }

  /**
   * One table of `EXPORT_TABLES` as a snapshot dumps it. Read one table at a time by the device mirror, which streams them instead of
   * holding the whole ledger (and the typed copies `exportSnapshot` adds) at once.
   */
  exportTable(workspaceId: string, tableName: ExportTable): Array<Record<string, string | number | null>> {
    type Row = Record<string, string | number | null>;
    // `principals`/`workspaces` are not workspace-scoped rows themselves — a principal is scoped by membership, a workspace by its own
    // id. `ORDER BY rowid` for the same reason `listEvents` uses it: without it SQLite may return rows in any order, so two exports of an
    // unchanged database would not compare equal.
    if (tableName === "workspaces") return this.#prepare("SELECT * FROM workspaces WHERE id = ? ORDER BY rowid").all(workspaceId) as Row[];
    if (tableName === "principals") return this.#prepare(
      "SELECT * FROM principals WHERE id IN (SELECT principal_id FROM workspace_members WHERE workspace_id = ?) ORDER BY rowid"
    ).all(workspaceId) as Row[];
    const rows = this.#prepare(`SELECT * FROM ${tableName} WHERE workspace_id = ? ORDER BY rowid`).all(workspaceId) as Row[];
    // A window title is the person's own, local, and not part of any backup: what was open stays on the machine.
    return tableName === "activity_segments" ? rows.map((row) => ({ ...row, title: "" })) : rows;
  }

  exportSnapshot(workspaceId: string): CrosslineSnapshot {
    const planVersions = this.listPlanVersions(workspaceId);
    // The typed fields below are the readable audit view; the raw `tables` dump (`EXPORT_TABLES`) is what a restore replays.
    const tables: Record<string, Array<Record<string, string | number | null>>> = Object.fromEntries(
      EXPORT_TABLES.map((tableName) => [tableName, this.exportTable(workspaceId, tableName)])
    );
    return {
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      workspaceId,
      events: this.listEvents(workspaceId),
      milestones: this.listMilestones(workspaceId),
      capacityCommitments: this.listCapacityCommitments(workspaceId),
      workOrders: this.listWorkOrders(workspaceId),
      milestoneRelations: this.listMilestoneRelations(workspaceId),
      planVersions,
      energyObservations: this.listEnergyObservations(workspaceId),
      tables
    };
  }

  /**
   * The sync cursor for one external collection.
   *
   * Stored per (provider, collection) rather than per item: a delta cursor describes a whole stream, and
   * losing it means a full re-read rather than a lost row.
   */
  saveSyncCursor(input: { ownerId: string; workspaceId: string; provider: string; collection: string; cursor: string | null }): void {
    this.#prepare(`
      INSERT INTO external_bindings (id, owner_id, workspace_id, provider, external_id, etag, sync_cursor, mode, updated_at)
      VALUES (?, ?, ?, ?, ?, NULL, ?, 'read_only', ?)
      ON CONFLICT(workspace_id, provider, external_id) DO UPDATE SET
        sync_cursor = excluded.sync_cursor, updated_at = excluded.updated_at
    `).run(`${input.workspaceId}:${input.provider}:${input.collection}`, input.ownerId, input.workspaceId,
      input.provider, input.collection, input.cursor, new Date().toISOString());
  }

  readSyncCursor(workspaceId: string, provider: string, collection: string): string | null {
    const row = this.#prepare(
      "SELECT sync_cursor FROM external_bindings WHERE workspace_id = ? AND provider = ? AND external_id = ?"
    ).get(workspaceId, provider, collection) as { sync_cursor?: string | null } | undefined;
    return row?.sync_cursor ?? null;
  }

  /** Whether any of this workspace's per-source cursors for a provider has ever recorded a real sync. */
  hasAnySyncCursor(workspaceId: string, provider: string): boolean {
    const row = this.#prepare(
      "SELECT 1 FROM external_bindings WHERE workspace_id = ? AND provider = ? AND sync_cursor IS NOT NULL LIMIT 1"
    ).get(workspaceId, provider);
    return Boolean(row);
  }

  /** Every real table in this database, so the restore path can validate against reality. */
  tableNames(): string[] {
    const rows = this.#prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string; sql: string | null }>;
    // A full-text index (and the tables SQLite keeps for it) and the passages it indexes are derived from `source_documents`: rebuilt on
    // restore, never carried in a backup (they would double its size and could disagree with the files they were cut from).
    const virtual = rows.filter((row) => /^CREATE VIRTUAL TABLE/i.test(row.sql ?? "")).map((row) => row.name);
    return rows.map((row) => row.name).filter((name) => !DERIVED_TABLES.includes(name)
      && !virtual.some((table) => name === table || name.startsWith(`${table}_`)));
  }

  #columnsOf(tableName: string): string[] {
    return (this.#prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>).map((row) => row.name);
  }

  /**
   * Rebuilds a workspace from a snapshot. This is the other half of `exportSnapshot`: a backup nobody
   * has ever restored is not a backup, it is a file.
   *
   * Restore is only ever a rebuild into an empty workspace. Merging into live rows would be
   * indistinguishable from silent corruption, and the one thing a restore must not do is damage the
   * ledger it exists to protect — so the refusal lives here, in the only code that can write, rather
   * than in a script that could be bypassed by calling this directly.
   */
  importSnapshot(snapshot: CrosslineSnapshot): Record<string, number> {
    if (snapshot.schemaVersion !== 2) throw new Error("RESTORE_SCHEMA_UNSUPPORTED");
    // A snapshot is a file read off disk, so its table and column names are untrusted input that would
    // otherwise be interpolated straight into SQL.
    const known = new Set(this.tableNames());
    const retired: Set<string> = new Set(RETIRED_TABLES);
    for (const [tableName, rows] of Object.entries(snapshot.tables)) {
      // A backup taken before migration 4 still lists the six tables that never carried a row. An
      // empty one is stepped over; one with rows is not, because the assumption behind dropping them
      // would have been wrong and skipping it would lose data without saying so.
      // A backup taken before migration 14 still carries the plan differences: they are archived as events below, not refused.
      if (!known.has(tableName) && tableName === "plan_changes") continue;
      // Derived passages are rebuilt from the documents below, whatever a snapshot carries.
      if (DERIVED_TABLES.includes(tableName)) continue;
      if (!known.has(tableName) && retired.has(tableName)) {
        if (rows.length) throw new Error("RESTORE_RETIRED_TABLE_NOT_EMPTY");
        continue;
      }
      if (!known.has(tableName)) throw new Error("RESTORE_UNKNOWN_TABLE");
      const columns = this.#columnsOf(tableName);
      const occupied = columns.includes("workspace_id")
        ? this.#prepare(`SELECT 1 FROM ${tableName} WHERE workspace_id = ? LIMIT 1`).get(snapshot.workspaceId)
        : this.#prepare(`SELECT 1 FROM ${tableName} LIMIT 1`).get();
      if (occupied) throw new Error("RESTORE_TARGET_NOT_EMPTY");
    }

    const counts: Record<string, number> = {};
    this.#db.transaction(() => {
      // Rows are replayed in whatever order the snapshot lists them, so foreign keys are checked once
      // at commit instead of demanding the importer know the dependency order between tables.
      this.#db.pragma("defer_foreign_keys = ON");
      for (const [tableName, rows] of Object.entries(snapshot.tables)) {
        if (!known.has(tableName) || DERIVED_TABLES.includes(tableName)) continue;
        counts[tableName] = rows.length;
        const first = rows[0];
        if (!first) continue;
        const allowed = new Set(this.#columnsOf(tableName));
        // A snapshot older than a migration that dropped a column still carries it. Dropping it from
        // the insert is only safe while every row's value is empty — otherwise the migration threw
        // away something real, and refusing the restore is the correct way to find that out.
        const columns = Object.keys(first).filter((column) => {
          if (allowed.has(column)) return true;
          const retiredHere: readonly string[] = RETIRED_COLUMNS[tableName] ?? [];
          if (!retiredHere.includes(column)) throw new Error("RESTORE_UNKNOWN_COLUMN");
          if (rows.some((row) => row[column] !== null && row[column] !== undefined)) {
            throw new Error("RESTORE_RETIRED_COLUMN_NOT_EMPTY");
          }
          return false;
        });
        const statement = this.#prepare(
          `INSERT INTO ${tableName} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`
        );
        for (const row of rows) statement.run(columns.map((column) => row[column] ?? null));
      }
      const changes = snapshot.tables.plan_changes ?? [];
      if (changes.length && !known.has("plan_changes")) {
        counts.plan_changes = changes.length;
        const fields = ["id", "owner_id", "workspace_id", "plan_version_id", "kind", "trigger_event_id", "explanation", "before_json", "after_json", "status"];
        this.#db.exec(`CREATE TEMP TABLE restored_plan_changes (${fields.join(" TEXT, ")} TEXT)`);
        const insert = this.#prepare(`INSERT INTO restored_plan_changes VALUES (${fields.map(() => "?").join(", ")})`);
        for (const row of changes) insert.run(fields.map((field) => row[field] ?? null));
        this.#archivePlanChangeRows("SELECT * FROM temp.restored_plan_changes");
        this.#db.exec("DROP TABLE temp.restored_plan_changes");
      }
      this.#collapsePlanVersions(snapshot.workspaceId);
      // A backup taken before migration 16 has no document numbers: they get the ones their position gave them when it was taken.
      this.#numberDocuments(snapshot.workspaceId);
      // The passage index is not in a backup: it is cut again from the restored documents.
      this.#prepare("DELETE FROM doc_chunks WHERE workspace_id = ?").run(snapshot.workspaceId);
      this.#indexDocuments(snapshot.workspaceId);
      // A backup taken before migration 27 carries the workflows as settings: moved into their tables as the migration moved them.
      this.adoptLegacyWorkflowSettings(snapshot.workspaceId);
      // A backup taken before migration 30 carries the folder indexes as settings: moved into their tables as the migration moved them.
      this.adoptLegacyFolderSettings(snapshot.workspaceId);
      // A backup or mirror written before migration 28 carries the old event names: condensed as the migration condensed them.
      condenseEventTypes(this.#db, snapshot.workspaceId);
    })();
    return counts;
  }

  /** Gives every document without a fixed `src-N` number the next ones, in upload order (migration 16 and older backups). */
  #numberDocuments(workspaceId?: string): void {
    const scope = workspaceId ? "AND workspace_id = ?" : "";
    this.#prepare(`UPDATE source_documents SET ref_no = (
        SELECT numbered.n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (PARTITION BY workspace_id ORDER BY created_at, rowid)
          + (SELECT COALESCE(MAX(ref_no), 0) FROM source_documents kept WHERE kept.workspace_id = d.workspace_id) AS n
          FROM source_documents d WHERE ref_no IS NULL) numbered WHERE numbered.r = source_documents.rowid)
      WHERE ref_no IS NULL ${scope}`).run(...(workspaceId ? [workspaceId] : []));
  }

  /** A principal by its own id: a device token names the workspace owner's, and the hosted site reads that login's email from it. */
  getPrincipal(principalId: string): StoredPrincipal | undefined {
    const row = this.#prepare("SELECT * FROM principals WHERE id = ?").get(principalId) as Record<string, string> | undefined;
    if (!row) return undefined;
    return { id: row.id!, betterAuthUserId: row.better_auth_user_id!, createdAt: row.created_at! };
  }

  getPrincipalByBetterAuthId(betterAuthUserId: string): StoredPrincipal | undefined {
    const row = this.#prepare("SELECT * FROM principals WHERE better_auth_user_id = ?")
      .get(betterAuthUserId) as Record<string, string> | undefined;
    if (!row) return undefined;
    return { id: row.id!, betterAuthUserId: row.better_auth_user_id!, createdAt: row.created_at! };
  }

  getWorkspaceMembership(principalId: string, workspaceId: string): StoredWorkspaceMember | undefined {
    const row = this.#prepare(
      "SELECT * FROM workspace_members WHERE principal_id = ? AND workspace_id = ?"
    ).get(principalId, workspaceId) as Record<string, string> | undefined;
    if (!row) return undefined;
    return {
      principalId: row.principal_id!, workspaceId: row.workspace_id!,
      role: row.role as StoredWorkspaceMember["role"], createdAt: row.created_at!
    };
  }

  /**
   * One lease per `(workspace, device)` — re-issuing (the offline workbench renews on every successful
   * sync) replaces the existing row rather than accumulating one per login, which is what the table's
   * own `UNIQUE(workspace_id, device_id)` constraint already enforces at the schema level.
   */
  issueDeviceLease(lease: { id: string; principalId: string; workspaceId: string; deviceId: string;
    issuedAt: string; expiresAt: string }): StoredDeviceLease {
    this.#prepare(`
      INSERT INTO device_leases (id, principal_id, workspace_id, device_id, issued_at, expires_at, revoked_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(workspace_id, device_id) DO UPDATE SET
        id = excluded.id, principal_id = excluded.principal_id,
        issued_at = excluded.issued_at, expires_at = excluded.expires_at, revoked_at = NULL
    `).run(lease.id, lease.principalId, lease.workspaceId, lease.deviceId, lease.issuedAt, lease.expiresAt);
    return { ...lease };
  }

  /** Every device this workspace has ever leased, newest first — what a "撤销设备" list is built from;
   * a revoked lease stays in this list (with `revokedAt` set) rather than disappearing, so the owner can
   * see it was actually revoked instead of just no longer appearing. */
  listDeviceLeases(workspaceId: string): StoredDeviceLease[] {
    const rows = this.#prepare(
      "SELECT * FROM device_leases WHERE workspace_id = ? ORDER BY issued_at DESC"
    ).all(workspaceId) as Array<Record<string, string | null>>;
    return rows.map((row) => ({
      id: row.id!, principalId: row.principal_id!, workspaceId: row.workspace_id!, deviceId: row.device_id!,
      issuedAt: row.issued_at!, expiresAt: row.expires_at!, ...(row.revoked_at ? { revokedAt: row.revoked_at } : {})
    }));
  }

  getDeviceLease(workspaceId: string, deviceId: string): StoredDeviceLease | undefined {
    const row = this.#prepare(
      "SELECT * FROM device_leases WHERE workspace_id = ? AND device_id = ?"
    ).get(workspaceId, deviceId) as Record<string, string | null> | undefined;
    if (!row) return undefined;
    return {
      id: row.id!, principalId: row.principal_id!, workspaceId: row.workspace_id!, deviceId: row.device_id!,
      issuedAt: row.issued_at!, expiresAt: row.expires_at!, ...(row.revoked_at ? { revokedAt: row.revoked_at } : {})
    };
  }

  revokeDeviceLease(workspaceId: string, deviceId: string): { changed: boolean } {
    const result = this.#prepare(
      "UPDATE device_leases SET revoked_at = ? WHERE workspace_id = ? AND device_id = ? AND revoked_at IS NULL"
    ).run(new Date().toISOString(), workspaceId, deviceId);
    return { changed: result.changes > 0 };
  }

  /** One binding per `(workspace, tailscaleLogin)` — clicking "信任这个 Tailscale 身份" again for the same
   * login updates the existing row (e.g. a later request happened to carry `nodeKey` where an earlier
   * one could not) rather than accumulating duplicates. */
  saveTailscaleBinding(binding: { id: string; principalId: string; workspaceId: string; tailscaleLogin: string;
    nodeKey?: string; createdAt: string }): StoredTailscaleBinding {
    this.#prepare(`
      INSERT INTO tailscale_bindings (id, principal_id, workspace_id, tailscale_login, node_key, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, tailscale_login) DO UPDATE SET
        id = excluded.id, principal_id = excluded.principal_id, node_key = excluded.node_key
    `).run(binding.id, binding.principalId, binding.workspaceId, binding.tailscaleLogin, binding.nodeKey ?? null, binding.createdAt);
    return { ...binding };
  }

  listTailscaleBindings(workspaceId: string): StoredTailscaleBinding[] {
    const rows = this.#prepare(
      "SELECT * FROM tailscale_bindings WHERE workspace_id = ? ORDER BY created_at"
    ).all(workspaceId) as Array<Record<string, string | null>>;
    return rows.map((row) => ({
      id: row.id!, principalId: row.principal_id!, workspaceId: row.workspace_id!,
      tailscaleLogin: row.tailscale_login!, createdAt: row.created_at!,
      ...(row.node_key ? { nodeKey: row.node_key } : {})
    }));
  }

  revokeTailscaleBinding(workspaceId: string, tailscaleLogin: string): { changed: boolean } {
    const result = this.#prepare(
      "DELETE FROM tailscale_bindings WHERE workspace_id = ? AND tailscale_login = ?"
    ).run(workspaceId, tailscaleLogin);
    return { changed: result.changes > 0 };
  }

  /** Keyed on `(workspace, execution)`, not `work_order_id`: a revoked-then-re-judged WorkOrder reuses
   * the same closed execution, so a repeat call from `evidence.accepted` is a safe no-op instead of a
   * second, double-counted observation. */
  recordDurationObservation(input: {
    ownerId: string; workspaceId: string; workOrderId: string; executionId: string;
    identityId: string; family: string;
    observedMinutes: number; wallClockMinutes: number; pauseMinutes: number; interruptionDominant: boolean;
    baseline: { p25Minutes: number; p50Minutes: number; p85Minutes: number };
    observedAt: string;
    llm?: { p50Minutes: number; p85Minutes: number } | null; actualSource?: StoredDurationObservation["actualSource"];
    contextVersion?: string; censored?: boolean;
  }): { changed: boolean } {
    const result = this.#prepare(`
      INSERT INTO duration_observations (
        id, owner_id, workspace_id, work_order_id, execution_id, identity_id, family,
        observed_minutes, wall_clock_minutes, pause_minutes, interruption_dominant,
        baseline_p25_minutes, baseline_p50_minutes, baseline_p85_minutes, observed_at, created_at,
        llm_p50_minutes, llm_p85_minutes, actual_source, context_version, censored
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, execution_id) DO NOTHING
    `).run(randomUUID(), input.ownerId, input.workspaceId, input.workOrderId, input.executionId,
      input.identityId, input.family, input.observedMinutes, input.wallClockMinutes, input.pauseMinutes,
      input.interruptionDominant ? 1 : 0, input.baseline.p25Minutes, input.baseline.p50Minutes,
      input.baseline.p85Minutes, input.observedAt, new Date().toISOString(),
      input.llm?.p50Minutes ?? null, input.llm?.p85Minutes ?? null, input.actualSource ?? "timer", input.contextVersion ?? "", input.censored ? 1 : 0);
    return { changed: result.changes > 0 };
  }

  listDurationObservations(workspaceId: string, identityId: string, family: string): StoredDurationObservation[] {
    return this.#durationRows(this.#prepare(
      "SELECT * FROM duration_observations WHERE workspace_id = ? AND identity_id = ? AND family = ? ORDER BY observed_at, id"
    ).all(workspaceId, identityId, family) as Array<Record<string, string | number>>);
  }

  /** Every observation in the workspace, oldest first — what a person-level calibration is fitted on. */
  listAllDurationObservations(workspaceId: string): StoredDurationObservation[] {
    return this.#durationRows(this.#prepare("SELECT * FROM duration_observations WHERE workspace_id = ? ORDER BY observed_at, id")
      .all(workspaceId) as Array<Record<string, string | number>>);
  }

  #durationRows(rows: Array<Record<string, string | number>>): StoredDurationObservation[] {
    return rows.map((row) => ({
      id: String(row.id), ownerId: String(row.owner_id), workspaceId: String(row.workspace_id),
      workOrderId: String(row.work_order_id), executionId: String(row.execution_id),
      identityId: String(row.identity_id), family: String(row.family),
      observedMinutes: Number(row.observed_minutes), wallClockMinutes: Number(row.wall_clock_minutes),
      pauseMinutes: Number(row.pause_minutes), interruptionDominant: Number(row.interruption_dominant) === 1,
      baselineP25Minutes: Number(row.baseline_p25_minutes), baselineP50Minutes: Number(row.baseline_p50_minutes),
      baselineP85Minutes: Number(row.baseline_p85_minutes),
      llmP50Minutes: row.llm_p50_minutes === null || row.llm_p50_minutes === undefined ? null : Number(row.llm_p50_minutes),
      llmP85Minutes: row.llm_p85_minutes === null || row.llm_p85_minutes === undefined ? null : Number(row.llm_p85_minutes),
      actualSource: (row.actual_source ?? "timer") as StoredDurationObservation["actualSource"],
      contextVersion: String(row.context_version ?? ""), censored: Number(row.censored ?? 0) === 1,
      observedAt: String(row.observed_at), createdAt: String(row.created_at)
    }));
  }

  /** One beta invite: an application, then the owner's decision, then the redemption (see `packages/db/src/invites.ts`). */
  saveInvite(invite: StoredInvite): void {
    this.#prepare(`INSERT INTO beta_invites (id, workspace_id, email, reason, status, code_hash, created_at, decided_at, redeemed_at, redeemed_workspace_id)
      VALUES (@id, @workspaceId, @email, @reason, @status, @codeHash, @createdAt, @decidedAt, @redeemedAt, @redeemedWorkspaceId)
      ON CONFLICT(id) DO UPDATE SET status = excluded.status, code_hash = excluded.code_hash, decided_at = excluded.decided_at,
        redeemed_at = excluded.redeemed_at, redeemed_workspace_id = excluded.redeemed_workspace_id`)
      .run({ codeHash: null, decidedAt: null, redeemedAt: null, redeemedWorkspaceId: null, ...invite });
  }

  /** Invites by id, applicant workspace, code hash or email (any case); newest first. */
  listInvites(filter: { id?: string; workspaceId?: string; codeHash?: string; email?: string } = {}): StoredInvite[] {
    const where = [filter.id ? "id = @id" : "", filter.workspaceId ? "workspace_id = @workspaceId" : "", filter.codeHash ? "code_hash = @codeHash" : "",
      filter.email ? "lower(email) = lower(@email)" : ""].filter(Boolean);
    const rows = this.#prepare(`SELECT * FROM beta_invites ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, rowid DESC`)
      .all(Object.fromEntries(Object.entries(filter).filter(([, value]) => value))) as Array<Record<string, string | null>>;
    return rows.map((row) => ({ id: row.id!, workspaceId: row.workspace_id!, email: row.email!, reason: row.reason ?? "",
      status: row.status as StoredInvite["status"], createdAt: row.created_at!,
      ...(row.code_hash ? { codeHash: row.code_hash } : {}), ...(row.decided_at ? { decidedAt: row.decided_at } : {}),
      ...(row.redeemed_at ? { redeemedAt: row.redeemed_at } : {}), ...(row.redeemed_workspace_id ? { redeemedWorkspaceId: row.redeemed_workspace_id } : {}) }));
  }

  listWorkspaces(): StoredWorkspace[] {
    // rowid breaks a same-millisecond tie by creation order; the random id would make "the first workspace" a coin flip.
    const rows = this.#prepare("SELECT * FROM workspaces ORDER BY created_at, rowid")
      .all() as Array<Record<string, string>>;
    return rows.map((row) => ({ id: row.id!, name: row.name!, createdAt: row.created_at! }));
  }

  /**
   * The worker runs as a background job with no request/session of its own, so it cannot get an
   * `AccessContext` from `requireAccessContext` — it loops `listWorkspaces()` and needs the owner
   * principal for each one to attribute the events it appends. Every workspace has exactly one owner
   * member (no invite path exists yet), so this is that row's `principal_id`.
   */
  getWorkspaceOwnerId(workspaceId: string): string | undefined {
    const row = this.#prepare(
      "SELECT principal_id FROM workspace_members WHERE workspace_id = ? AND role = 'owner' ORDER BY created_at LIMIT 1"
    ).get(workspaceId) as { principal_id?: string } | undefined;
    return row?.principal_id;
  }

  /**
   * The only place a principal or a workspace is ever created. Keyed on the Better Auth user id so a
   * second call for the same account — a repeated login, a retried request — returns the existing
   * principal and its existing owner workspace rather than minting a second one. Every login stays a
   * single-owner personal workspace by design; there is no invite path that adds a second member.
   */
  createPrincipalWithWorkspace(betterAuthUserId: string, workspaceName: string):
    { principal: StoredPrincipal; workspace: StoredWorkspace } {
    return this.#db.transaction(() => {
      const existing = this.getPrincipalByBetterAuthId(betterAuthUserId);
      if (existing) {
        const membership = this.#prepare(
          "SELECT workspace_id FROM workspace_members WHERE principal_id = ? AND role = 'owner' ORDER BY created_at LIMIT 1"
        ).get(existing.id) as { workspace_id: string } | undefined;
        if (!membership) throw new Error("PRINCIPAL_WITHOUT_OWNER_WORKSPACE");
        const workspaceRow = this.#prepare("SELECT * FROM workspaces WHERE id = ?")
          .get(membership.workspace_id) as Record<string, string>;
        return {
          principal: existing,
          workspace: { id: workspaceRow.id!, name: workspaceRow.name!, createdAt: workspaceRow.created_at! }
        };
      }
      const now = new Date().toISOString();
      const principal: StoredPrincipal = { id: randomUUID(), betterAuthUserId, createdAt: now };
      const workspace: StoredWorkspace = { id: randomUUID(), name: workspaceName, createdAt: now };
      this.#prepare("INSERT INTO principals (id, better_auth_user_id, created_at) VALUES (?, ?, ?)")
        .run(principal.id, principal.betterAuthUserId, principal.createdAt);
      this.#prepare("INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)")
        .run(workspace.id, workspace.name, workspace.createdAt);
      this.#prepare(
        "INSERT INTO workspace_members (principal_id, workspace_id, role, created_at) VALUES (?, ?, 'owner', ?)"
      ).run(principal.id, workspace.id, now);
      return { principal, workspace };
    })();
  }

  /**
   * What `requireAccessContext` calls on every request. The steady-state path (every request after an
   * account's first-ever login) used to cost 4 separate SQL statements — `createPrincipalWithWorkspace`'s
   * own 3-statement "principal already exists" branch, plus a redundant `getWorkspaceMembership` call
   * re-querying the exact same `workspace_members` row `createPrincipalWithWorkspace` had just read —
   * because every workspace has exactly one owner member and no invite path adds a second, that row is
   * always the same one. One indexed JOIN replaces all 4. First-ever login (the one-time path) still goes
   * through `createPrincipalWithWorkspace`'s existing transactional creation unchanged, since that path
   * runs once per account ever, not on the per-request path this method exists to speed up.
   */
  resolvePrincipalWorkspace(betterAuthUserId: string, workspaceName: string):
    { principal: StoredPrincipal; workspace: StoredWorkspace; role: StoredWorkspaceMember["role"] } {
    const fast = this.#prepare(`
      SELECT p.id AS principal_id, p.created_at AS principal_created_at, wm.role AS role,
             w.id AS workspace_id, w.name AS workspace_name, w.created_at AS workspace_created_at
      FROM principals p
      JOIN workspace_members wm ON wm.principal_id = p.id AND wm.role = 'owner'
      JOIN workspaces w ON w.id = wm.workspace_id
      WHERE p.better_auth_user_id = ?
    `).get(betterAuthUserId) as Record<string, string> | undefined;
    if (fast) {
      return {
        principal: { id: fast.principal_id!, betterAuthUserId, createdAt: fast.principal_created_at! },
        workspace: { id: fast.workspace_id!, name: fast.workspace_name!, createdAt: fast.workspace_created_at! },
        role: fast.role as StoredWorkspaceMember["role"]
      };
    }
    const { principal, workspace } = this.createPrincipalWithWorkspace(betterAuthUserId, workspaceName);
    const membership = this.getWorkspaceMembership(principal.id, workspace.id);
    if (!membership) throw new Error("PRINCIPAL_WITHOUT_OWNER_WORKSPACE");
    return { principal, workspace, role: membership.role };
  }

  /**
   * 「清空数据重新开始」: every row the workspace holds goes, as in `purgeWorkspace`, except what makes it the same account — its members,
   * device leases, Tailscale bindings and audit trail, the model spend it has run up, and the settings and events whose key or type starts
   * with one of `keep`'s prefixes (the machine-owner mark, the model connection and its conformance record). The workspace itself stays, so
   * the next page lands on an empty board and the interview, signed in as before. Returns the work orders and the stored files only this
   * workspace pointed at, for the caller to remove. `tables.spare` leaves more tables as they are and `tables.clear` empties the model spend
   * and invites too (the device mirror: docs/device-mode.md); the identity tables are never cleared.
   */
  resetWorkspace(workspaceId: string, keep: { settingPrefixes: string[]; eventTypePrefixes: string[] },
    tables: { spare?: string[]; clear?: Array<"model_usage" | "beta_invites"> } = {}): { rows: number; workOrderIds: string[]; fileUris: string[] } {
    const untouched = new Set(["workspace_members", "device_leases", "tailscale_bindings", "audit_events", "model_usage", "settings", "events", "beta_invites", ...(tables.spare ?? [])]);
    for (const name of tables.clear ?? []) untouched.delete(name);
    const kept = (value: string, prefixes: string[]) => prefixes.some((prefix) => value.startsWith(prefix));
    return this.#db.transaction(() => {
      const workOrderIds = this.#prepare("SELECT DISTINCT id FROM work_orders WHERE workspace_id = ?").pluck().all(workspaceId) as string[];
      const fileUris = this.#prepare(`SELECT DISTINCT uri FROM source_documents WHERE workspace_id = ?
        AND uri NOT IN (SELECT uri FROM source_documents WHERE workspace_id <> ?)`).pluck().all(workspaceId, workspaceId) as string[];
      const cleared = (this.#prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").pluck().all() as string[])
        .filter((name) => !untouched.has(name)
          && (this.#prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>).some((column) => column.name === "workspace_id"));
      let rows = 0;
      for (const name of cleared) rows += this.#prepare(`DELETE FROM "${name}" WHERE workspace_id = ?`).run(workspaceId).changes;
      const deleteSetting = this.#prepare("DELETE FROM settings WHERE workspace_id = ? AND key = ?");
      for (const key of this.#prepare("SELECT key FROM settings WHERE workspace_id = ?").pluck().all(workspaceId) as string[]) {
        if (!kept(key, keep.settingPrefixes)) rows += deleteSetting.run(workspaceId, key).changes;
      }
      const deleteEvents = this.#prepare("DELETE FROM events WHERE workspace_id = ? AND type = ?");
      for (const type of this.#prepare("SELECT DISTINCT type FROM events WHERE workspace_id = ?").pluck().all(workspaceId) as string[]) {
        if (!kept(type, keep.eventTypePrefixes)) rows += deleteEvents.run(workspaceId, type).changes;
      }
      return { rows, workOrderIds, fileUris };
    }).immediate();
  }

  /**
   * Deletes a workspace and everything recorded in it (the person's 「删除账号」, decided 2026-10-17): every row of every table that
   * carries this `workspace_id` — found from the schema, so a table added later is covered without a change here — then the workspace,
   * then each member principal that belongs to no other workspace. One transaction: a failure leaves the workspace whole.
   * Returns what the caller still has to remove outside this database: the Better Auth users whose principal went, the work orders
   * (their material folders) and the stored files no other workspace points at.
   */
  purgeWorkspace(workspaceId: string): { rows: number; betterAuthUserIds: string[]; workOrderIds: string[]; fileUris: string[] } {
    return this.#db.transaction(() => {
      const members = this.#prepare("SELECT principal_id FROM workspace_members WHERE workspace_id = ?").pluck().all(workspaceId) as string[];
      const workOrderIds = this.#prepare("SELECT DISTINCT id FROM work_orders WHERE workspace_id = ?").pluck().all(workspaceId) as string[];
      const fileUris = this.#prepare(`SELECT DISTINCT uri FROM source_documents WHERE workspace_id = ?
        AND uri NOT IN (SELECT uri FROM source_documents WHERE workspace_id <> ?)`).pluck().all(workspaceId, workspaceId) as string[];
      const tables = (this.#prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").pluck().all() as string[])
        .filter((name) => (this.#prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>).some((column) => column.name === "workspace_id"));
      let rows = 0;
      for (const name of tables) rows += this.#prepare(`DELETE FROM "${name}" WHERE workspace_id = ?`).run(workspaceId).changes;
      rows += this.#prepare("DELETE FROM workspaces WHERE id = ?").run(workspaceId).changes;
      const betterAuthUserIds: string[] = [];
      for (const principalId of members) {
        if (this.#prepare("SELECT 1 FROM workspace_members WHERE principal_id = ? LIMIT 1").get(principalId)) continue;
        const row = this.#prepare("SELECT better_auth_user_id FROM principals WHERE id = ?").get(principalId) as { better_auth_user_id: string } | undefined;
        if (row) betterAuthUserIds.push(row.better_auth_user_id);
        rows += this.#prepare("DELETE FROM principals WHERE id = ?").run(principalId).changes;
      }
      return { rows, betterAuthUserIds, workOrderIds, fileUris };
    }).immediate();
  }

  appendAuditEvent(event: Omit<StoredAuditEvent, "id" | "createdAt">): StoredAuditEvent {
    const record: StoredAuditEvent = { ...event, id: randomUUID(), createdAt: new Date().toISOString() };
    this.#prepare(`
      INSERT INTO audit_events
        (id, principal_id, workspace_id, role, auth_method, request_id, idempotency_key,
         codex_thread_id, codex_turn_id, codex_call_id, action, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id, record.principalId, record.workspaceId, record.role, record.authMethod, record.requestId,
      record.idempotencyKey ?? null, record.codexThreadId ?? null, record.codexTurnId ?? null,
      record.codexCallId ?? null, record.action, JSON.stringify(record.payload), record.createdAt
    );
    return record;
  }

  /**
   * What makes a row of `tableName` unique — its primary key and each unique index, as column lists — and whether its id is numbered by
   * SQLite (AUTOINCREMENT, global to the file). The device mirror uses it to drop a mirrored row that would clash with one the device keeps.
   */
  tableKeys(tableName: string): { unique: string[][]; autoNumbered: boolean } {
    if (!this.tableNames().includes(tableName)) throw new Error("UNKNOWN_TABLE");
    const columns = this.#prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string; pk: number }>;
    const primary = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk).map((column) => column.name);
    const indexes = (this.#prepare(`PRAGMA index_list("${tableName}")`).all() as Array<{ name: string; unique: number }>).filter((index) => index.unique)
      .map((index) => (this.#prepare(`PRAGMA index_info("${index.name}")`).all() as Array<{ name: string | null }>).map((column) => column.name ?? ""));
    const sql = String(this.#prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").pluck().get(tableName) ?? "");
    return { unique: [...(primary.length ? [primary] : []), ...indexes.filter((key) => key.every(Boolean))], autoNumbered: /AUTOINCREMENT/i.test(sql) };
  }

  /** A consistent copy of the whole file while it is in use (SQLite's online backup). */
  async backupTo(file: string): Promise<void> {
    await this.#db.backup(file);
  }

  /**
   * Changes whenever anything is written to the ledger, by this connection (`total_changes()`) or any other (`data_version`, e.g. the
   * worker): two reads, for caching what is derived from the ledger until it changes.
   */
  changeToken(): string {
    const dataVersion = this.#prepare("PRAGMA data_version").pluck().get();
    const ownChanges = this.#prepare("SELECT total_changes()").pluck().get();
    // A table created or dropped by this connection moves neither of the two above; the store's own row cache must not outlive it.
    const schema = this.#prepare("PRAGMA schema_version").pluck().get();
    return `${String(dataVersion)}:${String(ownChanges)}:${String(schema)}`;
  }

  /**
   * The change feed's triggers (docs/plans/realtime-sync-1128.md §2.1): every insert, update and delete on a workspace's rows writes the
   * row's key to `row_changes`. Found from the schema, so a new table is covered the day it exists; a trigger whose table changed is
   * written again. Idempotent; the tables in `CHANGE_FEED_SKIPPED_TABLES` and tables with no key get none. Returns how many it keeps.
   */
  installChangeFeed(): number {
    if (!this.#hasTable("row_changes")) return 0;
    const at = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
    const wanted = new Map<string, string>();
    for (const table of this.tableNames()) {
      if (CHANGE_FEED_SKIPPED_TABLES.includes(table) || !this.#columnsOf(table).includes("workspace_id")) continue;
      const key = this.tableKeys(table).unique[0];
      if (!key?.length) continue;
      const keyOf = (side: string) => `json_array(${key.map((column) => `${side}."${column}"`).join(", ")})`;
      const row = (side: string, op: string) =>
        `INSERT INTO row_changes (workspace_id, table_name, pk_json, op, at) VALUES (${side}.workspace_id, '${table}', ${keyOf(side)}, '${op}', ${at});`;
      wanted.set(`rc_${table}_i`, `CREATE TRIGGER rc_${table}_i AFTER INSERT ON "${table}" BEGIN ${row("NEW", "u")} END`);
      // A key or workspace that changes leaves its old key behind as a delete.
      wanted.set(`rc_${table}_u`, `CREATE TRIGGER rc_${table}_u AFTER UPDATE ON "${table}" BEGIN ${row("NEW", "u")} INSERT INTO row_changes `
        + `(workspace_id, table_name, pk_json, op, at) SELECT OLD.workspace_id, '${table}', ${keyOf("OLD")}, 'd', ${at} `
        + `WHERE ${keyOf("OLD")} <> ${keyOf("NEW")} OR OLD.workspace_id <> NEW.workspace_id; END`);
      wanted.set(`rc_${table}_d`, `CREATE TRIGGER rc_${table}_d AFTER DELETE ON "${table}" BEGIN ${row("OLD", "d")} END`);
    }
    const existing = new Map((this.#prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, 3) = 'rc_'")
      .all() as Array<{ name: string; sql: string }>).map((trigger) => [trigger.name, trigger.sql]));
    const same = [...wanted].every(([name, sql]) => existing.get(name) === sql) && [...existing.keys()].every((name) => wanted.has(name));
    if (same) return wanted.size;
    this.#db.transaction(() => {
      for (const [name, sql] of existing) if (wanted.get(name) !== sql) this.#db.exec(`DROP TRIGGER IF EXISTS "${name}"`);
      for (const [name, sql] of wanted) if (existing.get(name) !== sql) this.#db.exec(sql);
    }).immediate();
    return wanted.size;
  }

  /** Drops the feed's rows older than `days` (seven by default). */
  pruneChanges(days = 7, now = new Date()): number {
    if (!this.#hasTable("row_changes")) return 0;
    return this.#prepare("DELETE FROM row_changes WHERE at < ?").run(new Date(now.getTime() - days * 86_400_000).toISOString()).changes;
  }

  /** Whether this file writes the change feed: its triggers are installed on the hosted beta only. */
  hasChangeFeed(): boolean {
    return Boolean(this.#prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, 3) = 'rc_' LIMIT 1").pluck().get());
  }

  /** The last number the feed handed out (0 before the first change): what a whole snapshot is taken at. */
  changeSeq(): number {
    if (!this.#hasTable("row_changes")) return 0;
    return Number(this.#prepare("SELECT seq FROM sqlite_sequence WHERE name = 'row_changes'").pluck().get() ?? 0);
  }

  /** One workspace's last `limit` feed rows, newest first, with their keys (what `lastTravellingSeq` looks through). */
  latestChanges(workspaceId: string, limit = 200): Array<{ seq: number; table: string; key: Record<string, string | number | null> }> {
    if (!this.#hasTable("row_changes")) return [];
    const rows = this.#prepare("SELECT seq, table_name, pk_json FROM row_changes WHERE workspace_id = ? ORDER BY seq DESC LIMIT ?")
      .all(workspaceId, limit) as Array<{ seq: number; table_name: string; pk_json: string }>;
    const known = new Set(this.tableNames());
    return rows.filter((row) => known.has(row.table_name)).map((row) => {
      const columns = this.tableKeys(row.table_name).unique[0] ?? [];
      const values = JSON.parse(row.pk_json) as Array<string | number | null>;
      return { seq: row.seq, table: row.table_name, key: Object.fromEntries(columns.map((column, index) => [column, values[index] ?? null])) };
    });
  }

  /**
   * One workspace's changes after `since`, at most `limit` feed rows, each key once with the row as it is now (`op: "d"` when it is
   * gone). `reset` when `since` lies outside what the feed still holds — pruned past it, or a ledger replaced under it — and the reader
   * must take a whole snapshot again. Read in one transaction, so the rows and `seq` agree.
   */
  changesSince(workspaceId: string, since: number, limit = 500): { seq: number; reset: boolean; more: boolean;
    changes: Array<{ table: string; op: "u" | "d"; key: Record<string, string | number | null>; row?: Record<string, string | number | null> }> } {
    return this.#db.transaction(() => {
      const current = this.changeSeq();
      const lowest = Number(this.#prepare("SELECT MIN(seq) FROM row_changes").pluck().get() ?? current + 1);
      if (since > current || since < lowest - 1) return { seq: current, reset: true, more: false, changes: [] };
      const feed = this.#prepare("SELECT seq, table_name, pk_json FROM row_changes WHERE workspace_id = ? AND seq > ? ORDER BY seq LIMIT ?")
        .all(workspaceId, since, limit) as Array<{ seq: number; table_name: string; pk_json: string }>;
      const latest = new Map<string, { table: string; values: Array<string | number | null> }>();
      for (const item of feed) {
        const id = JSON.stringify([item.table_name, item.pk_json]);
        latest.delete(id);
        latest.set(id, { table: item.table_name, values: JSON.parse(item.pk_json) as Array<string | number | null> });
      }
      const known = new Set(this.tableNames());
      const changes = [...latest.values()].filter(({ table }) => known.has(table)).map(({ table, values }) => {
        const columns = this.tableKeys(table).unique[0] ?? [];
        const key = Object.fromEntries(columns.map((column, index) => [column, values[index] ?? null]));
        const row = this.rowByKey(table, key);
        return row && row.workspace_id === workspaceId ? { table, op: "u" as const, key, row } : { table, op: "d" as const, key };
      });
      // A full batch says there is more; an empty one moves the reader to the feed's end, past other workspaces' changes.
      return { seq: feed.length === limit ? feed[feed.length - 1]!.seq : current, reset: false, more: feed.length === limit, changes };
    })();
  }

  /** The row of `table` whose columns equal `key`, or undefined. Names are checked against the schema. */
  rowByKey(table: string, key: Record<string, string | number | null>): Record<string, string | number | null> | undefined {
    if (!this.tableNames().includes(table)) throw new Error("UNKNOWN_TABLE");
    const columns = new Set(this.#columnsOf(table));
    const names = Object.keys(key);
    if (!names.length || names.some((name) => !columns.has(name))) throw new Error("UNKNOWN_COLUMN");
    return this.#prepare(`SELECT * FROM "${table}" WHERE ${names.map((name) => `"${name}" IS ?`).join(" AND ")}`)
      .get(...names.map((name) => key[name] ?? null)) as Record<string, string | number | null> | undefined;
  }

  /**
   * Writes rows a linked device received from the change feed: each upsert replaces whatever row it clashes with on a key (the server is
   * the authority), each delete removes the row with that key. A table or column this copy does not know is refused by name, as a
   * restore refuses it. A changed document's passages are cut again. The caller holds the transaction.
   */
  applyRows(table: string, upserts: Array<Record<string, string | number | null>>, deletes: Array<Record<string, string | number | null>>): void {
    if (!this.tableNames().includes(table)) throw new Error(`RESTORE_UNKNOWN_TABLE:${table}`);
    const columns = new Set(this.#columnsOf(table));
    const where = (names: string[]) => names.map((name) => `"${name}" IS ?`).join(" AND ");
    for (const key of deletes) {
      const names = Object.keys(key);
      if (!names.length || names.some((name) => !columns.has(name))) throw new Error(`RESTORE_UNKNOWN_COLUMN:${table}`);
      if (table === "source_documents" && typeof key.id === "string") this.#prepare("DELETE FROM doc_chunks WHERE document_id = ?").run(key.id);
      this.#prepare(`DELETE FROM "${table}" WHERE ${where(names)}`).run(...names.map((name) => key[name] ?? null));
    }
    for (const row of upserts) {
      const names = Object.keys(row);
      const unknown = names.find((name) => !columns.has(name));
      if (unknown) throw new Error(`RESTORE_UNKNOWN_COLUMN:${table}.${unknown}`);
      this.#prepare(`INSERT OR REPLACE INTO "${table}" (${names.map((name) => `"${name}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
        .run(...names.map((name) => row[name] ?? null));
      if (table === "source_documents" && typeof row.id === "string" && typeof row.workspace_id === "string") {
        this.#prepare("DELETE FROM doc_chunks WHERE document_id = ?").run(row.id);
        this.#indexDocument(row.workspace_id, row.id);
      }
    }
  }

  close(): void {
    this.#db.close();
  }
}
