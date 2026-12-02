import { FLYWHEEL_OUTPUT_SCHEMA, keepFlywheelExpansion, validateFlywheelExpansion, type FlywheelContext, type FlywheelExpansion }
  from "@crossline/core";
import { runCodexSkill, webResearchBlocker, type CodexRpcBoundary } from "@crossline/codex";
import type { CrosslineStore } from "@crossline/db";
import { createHash } from "node:crypto";

import { ownerOf } from "./owner";
export const FLYWHEEL_SKILL = "crossline:crossline-cross-line-planner:flywheel";

const INSTRUCTIONS = "Search the public web at night for what would help finish the person's approved milestones. Each finding names one "
  + "supplied milestoneId and cites the page you read, the date you read it and what would make it stale. A relation joins two DIFFERENT "
  + "supplied milestones on different lines, only when what you read gives a concrete reason one helps the other, with the claim in "
  + "`explanation`, what would show it wrong in `refutedWhen`, and the source. Everything is a candidate the person decides; propose no tasks "
  + "or milestones and invent no sources. Returning nothing is a valid answer. Return only the requested JSON.";

export function buildFlywheelContext(store: CrosslineStore, workspaceId: string): FlywheelContext {
  const milestones = store.listMilestones(workspaceId).filter((item) => item.status === "approved");
  const orders = store.listWorkOrders(workspaceId);
  return {
    version: "crossline.flywheel.v1",
    openMilestones: milestones.map((milestone) => ({
      id: milestone.id, identityId: milestone.identityId, title: milestone.title,
      successCriteria: milestone.successCriteria
    })),
    recentOutputs: orders
      .filter((order) => order.state === "accepted")
      .slice(-20)
      .map((order) => ({ milestoneId: order.milestoneId, intent: order.intent, acceptedAt: "" }))
  };
}

/**
 * A night whose context is the same as the last searched night's, within this many days, searches nothing (the owner, 2026-12-01: token
 * cuts). The same milestones and the same finished work searched again a night later mostly find the same pages; a week on, the web has
 * moved, so it searches anyway.
 */
export const FLYWHEEL_UNCHANGED_DAYS = 7;

/** What a night produced, for its `job.ran` event: the context's hash is what the next night compares with. */
export type FlywheelOutcome = { proposals: number; contextHash: string; unchanged?: true };

export const flywheelContextHash = (context: FlywheelContext): string => createHash("sha256").update(JSON.stringify(context)).digest("hex").slice(0, 32);

/** The last night that searched (not one skipped as unchanged): its context hash and when. */
function lastSearched(store: CrosslineStore, workspaceId: string): { hash: string; at: number } | undefined {
  const event = store.listEvents(workspaceId, { type: "job.ran", job: "flywheel.nightly" }).reverse().find((item) => {
    const payload = item.payload as { state?: string; contextHash?: string; unchanged?: boolean };
    return payload.state === "done" && payload.contextHash && !payload.unchanged;
  });
  return event ? { hash: (event.payload as { contextHash: string }).contextHash, at: Date.parse(event.createdAt) } : undefined;
}

/**
 * Runs the nightly expansion and stores whatever it found as evidence rows against their milestone.
 *
 * Findings are stored, never acted on: they are reading material for the morning, and anything that
 * would change the plan still goes through the same approval the rest of the system uses.
 */
export function createFlywheelExpander(store: CrosslineStore, workspaceId: string, cwd: string,
  getClient: () => CodexRpcBoundary | undefined, now: () => Date = () => new Date()) {
  return async function expand(): Promise<FlywheelOutcome> {
    const client = getClient();
    if (!client) throw new Error("CODEX_SUPERVISOR_UNAVAILABLE");
    const missing = webResearchBlocker();
    if (missing) throw new Error(missing.code);
    const context = buildFlywheelContext(store, workspaceId);
    const contextHash = flywheelContextHash(context);
    if (!context.openMilestones.length) return { proposals: 0, contextHash };
    const last = lastSearched(store, workspaceId);
    if (last?.hash === contextHash && now().getTime() - last.at < FLYWHEEL_UNCHANGED_DAYS * 86_400_000) return { proposals: 0, contextHash, unchanged: true };

    const result = await runCodexSkill<FlywheelExpansion>(client, context, {
      skillName: FLYWHEEL_SKILL,
      cwd,
      developerInstructions: INSTRUCTIONS,
      outputSchema: FLYWHEEL_OUTPUT_SCHEMA,
      // Reaching the public web is the whole point of this Skill; its input is the person's milestones, so through `web_research`.
      webResearch: true,
      prepareInput: () => context,
      validateOutput: (output) => validateFlywheelExpansion(output, context),
      softAccept: (rejection, output) => keepFlywheelExpansion(output, context, rejection.message),
      onAudit: () => {},
      timeoutMs: 60 * 60_000
    });
    if (!result.ok) throw new Error(result.blocker.code);

    const day = new Date().toISOString().slice(0, 10);
    for (const [index, finding] of result.output.findings.entries()) {
      store.appendEvent({
        ownerId: ownerOf(store, workspaceId), workspaceId,
        idempotencyKey: `flywheel:finding:${day}:${index}`,
        type: "insight.changed", entityId: finding.milestoneId,
        payload: { ...finding, change: "found" }
      });
    }

    // Relations land as candidates only. Nothing here decides anything: a candidate is a question for
    // the weekly review, and `rankCandidates` orders them by counted facts rather than by the model's
    // own sense of how good its suggestion was.
    const existing = new Map(store.listMilestoneRelations(workspaceId).map((relation) => [relation.id, relation]));
    let proposed = 0;
    for (const relation of result.output.relations) {
      // A stable id, so the same relation proposed on two nights updates one row instead of filling
      // the pool with copies of itself.
      const id = `flywheel:${relation.fromMilestoneId}->${relation.toMilestoneId}:${relation.kind}`;
      const current = existing.get(id);
      // Never overwrite a decision the user already made, and never resurrect something the evidence
      // refuted. A nightly job that quietly un-approves relations would make the review meaningless.
      if (current && current.status !== "candidate") continue;
      store.saveMilestoneRelation({
        id, ownerId: ownerOf(store, workspaceId), workspaceId,
        fromMilestoneId: relation.fromMilestoneId, toMilestoneId: relation.toMilestoneId,
        kind: relation.kind, status: "candidate",
        evidence: [{ uri: relation.sourceUrl, source: relation.sourceTitle, observedAt: relation.retrievedAt }],
        // Counterexamples belong to the gate and to the user, so a re-proposal never clears them.
        counterexample: current?.counterexample ?? [],
        costMinutes: current?.costMinutes ?? null,
        lastValidatedAt: relation.retrievedAt,
        explanation: relation.explanation,
        refutedWhen: relation.refutedWhen
      });
      store.appendEvent({
        ownerId: ownerOf(store, workspaceId), workspaceId,
        idempotencyKey: `flywheel:relation:${day}:${id}`,
        type: "milestone_relation.changed", entityId: id, payload: { ...relation, change: "proposed" }
      });
      proposed += 1;
    }
    return { proposals: result.output.findings.length + proposed, contextHash };
  };
}
