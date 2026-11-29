import "server-only";
import { readCompletionOutcome, type AccessContext, type CommandEnvelope } from "@crossline/core";
import {
  addCapturedTaskWithId, completeWorkOrderExecution, pauseWorkOrderExecution, resumeWorkOrderExecution, startWorkOrderExecution,
  stopWorkOrderExecutionAt, type ExecutionResult
} from "./crossline";
import { analyzeNewCapturesInBackground, extractBackgroundFactsInBackground } from "./capture-followups";
import { replayTime } from "./replay-time";
import { readChecklistAnswers, readEvidence, readReport } from "./execution-input";

/**
 * The writes a command envelope may carry (`POST /api/commands`): the browser's own offline queue (`app/offline-queue.ts`) and, since
 * 2026-11-28, a linked computer's offline outbox (docs/plans/realtime-sync-1128.md §4.2) — 记一下, the timer, completing, confirming a
 * block, a line to 小帮手, putting off a decision. Nothing else is ever done from a queue: every other write needs the site now.
 */
export const COMMAND_TYPES = [
  "task.capture", "work_order.start", "work_order.pause", "work_order.resume", "work_order.stop_at", "work_order.complete",
  "block.confirm", "ask.snooze", "conversation.note"
] as const;
export type CommandType = (typeof COMMAND_TYPES)[number];
export type CommandOutcome = { status: number; body: Record<string, unknown> };

const ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const CONFIRM_KINDS = new Set(["as_planned", "over", "under", "not_done"]);

// A queued command can be replayed long after it was written — another device, or the web UI itself,
// may have already moved the same work order on by the time this one reaches the server. Every one of
// these functions already refuses to blindly apply an action the work order's current state cannot
// support (`EXECUTION_NOT_ACTIVE`, `NO_ACTIVE_EXECUTION`, …) rather than corrupting it; the status
// mapping below is what turns that typed refusal into the same 409 the online execution route already
// uses, so the offline queue can tell "the object changed underneath this command" (→ conflicts store)
// apart from "the input itself was invalid" (→ dead letter).
type WorkOrderCommand = (ctx: AccessContext, payload: Record<string, unknown>, at: string | undefined) => ExecutionResult | { ok: false; code: string };
const workOrderCommands: Record<string, WorkOrderCommand> = {
  "work_order.start": (ctx, payload, at) => startWorkOrderExecution(ctx, String(payload.workOrderId ?? ""), at),
  "work_order.pause": (ctx, payload, at) => pauseWorkOrderExecution(ctx, String(payload.workOrderId ?? ""), String(payload.reason ?? ""), at),
  "work_order.resume": (ctx, payload, at) => resumeWorkOrderExecution(ctx, String(payload.workOrderId ?? ""), at),
  "work_order.stop_at": (ctx, payload) => typeof payload.at === "string" && Number.isFinite(Date.parse(payload.at))
    ? stopWorkOrderExecutionAt(ctx, String(payload.workOrderId ?? ""), { at: payload.at }, String(payload.reason ?? ""))
    : { ok: false, code: "STOP_TIME_INVALID" },
  "work_order.complete": (ctx, payload, at) => {
    const evidence = readEvidence(payload.evidence);
    const checklistAnswers = readChecklistAnswers(payload.checklistAnswers);
    if (!evidence || !checklistAnswers) return { ok: false, code: "INVALID_EVIDENCE_CLAIM" };
    return completeWorkOrderExecution(ctx, String(payload.workOrderId ?? ""), evidence, checklistAnswers, at, readReport(payload), readCompletionOutcome(payload.outcome));
  }
};
const BAD_INPUT = new Set(["INTERRUPTION_REASON_REQUIRED", "INVALID_EVIDENCE_CLAIM", "STOP_TIME_INVALID"]);

/** Runs one envelope already checked for scope. 409 means the thing it acts on moved on since it was written; 400/404 that it never could. */
export async function runCommand(ctx: AccessContext, command: CommandEnvelope): Promise<CommandOutcome> {
  const payload = (command.payload ?? {}) as Record<string, unknown>;
  const at = replayTime(command.createdAt);
  const accepted: CommandOutcome = { status: 200, body: { accepted: true, clientCommandId: command.clientCommandId } };
  if (command.type === "task.capture") {
    const title = String(payload.title ?? "").trim();
    const context = String(payload.context ?? "").trim();
    if (!title || title.length > 240 || context.length > 500) return { status: 400, body: { code: "INVALID_TASK_INPUT" } };
    addCapturedTaskWithId(ctx, { title, context }, command.clientCommandId, command.clientCommandId);
    extractBackgroundFactsInBackground(ctx, title, context);
    analyzeNewCapturesInBackground(ctx);
    return accepted;
  }
  if (command.type in workOrderCommands) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(String(payload.workOrderId ?? ""))) return { status: 404, body: { code: "WORK_ORDER_NOT_FOUND" } };
    let result: ReturnType<WorkOrderCommand>;
    try { result = workOrderCommands[command.type]!(ctx, payload, at); }
    catch (error) { return { status: 409, body: { code: error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : "EXECUTION_FAILED" } }; }
    if (result.ok) return accepted;
    return { status: result.code === "WORK_ORDER_NOT_FOUND" ? 404 : BAD_INPUT.has(result.code) ? 400 : 409, body: { code: result.code } };
  }
  if (command.type === "block.confirm") {
    const kind = String(payload.kind ?? "");
    if (!ID.test(String(payload.messageId ?? "")) || !CONFIRM_KINDS.has(kind)) return { status: 400, body: { code: "CONFIRM_ANSWER_INVALID" } };
    const { confirmBlock } = await import("./confirm");
    const minutes = Number(payload.minutes ?? 0);
    const result = confirmBlock(ctx, String(payload.messageId), { kind: kind as "as_planned", ...(Number.isFinite(minutes) && minutes > 0 ? { minutes } : {}),
      ...(payload.useActivity === true ? { useActivity: true } : {}) }, at ? new Date(at) : new Date());
    if (result.ok) return accepted;
    // The block is gone or was answered elsewhere meanwhile: the thing moved on, not a bad input.
    return { status: 409, body: { code: result.code } };
  }
  if (command.type === "ask.snooze") {
    const choice = payload.choice;
    if (!ID.test(String(payload.askId ?? "")) || (choice !== "tomorrow" && choice !== "week")) return { status: 400, body: { code: "INVALID_SNOOZE" } };
    const { snoozeAsk } = await import("./asks");
    const result = snoozeAsk(ctx, String(payload.askId), choice, at ? new Date(at) : undefined);
    return result.ok ? accepted : { status: 409, body: { code: result.code } };
  }
  if (command.type === "conversation.note") {
    const text = String(payload.text ?? "").trim().slice(0, 4000);
    if (!text) return { status: 400, body: { code: "INPUT_EMPTY" } };
    const { conversationTurn } = await import("./conversation");
    await conversationTurn(ctx, { text, mentions: [], page: { kind: "", entityId: "" } }, at ? new Date(at) : new Date());
    return accepted;
  }
  return { status: 400, body: { code: "COMMAND_TYPE_NOT_ALLOWED" } };
}
