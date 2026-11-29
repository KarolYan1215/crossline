import { afterEach, expect, test } from "vitest";
import { startDeviceServer } from "./server";

const servers: Array<{ stop: () => Promise<void> }> = [];
afterEach(async () => { for (const server of servers.splice(0)) await server.stop(); });

test("the device server hands remote control to the link service, as it does the link and the node switch", async () => {
  const handled: string[] = [];
  const server = await startDeviceServer({ port: 0, capabilitySecret: undefined,
    folders: {} as never,
    link: { handle: async (method, pathname) => { handled.push(`${method} ${pathname}`); return { status: 200, body: { ok: true } }; } },
    transcription: { status: async () => ({}), download: async () => ({}) } });
  servers.push(server);
  for (const route of ["/v1/device/link", "/v1/device/node", "/v1/device/remote"])
    expect((await fetch(`${server.url}${route}`)).status, route).toBe(200);
  expect(handled).toEqual(["GET /v1/device/link", "GET /v1/device/node", "GET /v1/device/remote"]);
  // Anything that would run a model still answers DEVICE_MODE.
  const other = await fetch(`${server.url}/v1/codex/account`);
  expect(other.status).toBe(404);
  expect(((await other.json()) as { blocker: { code: string } }).blocker.code).toBe("DEVICE_MODE");
});
