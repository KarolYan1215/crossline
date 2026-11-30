import "server-only";
import { NOTES_SESSION } from "@crossline/db";
import { ACTIONS, type AccessContext } from "@crossline/core";
import { getStore } from "./crossline";
import { tOf } from "./locale";
import { recentOps, undoOp } from "./undo";
import type { Card } from "./conversation";

/** A reply still being written is never taken back under the worker (`conversationTurn` marks it `working` for at most this long). */
const WORKING_MS = 16 * 60_000;

export type WithdrawLineOutcome =
  | { ok: true; text: string; undone: string[] }
  | { ok: false; code: "LINE_NOT_FOUND" | "WITHDRAW_NOT_LAST" | "WITHDRAW_RUNNING" | "UNDO_FAILED" }
  | { ok: false; code: "WITHDRAW_NOT_UNDOABLE"; blocking: string[] };

/**
 * The person's 「撤回」 of their last line to 小帮手 (2026-11-29): what the reply did is undone (each done item by its operation, through the
 * undo log), the line and its reply leave the conversation, and the thread forgets them — the next turn starts a thread from what the
 * ledger still holds. Refused while the reply is written or looked at again, and refused whole, with the list, when something it did
 * cannot be undone (it had effects outside the app, or its 24 hours are over). Each undo is the ledger's `op.undone`; the deletion itself
 * adds no event (no reader would read it).
 */
export function withdrawLine(ctx: AccessContext, messageId: string, now = new Date()): WithdrawLineOutcome {
  const store = getStore();
  const t = tOf(ctx);
  const line = store.getConversationMessage(ctx.workspaceId, messageId);
  if (!line || line.role !== "person") return { ok: false, code: "LINE_NOT_FOUND" };
  const messages = store.listConversationMessages(ctx.workspaceId, line.conversationId);
  const after = messages.slice(messages.findIndex((message) => message.id === line.id) + 1);
  if (after.some((message) => message.role === "person")) return { ok: false, code: "WITHDRAW_NOT_LAST" };
  const reply = after.find((message) => message.role === "assistant");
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

  store.deleteConversationMessages(ctx.workspaceId, [...ids]);
  store.setConversationThread(ctx.workspaceId, line.conversationId, null);
  return { ok: true, text: line.text, undone: labels };
}
