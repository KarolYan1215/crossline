import { APPLICATION_SLOTS, isSensitiveSlot, slotValueProblem, type ApplicationSlot } from "@crossline/core";
import { removeProfileFact, saveProfileFact } from "@crossline/db";
import { applyCardAccount, formsAccount } from "../../../../lib/apply-profile";
import { getStore } from "../../../../lib/crossline";
import { serviceProxy } from "../../../../lib/service-proxy";
import { writeGuard } from "../../agent/guard";

/**
 * One item of the 代填隐私卡 (docs/opportunity-agent.md §12). For an account the form service fills, saving goes to the worker: a
 * sensitive item to the secret store of the computer that holds it, the rest as a confirmed fact; a run waiting on this item goes on.
 * For an account with a linked computer whose forms are not filled yet (2026-12-01), a plain item is saved here as the same fact, so
 * the card can be kept on either page; a sensitive one still goes to the worker, which answers that it needs the computer.
 * The résumé is a file: its value is the id of one of the account's own source documents, never a path.
 */
async function target(request: Request, context: { params: Promise<{ slot: string }> }) {
  const guard = await writeGuard(request);
  if ("response" in guard) return guard;
  const { slot } = await context.params;
  if (!(slot in APPLICATION_SLOTS)) return { response: Response.json({ ok: false, code: "INVALID_REQUEST" }, { status: 400 }) };
  if (!applyCardAccount(guard.ctx.workspaceId)) return { response: Response.json({ ok: false, code: "FORMS_OWNER_ONLY" }, { status: 403 }) };
  const typed = slot as ApplicationSlot;
  return { ...guard, slot: typed, direct: !isSensitiveSlot(typed) && !formsAccount(guard.ctx.workspaceId) };
}

export async function POST(request: Request, context: { params: Promise<{ slot: string }> }) {
  const found = await target(request, context);
  if ("response" in found) return found.response;
  const { ctx, body, slot, direct } = found;
  const value = typeof body.value === "string" ? body.value.slice(0, 500) : "";
  if (slot === "resume" && !getStore().listSourceDocuments(ctx.workspaceId).some((doc) => doc.id === value)) {
    return Response.json({ ok: false, code: "PROFILE_FILE_UNKNOWN" }, { status: 400 });
  }
  if (!direct) return serviceProxy(ctx, `/v1/apply-profile/${slot}`, { method: "POST", body: { value, sourceRef: "settings" } });
  const problem = slotValueProblem(slot, value);
  if (problem) return Response.json({ ok: false, code: problem }, { status: 400 });
  saveProfileFact(getStore(), ctx.workspaceId, slot, value, "settings");
  return Response.json({ ok: true });
}

export async function DELETE(request: Request, context: { params: Promise<{ slot: string }> }) {
  const found = await target(request, context);
  if ("response" in found) return found.response;
  const { ctx, slot, direct } = found;
  if (!direct) return serviceProxy(ctx, `/v1/apply-profile/${slot}`, { method: "DELETE" });
  return Response.json({ ok: removeProfileFact(getStore(), ctx.workspaceId, slot) });
}
