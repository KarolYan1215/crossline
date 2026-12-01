import { NextResponse } from "next/server";
import { getStore } from "../../../../lib/crossline";
import { resolveAccessContext } from "../../../../lib/access-guard";
import { isCrossSiteWrite } from "../../../../lib/same-origin";
import { LAYOUT_SETTING, parseLayout, withClass, type ClassLayout, type DeviceClass } from "../../../ui/layout-model";

/** The person's layout, both device classes (app/ui/layout-model.ts). Read by the shell on every page and when a tab comes back. */
export async function GET(request: Request) {
  const access = await resolveAccessContext(request);
  if ("response" in access) return access.response;
  return NextResponse.json({ layout: parseLayout(getStore().getSetting(access.ctx.workspaceId, LAYOUT_SETTING)) },
    { headers: { "cache-control": "no-store" } });
}

/**
 * One class's layout replaced: `{device, layout}` after a drag, a key or the scale control; `{device, layout: null}` for 恢复默认布局.
 * Not undoable and not an event: it is how the screen is arranged, not a decision about the work.
 */
export async function PUT(request: Request) {
  if (isCrossSiteWrite(request)) return NextResponse.json({ ok: false, code: "REQUEST_FORBIDDEN" }, { status: 403 });
  const access = await resolveAccessContext(request);
  if ("response" in access) return access.response;
  const body = await request.json().catch(() => null) as { device?: unknown; layout?: unknown } | null;
  const device = body?.device === "phone" || body?.device === "desktop" ? body.device as DeviceClass : null;
  if (!device || (body?.layout !== null && (typeof body?.layout !== "object" || Array.isArray(body.layout))))
    return NextResponse.json({ ok: false, code: "INVALID_LAYOUT" }, { status: 400 });
  const store = getStore();
  const next = withClass(parseLayout(store.getSetting(access.ctx.workspaceId, LAYOUT_SETTING)), device, body.layout as ClassLayout | null);
  store.setSetting(access.ctx.workspaceId, LAYOUT_SETTING, JSON.stringify(next));
  return NextResponse.json({ ok: true, layout: next });
}
