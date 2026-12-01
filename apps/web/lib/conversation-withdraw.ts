import "server-only";
import { NOTES_SESSION, type CrosslineStore } from "@crossline/db";
import { ACTIONS, type AccessContext } from "@crossline/core";
import { getStore } from "./crossline";
import { requestCodexSupervisor } from "./codex-runtime";
import { tOf } from "./locale";
import { recentOps, undoOp } from "./undo";
import type { Card } from "./conversation";

/** A reply still being written is never taken back under the worker (`conversationTurn` marks it `working` for at most this long). */
const WORKING_MS = 16 * 60_000;

export type WithdrawLineOutcome =
  | { ok: true; text: string; undone: string[] }
  | { ok: false; code: "LINE_NOT_FOUND" | "WITHDRAW_RUNNING" | "UNDO_FAILED" }
  | { ok: false; code: "WITHDRAW_NOT_UNDOABLE"; blocking: string[] };

/**
 * The person's 「撤回」 of one exchange with 小帮手 — a line and its reply, anywhere in the conversation (2026-11-29 for the last one; any one
 * since 2026-11-30): what the reply did is undone (each done item by its operation, through the undo log), what it still offered goes
 * with its card, the line and its reply leave the conversation, and the lines after it stay. The conversation's thread is kept and told
 * natively (`thread/inject_items` through the worker, `/v1/conversation/withdrawn`) to treat the two as never said; only when that cannot be
 * done does the next turn start a thread from what the conversation still holds. Refused while the reply is written or looked at again, and
 * refused whole, with the list, when something it did cannot be undone (it had effects outside the app, or its 24 hours are over). Each
 * undo is the ledger's `op.undone`; the deletion itself adds no event (no reader would read it).
 */
export async function withdrawLine(ctx: AccessContext, messageId: string, now = new Date()): Promise<WithdrawLineOutcome> {
  const store = getStore();
  const t = tOf(ctx);
  const line = store.getConversationMessage(ctx.workspaceId, messageId);
  if (!line || line.role !== "person") return { ok: false, code: "LINE_NOT_FOUND" };
  const messages = store.listConversationMessages(ctx.workspaceId, line.conversationId);
  const after = messages.slice(messages.findIndex((message) => message.id === line.id) + 1);
  // The line's reply: the first one after it, before the person's next line.
  const next = after.findIndex((message) => message.role === "person");
  const reply = (next < 0 ? after : after.slice(0, next)).find((message) => message.role === "assistant");
  const card = reply?.payload.card as Card | undefined;
  if ((reply?.payload.working && now.getTime() - Date.parse(reply.createdAt) < WORKING_MS) || card?.reviewing) return { ok: false, code: "WITHDRAW_RUNNING" };

  // What the reply did, checked whole before anything is undone: one that cannot be leaves everything as it was.
  const undoable = new Set(recentOps(ctx, now).map((op) => op.id));
  const undone = new Set(store.listEvents(ctx.workspaceId, { type: "op.undone" }).map((event) => event.entityId));
  const done = (card?.items ?? []).map((item, index) => ({ item, action: card!.actions[index] })).filter(({ item }) => item.state === "done");
  const blocking = done.filter(({ item }) => !item.opId || (!undoable.has(item.opId) && !undone.has(item.opId)))
    .map(({ action }) => action ? `${t(ACTIONS[action.action].label)}：${action.summary}` : t("一项已执行的操作"));
  if (blocking.length) return { ok: false, code: "WITHDRAW_NOT_UNDOABLE", blocking };
  const labels: string[] = [];
  for (const { item } of [...done].reverse()) {
    if (!item.opId || undone.has(item.opId)) continue;
    const result = undoOp(ctx, item.opId);
    if (!result.ok) return { ok: false, code: "UNDO_FAILED" };
    labels.push(result.label);
  }

  // A card this line corrected waits again, and the correction it taught is forgotten.
  if (card?.corrects) {
    const corrected = [...messages.slice(0, messages.indexOf(line))].reverse().find((message) => (message.payload.card as Card | undefined)?.items
      .some((item) => item.state === "dismissed" && item.message === t("已由后一句更正")));
    const previous = corrected?.payload.card as Card | undefined;
    if (corrected && previous) {
      store.updateConversationPayload(ctx.workspaceId, corrected.id, { ...corrected.payload, card: { ...previous,
        items: previous.items.map((item) => item.state === "dismissed" && item.message === t("已由后一句更正") ? { state: "pending" as const } : item) } });
      for (const preference of store.listPreferences(ctx.workspaceId).filter((item) => item.source === "correction" && item.refId === `conv:${corrected.id}`))
        store.deletePreference(ctx.workspaceId, preference.id);
    }
  }
  // A line kept for the extraction to read (said in passing, or beside a card the person closed) is taken back from it too.
  const ids = new Set([line.id, ...(reply ? [reply.id] : [])]);
  for (const note of store.listOnboardingMessages(ctx.workspaceId, NOTES_SESSION))
    if (ids.has(String((note.content as { source?: { id?: string } }).source?.id ?? ""))) store.withdrawOnboardingMessages(ctx.workspaceId, NOTES_SESSION, note.seq, now.toISOString(), note.seq);

  // The items it still offered go with its card: nothing pending is left to carry out.
  store.deleteConversationMessages(ctx.workspaceId, [...ids]);
  const thread = store.getConversation(ctx.workspaceId, line.conversationId)?.codexThreadId;
  if (thread && !await tellThread(ctx, line.conversationId, line.text, reply?.text ?? "")) {
    store.setConversationThread(ctx.workspaceId, line.conversationId, null);
    forgetConciergeThread(store, ctx.workspaceId, thread);
  }
  return { ok: true, text: line.text, undone: labels };
}

/**
 * The 小帮手's continuous thread is named in the worker's book (`concierge.threads`, apps/worker/src/concierge.ts) as well as on the
 * conversation row: a thread that could not be told is dropped from the book too, so no later turn continues it.
 */
function forgetConciergeThread(store: CrosslineStore, workspaceId: string, threadId: string): void {
  try {
    const book = JSON.parse(store.getSetting(workspaceId, "concierge.threads") ?? "null") as { main?: string | null; named?: Record<string, string> } | null;
    if (!book) return;
    if (book.main === threadId) book.main = null;
    for (const [id, thread] of Object.entries(book.named ?? {})) if (thread === threadId) delete book.named![id];
    store.setSetting(workspaceId, "concierge.threads", JSON.stringify(book));
  } catch { /* nothing to forget */ }
}

/** The worker tells the conversation's thread (`thread/inject_items`); false when it could not (no runtime, the thread gone), and the thread is let go. */
async function tellThread(ctx: AccessContext, conversationId: string, said: string, replied: string): Promise<boolean> {
  try {
    const answer = await requestCodexSupervisor<{ told?: boolean }>(ctx, "/v1/conversation/withdrawn", { method: "POST", headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(60_000), body: JSON.stringify({ conversationId, said, replied }) });
    return answer?.told === true;
  } catch { return false; }
}
