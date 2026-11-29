import { validateCommandEnvelope } from "@crossline/core";
import { resolveAccessContext } from "../../../lib/access-guard";
import { isCrossSiteWrite } from "../../../lib/same-origin";
import { localeFor } from "../../../lib/locale";
import { runCommand } from "../../../lib/commands";
import { markSeen, seenBefore } from "../../../lib/device";
import { recordReplicaConflict } from "../../../lib/replica-conflicts";

/**
 * One queued command (`lib/commands.ts`). From a linked computer's offline outbox (`authMethod: "replica"`, docs/plans/realtime-sync-1128.md
 * §4.2) its `clientCommandId` is the idempotency key: a command the site already took answers `duplicate: true` without running again, and
 * one refused because what it acts on moved on (409) waits on 待确认 for the person (`replica-conflicts.ts`) instead of being lost.
 */
export async function POST(request: Request) {
  if (isCrossSiteWrite(request)) return Response.json({ code: "REQUEST_FORBIDDEN" }, { status: 403 });
  const access = await resolveAccessContext(request);
  if ("response" in access) return access.response;
  const { ctx } = access;
  const validation = validateCommandEnvelope(await request.json().catch(() => null), localeFor(ctx));
  if (!validation.ok) return Response.json(validation.blocker, { status: 400 });
  const command = validation.command;
  // The envelope's ownerId/workspaceId is the client's own claim, replayed from its offline outbox —
  // it proves nothing by itself. The session `ctx` above is the actual authority; this check only
  // catches a stale queue replaying commands recorded under a different account than the one now signed in.
  if (command.ownerId !== ctx.principalId || command.workspaceId !== ctx.workspaceId) {
    return Response.json({ code: "COMMAND_SCOPE_MISMATCH" }, { status: 403 });
  }
  const replica = ctx.authMethod === "replica";
  const key = `command:${command.clientCommandId}`;
  if (replica && seenBefore(ctx.workspaceId, key)) return Response.json({ accepted: true, duplicate: true, clientCommandId: command.clientCommandId });
  const outcome = await runCommand(ctx, command);
  if (replica && outcome.status === 409) {
    recordReplicaConflict(ctx, command, String(outcome.body.code ?? "CONFLICT"));
    markSeen(ctx.workspaceId, key);
    return Response.json({ ...outcome.body, conflict: true }, { status: 409 });
  }
  if (replica && outcome.status < 300) markSeen(ctx.workspaceId, key);
  return Response.json(outcome.body, { status: outcome.status });
}
