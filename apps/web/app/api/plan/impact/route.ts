import { validateAvailability } from "@crossline/core";
import { tOf } from "../../../../lib/locale";
import { normalizeParams } from "@crossline/planner";
import { applyChange, previewChange, type Change } from "../../../../lib/impact";
import { resolveAccessContext } from "../../../../lib/access-guard";
import { isCrossSiteWrite } from "../../../../lib/same-origin";
import { withUndo } from "../../../../lib/undo";

const CHANGE_LABEL: Record<string, string> = { estimate: "修改时长", estimate_delta: "修改时长", due: "修改截止日", defer: "推迟开始",
  availability: "修改可用时段", params: "修改排程参数", weight: "修改重要性", shares: "修改主线份额", move_block: "改时间" };

const parse = (value: unknown): Change | undefined => {
  const body = value as Partial<Record<string, unknown>> | undefined;
  if (body?.kind === "availability") {
    try { return { kind: "availability", windows: validateAvailability(body.windows), ...(typeof body.timeZone === "string" ? { timeZone: body.timeZone } : {}) }; }
    catch { return undefined; }
  }
  if (body?.kind === "params") return { kind: "params", params: normalizeParams(body.params) };
  if (body?.kind === "weight" && typeof body.milestoneId === "string" && typeof body.weight === "number" && Number.isFinite(body.weight))
    return { kind: "weight", milestoneId: body.milestoneId, weight: Math.max(0, Math.min(100, Math.round(body.weight))) };
  if (body?.kind === "shares" && body.shares && typeof body.shares === "object")
    return { kind: "shares", shares: Object.fromEntries(Object.entries(body.shares as Record<string, unknown>)
      .filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]))) };
  if (typeof body?.workOrderId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.workOrderId)) return undefined;
  if (body.kind === "estimate" && typeof body.p50Minutes === "number")
    return { kind: "estimate", workOrderId: body.workOrderId, p50Minutes: body.p50Minutes, ...(typeof body.stepId === "string" ? { stepId: body.stepId } : {}) };
  if (body.kind === "estimate_delta" && typeof body.deltaMinutes === "number")
    return { kind: "estimate_delta", workOrderId: body.workOrderId, deltaMinutes: body.deltaMinutes, ...(typeof body.stepId === "string" ? { stepId: body.stepId } : {}) };
  if (body.kind === "due" && typeof body.date === "string") return { kind: "due", workOrderId: body.workOrderId, date: body.date };
  if (body.kind === "defer" && typeof body.date === "string") return { kind: "defer", workOrderId: body.workOrderId, date: body.date };
  // A held block of this task at a new time on one day: `scheduled:<task>…` only, HH:MM, end after start.
  if (body.kind === "move_block" && typeof body.blockId === "string" && body.blockId.split(":")[0] === "scheduled" && body.blockId.split(":")[1] === body.workOrderId
    && typeof body.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.day) && typeof body.start === "string" && /^\d{2}:\d{2}$/.test(body.start)
    && typeof body.end === "string" && /^\d{2}:\d{2}$/.test(body.end) && body.end > body.start)
    return { kind: "move_block", workOrderId: body.workOrderId, blockId: body.blockId, day: body.day, start: body.start, end: body.end };
  return undefined;
};

/** `{change, apply, report}`: without `apply`, what the change would do across the lines; with it, the change made (and with `report`, what it did). */
export async function POST(request: Request) {
  if (isCrossSiteWrite(request)) return Response.json({ ok: false, code: "REQUEST_FORBIDDEN" }, { status: 403 });
  const access = await resolveAccessContext(request);
  if ("response" in access) return access.response;
  const body = (await request.json().catch(() => ({}))) as { change?: unknown; apply?: unknown; report?: unknown; charts?: unknown };
  const change = parse(body.change);
  if (!change) return Response.json({ ok: false, code: "CHANGE_INVALID" }, { status: 400 });
  if (body.apply === true) {
    // `report`: saved at once, and what it did returned with it (the week painted on the plan page, 2026-11-29) — the comparison is
    // made against the plan as it stood just before, the same one a preview makes.
    const impact = body.report === true ? await previewChange(access.ctx, change).catch(() => undefined) : undefined;
    const result = await withUndo(access.ctx, tOf(access.ctx)(CHANGE_LABEL[change.kind] ?? "修改计划"), () => applyChange(access.ctx, change));
    return Response.json(result.ok && impact ? { ...result, impact } : result, { status: result.ok ? 200 : 400 });
  }
  try {
    // `charts`: the plan page's horizon in days, so its charts can show the change before it is applied (whole weeks, at most six months).
    const charts = typeof body.charts === "number" && Number.isInteger(body.charts) && body.charts >= 7 && body.charts <= 182 ? body.charts : undefined;
    return Response.json({ ok: true, impact: await previewChange(access.ctx, change, charts ? { chartsHorizonDays: charts } : {}) });
  } catch (error) {
    return Response.json({ ok: false, code: error instanceof Error ? error.message : "PREVIEW_FAILED" }, { status: 404 });
  }
}
