import { resolveAccessContext } from "../../../../lib/access-guard";
import { isCrossSiteWrite } from "../../../../lib/same-origin";
import { withdrawLine } from "../../../../lib/conversation-withdraw";

/** `{messageId}`: the person's 「撤回」 of one of their lines to 小帮手 and its reply (2026-11-29, any line since 2026-11-30; lib/conversation-withdraw.ts). */
export async function POST(request: Request) {
  if (isCrossSiteWrite(request)) return Response.json({ ok: false, code: "REQUEST_FORBIDDEN" }, { status: 403 });
  const access = await resolveAccessContext(request);
  if ("response" in access) return access.response;
  const body = (await request.json().catch(() => ({}))) as { messageId?: unknown };
  if (typeof body.messageId !== "string" || !body.messageId) return Response.json({ ok: false, code: "LINE_NOT_FOUND" }, { status: 400 });
  const result = await withdrawLine(access.ctx, body.messageId);
  return Response.json(result, { status: result.ok ? 200 : result.code === "LINE_NOT_FOUND" ? 404 : 409 });
}
