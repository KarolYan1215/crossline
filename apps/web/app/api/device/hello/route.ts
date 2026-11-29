import { authUserEmail } from "@crossline/auth";
import { getAuth } from "../../../../lib/auth";
import { getStore } from "../../../../lib/crossline";
import { deviceAccess } from "../../../../lib/device";

/**
 * A linked computer checking its token before it keeps it (docs/device-mode.md): ok and the email of the account the token belongs to,
 * or 401. The email goes only to a valid token's bearer and is only that account's own, so the computer can say which account its
 * ledger would become before the first mirror replaces it.
 */
export async function GET(request: Request) {
  const access = deviceAccess(request, { needsKey: false });
  if ("response" in access) return access.response;
  const userId = getStore().getPrincipal(access.ctx.principalId)?.betterAuthUserId;
  // `getAuth` throws while sign-in is not configured: the answer is then without an email, and the computer asks before linking.
  const email = userId ? await (async () => authUserEmail(getAuth(), userId))().catch(() => undefined) : undefined;
  return Response.json({ ok: true, ...(email ? { email } : {}) });
}
