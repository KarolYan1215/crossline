import { afterEach, describe, expect, it } from "vitest";
import { IP_GEO_HOST, ipLocationFrom } from "@crossline/core";
import { createIpLocationService, lookupIpLocation, resetIpLocationCache } from "./ip-location";

// ipapi.co's answer, shortened (checked against a real request on 2026-12-01).
const answer = { ip: "203.0.113.7", city: "Madison", region: "Wisconsin", country: "US", country_name: "United States",
  latitude: 43.07305, longitude: -89.40123, postal: "53703", org: "AS1234 Example ISP" };

function fakeHttp(body: unknown, seen: string[] = []) {
  return {
    seen,
    http: {
      isPublicHost: async () => true,
      fetchImpl: (async (url: string | URL) => {
        seen.push(String(url));
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } });
      }) as typeof fetch
    }
  };
}

afterEach(() => resetIpLocationCache());

describe("network location (the owner's decision of 2026-12-01)", () => {
  it("keeps only city, region, country and a point rounded to two decimals", () => {
    expect(ipLocationFrom(answer)).toEqual({ lat: 43.07, lon: -89.4, city: "Madison", region: "Wisconsin", country: "United States" });
    expect(JSON.stringify(ipLocationFrom(answer))).not.toMatch(/203\.0|53703|ISP/);
  });

  it("refuses an error, a reserved address, a missing city or a point out of range", () => {
    expect(ipLocationFrom({ error: true, reason: "RateLimited" })).toBeUndefined();
    expect(ipLocationFrom({ ...answer, reserved: true })).toBeUndefined();
    expect(ipLocationFrom({ ...answer, city: "" })).toBeUndefined();
    expect(ipLocationFrom({ ...answer, latitude: 123 })).toBeUndefined();
    expect(ipLocationFrom({ ...answer, longitude: "x" })).toBeUndefined();
    expect(ipLocationFrom(null)).toBeUndefined();
  });

  it("asks the one service once an hour", async () => {
    const { http, seen } = fakeHttp(answer);
    let now = 0;
    expect(await lookupIpLocation({ http, now: () => now })).toMatchObject({ city: "Madison" });
    now += 30 * 60_000;
    await lookupIpLocation({ http, now: () => now });
    expect(seen).toHaveLength(1);
    expect(new URL(seen[0]!).host).toBe(IP_GEO_HOST);
    now += 31 * 60_000;
    await lookupIpLocation({ http, now: () => now });
    expect(seen).toHaveLength(2);
  });

  it("answers only for the person's own computer", async () => {
    const { http, seen } = fakeHttp(answer);
    const service = createIpLocationService((ws) => ws === "own", { http });
    expect(await service.handle("POST", "/v1/location/ip", "hosted")).toEqual({ status: 403, body: { ok: false, code: "IP_LOCATION_NOT_HERE" } });
    expect(seen).toEqual([]);
    expect(await service.handle("GET", "/v1/location/ip", "own")).toBeUndefined();
    expect(await service.handle("POST", "/v1/location/ip", "own")).toEqual({ status: 200, body: { ok: true, lat: 43.07, lon: -89.4, city: "Madison", region: "Wisconsin", country: "United States" } });
    resetIpLocationCache();
    const failing = createIpLocationService(() => true, { http: fakeHttp({ error: true }).http });
    expect(await failing.handle("POST", "/v1/location/ip", "own")).toEqual({ status: 502, body: { ok: false, code: "IP_LOCATION_FAILED" } });
  });
});
