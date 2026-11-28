import "server-only";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { AccessContext } from "@crossline/core";
import { requireAccessContext } from "@crossline/auth";
import { getAuth } from "./auth";
import { getStore } from "./crossline";
import { currentLocalAccount, isLocalInstall } from "./local-install";
import { timed } from "./sections";
import { loginFor } from "./safe-next";
import { forwardToPrimary, replicaAccess } from "./replica";

/** On an installed copy every session is checked against the account the machine's Codex still holds. */
const localAccount = () => isLocalInstall() ? currentLocalAccount : undefined;

export type ResolvedRoute = { ctx: AccessContext } | { response: Response };

/**
 * The one call every mutating (and now every reading) API route makes to turn a `Request` into an
 * `AccessContext`, right after `isCrossSiteWrite`. Early-return shape copied from
 * `apps/web/app/api/work-orders/[id]/guard.ts`'s `rejectUnsafeRequest` — same convention, but this one
 * hands back `ctx` on success instead of `undefined`, because every caller needs it next.
 */
export async function resolveAccessContext(request: Request): Promise<ResolvedRoute> {
  // A write forwarded from a linked computer's own page (lib/replica.ts): the device token, not a session.
  const replica = replicaAccess(request);
  if (replica) return replica;
  const result = await requireAccessContext(getAuth(), getStore(), request, localAccount());
  if ("ctx" in result) {
    // On a linked computer the write is the hosted site's to run; its answer is returned in place of the route's.
    const forwarded = await forwardToPrimary(request, result.ctx);
    return forwarded ? { response: forwarded } : { ctx: result.ctx };
  }
  const status = result.error === "UNAUTHENTICATED" ? 401 : 403;
  return { response: Response.json({ ok: false, code: result.error }, { status }) };
}

/**
 * The Server Component equivalent: there is no `Request` to read, only the incoming headers Next.js
 * exposes via `next/headers`. A page that calls this is unreachable without a session — `redirect`
 * throws internally, so nothing after the call runs unauthenticated, the same way `notFound()` works.
 */
export async function requireSessionContext(): Promise<AccessContext> {
  const incoming = await headers();
  const request = new Request("http://internal.invalid/", { headers: incoming });
  const result = await timed("session", () => requireAccessContext(getAuth(), getStore(), request, localAccount()));
  if ("ctx" in result) return result.ctx;
  redirect(loginFor(incoming.get("x-crossline-path")));
}
