import "server-only";
import type { CrosslineStore } from "@crossline/db";

/**
 * A token that moves whenever this account's data moves (2026-11-29, 「所有地方的响应都应该是实时的」): an open page asks for it every
 * few seconds (`/api/live`, `LiveRefresh`) and draws its data again when it changed — a write by the worker, another device, the mirror
 * on a linked computer, the optimal plan landing. Where the change feed runs (the hosted site, docs/plans/realtime-sync-1128.md), its
 * last number for this workspace, so other accounts' writes move nothing; elsewhere (one person's computer) the ledger's own change
 * token, which any write moves. Reading it writes nothing.
 */
export function liveToken(store: CrosslineStore, workspaceId: string): string {
  if (store.changeSeq() > 0) return `f${store.latestChanges(workspaceId, 1)[0]?.seq ?? 0}`;
  return `t${store.changeToken()}`;
}
