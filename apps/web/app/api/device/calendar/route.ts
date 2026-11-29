import { cleanCalendarPayload } from "@crossline/core";
import { applyDeviceCalendar, handleDeviceSend } from "../../../../lib/device";
import { isCrossSiteWrite } from "../../../../lib/same-origin";

/**
 * The Outlook calendars a linked computer read with its own Microsoft sign-in (docs/device-mode.md 「Outlook 日历」): per calendar its key,
 * label and events (id, title, start, end, location) — nothing else of the calendar. `device` token only; the send replaces the last one.
 */
export async function POST(request: Request) {
  if (isCrossSiteWrite(request)) return Response.json({ ok: false, code: "REQUEST_FORBIDDEN" }, { status: 403 });
  return handleDeviceSend(request, cleanCalendarPayload, applyDeviceCalendar);
}
