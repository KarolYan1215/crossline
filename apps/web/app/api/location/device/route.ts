import { resolveAccessContext } from "../../../../lib/access-guard";
import { CodexSupervisorRequestError, requestCodexSupervisor } from "../../../../lib/codex-runtime";
import { deviceLocationOn, recordDeviceLocation, recordIpLocation } from "../../../../lib/device-location";
import { isHostedBeta } from "../../../../lib/hosting";
import { isCrossSiteWrite } from "../../../../lib/same-origin";

/**
 * The device's position, posted when the person presses 「用这台设备的位置」; kept rounded to ~1 km, latest only, only while consented.
 * `{ source: "ip" }` is the local edition's fallback when the browser and Windows gave none: the worker on this computer asks where its
 * network is (ip-location.ts). Never on the hosted server, whose network is not the person's.
 */
export async function POST(request: Request) {
  if (isCrossSiteWrite(request)) return Response.json({ ok: false, code: "REQUEST_FORBIDDEN" }, { status: 403 });
  const access = await resolveAccessContext(request);
  if ("response" in access) return access.response;
  const body = await request.json().catch(() => null) as { lat?: unknown; lon?: unknown; source?: unknown } | null;
  if (body?.source === "ip") {
    if (!deviceLocationOn(access.ctx)) return Response.json({ ok: false, code: "DEVICE_LOCATION_NOT_ENABLED" }, { status: 403 });
    if (isHostedBeta()) return Response.json({ ok: false, code: "IP_LOCATION_NOT_HERE" }, { status: 400 });
    const answer = await requestCodexSupervisor<unknown>(access.ctx, "/v1/location/ip", { method: "POST" })
      .catch((error: unknown) => ({ failed: error instanceof CodexSupervisorRequestError ? error.blocker.code : "IP_LOCATION_FAILED" }));
    if (answer && typeof answer === "object" && "failed" in answer) return Response.json({ ok: false, code: String(answer.failed) }, { status: 502 });
    const result = recordIpLocation(access.ctx, answer);
    return Response.json(result, { status: result.ok ? 200 : 502 });
  }
  const result = recordDeviceLocation(access.ctx, body?.lat, body?.lon);
  return Response.json(result, { status: result.ok ? 200 : result.code === "DEVICE_LOCATION_NOT_ENABLED" ? 403 : 400 });
}
