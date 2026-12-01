import { DEVICE_TOKEN_SETTING, LOGIN_VAULT_SETTING, RUNTIME_OWNER_SETTING, readLoginVault, type LoginVaultEntry } from "@crossline/core";
import { applicationProfile, assistantAvailable, nodeComputeOn, profileUsage, readFormRuns, readKit } from "@crossline/db";
import type { ApplyKit } from "@crossline/core";
import type { ApplyItem, ApplyRun } from "../app/settings/apply-card";
import type { CardFile } from "../app/settings/apply-kit-card";
import { getStore } from "./crossline";
import { devicePrimaryUrl } from "./device-mode";
import { isHostedBeta } from "./hosting";

/** An account whose forms the form service fills: the machine owner's, or one whose own computer is a compute node (docs/compute-node.md). */
export function formsAccount(workspaceId: string): boolean {
  const store = getStore();
  return store.getSetting(workspaceId, RUNTIME_OWNER_SETTING) === "1" || assistantAvailable(store, workspaceId) || nodeComputeOn(store, workspaceId);
}

/** A computer linked to this account: this page is that computer's own (device mode), or the hosted account has one paired. */
export function linkedComputer(workspaceId: string): boolean {
  return Boolean(devicePrimaryUrl()) || (isHostedBeta() && Boolean(getStore().getSetting(workspaceId, DEVICE_TOKEN_SETTING)));
}

/** Who sees and edits the 代填隐私卡: an account whose forms are filled, or one with a linked computer. */
export const applyCardAccount = (workspaceId: string): boolean => formsAccount(workspaceId) || linkedComputer(workspaceId);

/**
 * The settings page's 代填隐私卡 (renamed from 报名资料卡 on 2026-12-01; docs/opportunity-agent.md §12): the profile as the form filler
 * reads it — a sensitive item only as held — its files, and every registration run, shortened to what the card shows. Shown to an account
 * whose forms are filled, and to one with a linked computer (on the hosted site and on that computer's own page): the plain items and the
 * files are the hosted ledger's, mirrored to the computer, so both pages show and edit the same card.
 */
export function loadApplyCard(workspaceId: string): { items: ApplyItem[]; runs: ApplyRun[]; screen: boolean; kit: ApplyKit; logins: LoginVaultEntry[];
  files: CardFile[]; fills: boolean } | undefined {
  const store = getStore();
  const fills = formsAccount(workspaceId);
  if (!fills && !linkedComputer(workspaceId)) return undefined;
  const usage = profileUsage(store, workspaceId);
  const items: ApplyItem[] = applicationProfile(store, workspaceId).map((item) => ({ slot: item.slot, sensitive: item.sensitive, present: item.present,
    ...(item.sensitive || item.value === undefined ? {} : { value: item.value }), usedBy: (usage[item.slot] ?? []).map((use) => ({ title: use.title, at: use.at })) }));
  const runs: ApplyRun[] = readFormRuns(store, workspaceId).slice(0, 30).map((run) => ({
    id: run.id, title: run.opportunity.title, host: run.host, state: run.state, pageNo: run.pageNo,
    ...(run.stoppedFor ? { stoppedFor: run.stoppedFor } : {}), ...(run.stopDetail ? { stopDetail: run.stopDetail } : {}), ...(run.missingSlot ? { missingSlot: run.missingSlot } : {}),
    heldBecause: run.heldBecause ?? [], checklist: (run.checklist ?? []).map((item) => ({ field: item.field, shown: item.shown })),
    problems: (run.check?.problems ?? []).map((item) => item.field ? `${item.field}: ${item.problem}` : item.problem),
    injections: run.pages.reduce((sum, page) => sum + page.injections.length, 0),
    refused: run.pages.reduce((sum, page) => sum + page.actions.filter((action) => action.verdict === "refuse").length, 0),
    shots: run.screenshots.length, ...(run.confirmation?.quote ? { confirmation: run.confirmation.quote } : {}), ...(run.submittedBy ? { submittedBy: run.submittedBy } : {}),
    calendar: Boolean(run.calendarEventId), updatedAt: run.updatedAt
  }));
  const kit = readKit(store, workspaceId);
  const wanted = new Set([items.find((item) => item.slot === "resume")?.value, ...kit.documents.map((item) => item.documentId)].filter((id): id is string => Boolean(id)));
  const files = store.listSourceDocuments(workspaceId).filter((doc) => wanted.has(doc.id)).map((doc) => ({ id: doc.id, fileName: doc.fileName }));
  // The web cannot see the worker's screen; the worker refuses a queue without one, which the card says when it happens.
  // Saved website logins by host only (§5): the username and password are in the worker's secret store, never here.
  return { items, runs, screen: process.env.CROSSLINE_PUBLIC_BETA !== "1", kit, files, fills,
    logins: readLoginVault(store.getSetting(workspaceId, LOGIN_VAULT_SETTING)) };
}
