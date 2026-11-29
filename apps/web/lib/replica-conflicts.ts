import "server-only";
import { localStamp, type AccessContext, type Ask, type CommandEnvelope } from "@crossline/core";
import { effectiveSchedulePreferences, getStore } from "./crossline";
import { runCommand } from "./commands";
import { tFor } from "./i18n";
import { localeFor } from "./locale";

/**
 * What a linked computer did while it was offline and the site refused when it came back (docs/plans/realtime-sync-1128.md §4.2): a
 * 409, because the thing it acts on moved on meanwhile — completed offline here, discarded on the phone. It is neither applied over the
 * newer state nor dropped without a word: it waits on 待确认 as one `replica_conflict` card each, and the person picks 「再试一次」 (run it
 * again against the state now) or 「不要了」.
 *
 * Kept in the setting `replica.conflicts` (reader: `replicaConflictAsks` and `answerReplicaConflict` here; written only by
 * `/api/commands` for a replica's command). Home: 待确认 — a decision only the person can make about something they already did.
 * It saves the attention a silently lost or silently applied offline action would cost later.
 */
export const REPLICA_CONFLICTS_SETTING = "replica.conflicts";
const KEEP = 50;

export type ReplicaConflict = { command: CommandEnvelope; code: string; at: string };

const read = (workspaceId: string): ReplicaConflict[] => {
  try { return JSON.parse(getStore().getSetting(workspaceId, REPLICA_CONFLICTS_SETTING) ?? "[]") as ReplicaConflict[]; } catch { return []; }
};
const write = (workspaceId: string, list: ReplicaConflict[]) => {
  if (list.length) getStore().setSetting(workspaceId, REPLICA_CONFLICTS_SETTING, JSON.stringify(list.slice(-KEEP)));
  else getStore().deleteSetting(workspaceId, REPLICA_CONFLICTS_SETTING);
};

export function listReplicaConflicts(workspaceId: string): ReplicaConflict[] { return read(workspaceId); }

export function recordReplicaConflict(ctx: AccessContext, command: CommandEnvelope, code: string, at = new Date()): void {
  const list = read(ctx.workspaceId).filter((item) => item.command.clientCommandId !== command.clientCommandId);
  write(ctx.workspaceId, [...list, { command, code, at: at.toISOString() }]);
}

const payloadOf = (command: CommandEnvelope) => (command.payload ?? {}) as Record<string, unknown>;

/** What the person did offline, in a few words. */
function described(ctx: AccessContext, command: CommandEnvelope): string {
  const t = tFor(localeFor(ctx));
  const payload = payloadOf(command);
  const order = typeof payload.workOrderId === "string" ? getStore().listWorkOrders(ctx.workspaceId).find((item) => item.id === payload.workOrderId) : undefined;
  const title = order?.intent ?? t("一个任务");
  switch (command.type) {
    case "work_order.start": return t("开始计时「{{title}}」", { title });
    case "work_order.pause": return t("暂停「{{title}}」", { title });
    case "work_order.resume": return t("继续「{{title}}」", { title });
    case "work_order.stop_at": return t("结束计时「{{title}}」", { title });
    case "work_order.complete": return t("完成「{{title}}」", { title });
    case "block.confirm": return t("确认一个时间块");
    case "ask.snooze": return t("暂缓一个待决");
    case "conversation.note": return t("给小帮手留言");
    default: return t("记一下：{{title}}", { title: String(payload.title ?? "").slice(0, 60) });
  }
}

/** The site's state now, for the thing the command acts on. */
function stateNow(ctx: AccessContext, command: CommandEnvelope, code: string): string {
  const t = tFor(localeFor(ctx));
  const payload = payloadOf(command);
  const order = typeof payload.workOrderId === "string" ? getStore().listWorkOrders(ctx.workspaceId).find((item) => item.id === payload.workOrderId) : undefined;
  if (command.type.startsWith("work_order.")) {
    if (!order) return t("这个任务已经不在了");
    if (order.state === "archived") return t("这个任务已被丢弃或归档");
    if (order.state === "accepted" || order.state === "evidence_review") return t("这个任务已经完成");
    if (order.state === "active") return t("这个任务正在计时");
    return t("这个任务的状态已经变了");
  }
  return t("它要处理的东西已经变了（{{code}}）", { code });
}

export function replicaConflictAsks(ctx: AccessContext): Ask[] {
  const t = tFor(localeFor(ctx));
  return read(ctx.workspaceId).map((conflict) => {
    const what = described(ctx, conflict.command);
    return { id: `replica:${conflict.command.clientCommandId}`, kind: "replica_conflict", entityId: conflict.command.clientCommandId, urgency: "soon",
      raisedAt: conflict.at, fingerprint: `${conflict.command.clientCommandId}:${conflict.code}`,
      title: t("离线时的操作没有照做：{{what}}", { what }),
      why: t("这台电脑离线时（{{at}}）{{what}}；联网后{{now}}，所以没有覆盖现在的状态。", { at: localStamp(conflict.command.createdAt, effectiveSchedulePreferences(ctx).preferences.timeZone), what,
        now: stateNow(ctx, conflict.command, conflict.code) }),
      options: [
        { id: "retry", label: t("再试一次"), detail: t("按现在的状态再做一次") },
        { id: "drop", label: t("不要了"), detail: t("丢掉这条，什么都不改") }
      ] } satisfies Ask;
  });
}

/** 「再试一次」 runs the command again now (another 409 keeps the card, with the new reason); 「不要了」 drops it. */
export async function answerReplicaConflict(ctx: AccessContext, ask: Ask, optionId: string): Promise<{ ok: true } | { ok: false; code: string }> {
  const list = read(ctx.workspaceId);
  const conflict = list.find((item) => item.command.clientCommandId === ask.entityId);
  if (!conflict) return { ok: false, code: "ASK_NOT_FOUND" };
  if (optionId === "drop") { write(ctx.workspaceId, list.filter((item) => item !== conflict)); return { ok: true }; }
  if (optionId !== "retry") return { ok: false, code: "ASK_OPTION_UNKNOWN" };
  const outcome = await runCommand(ctx, conflict.command);
  if (outcome.status === 409) {
    recordReplicaConflict(ctx, conflict.command, String(outcome.body.code ?? "CONFLICT"));
    return { ok: false, code: String(outcome.body.code ?? "CONFLICT") };
  }
  write(ctx.workspaceId, read(ctx.workspaceId).filter((item) => item.command.clientCommandId !== ask.entityId));
  return outcome.status < 300 ? { ok: true } : { ok: false, code: String(outcome.body.code ?? "COMMAND_FAILED") };
}
