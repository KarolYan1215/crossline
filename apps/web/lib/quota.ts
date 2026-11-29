import "server-only";
import type { AccessContext, CostSignal } from "@crossline/core";
import { requestCodexSupervisor } from "./codex-runtime";
import { devicePrimaryUrl } from "./device-mode";
import { isHostedBeta } from "./hosting";

/**
 * The account's own quota as the worker reads it (`/v1/codex/cost`): how much of each window is gone and when it resets. Settings
 * showed only the app's token counts, so the person could not see how close background work was to pausing. Bounded, because a
 * settings page must not wait on a worker that is down; any failure reads as unavailable with its reason, never as "0% used".
 *
 * On a linked computer (a live replica, docs/plans/realtime-sync-1128.md §2.3) the quota is the site's, whose worker spends it: read
 * there (`/api/runtime/quota`, forwarded through this computer's worker), not from the device server, which has no Codex to ask.
 */
export async function readQuota(ctx: AccessContext): Promise<CostSignal> {
  try {
    if (!isHostedBeta() && devicePrimaryUrl()) {
      const { forwardToPrimary } = await import("./replica");
      const timeout = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 4_000));
      const answer = await Promise.race([forwardToPrimary(new Request("http://replica.local/api/runtime/quota"), ctx), timeout]);
      if (!answer?.ok) return { available: false, reason: "primary unreachable" };
      return await answer.json() as CostSignal;
    }
    return await requestCodexSupervisor<CostSignal>(ctx, "/v1/codex/cost", { signal: AbortSignal.timeout(2_500) });
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message.slice(0, 120) : "worker unreachable" };
  }
}
