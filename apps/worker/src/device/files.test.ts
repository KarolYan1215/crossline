import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { fetchDeviceFile } from "./files";

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(path.join(tmpdir(), "crossline-device-files-")); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

const SITE = "https://app.crossline.lol";
/** A site that holds the given files (by `kind/path`) and records what it was asked. */
function site(files: Record<string, string>) {
  const asked: Array<{ url: string; authorization: string | null }> = [];
  const fetch: typeof globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    asked.push({ url: url.toString(), authorization: new Headers(init?.headers).get("authorization") });
    const body = files[`${url.searchParams.get("kind")}/${url.searchParams.get("path")}`];
    return body === undefined ? Response.json({ ok: false, code: "DEVICE_FILE_NOT_FOUND" }, { status: 404 }) : new Response(body);
  }) as typeof globalThis.fetch;
  return { fetch, asked };
}
const get = (fake: ReturnType<typeof site>, request: unknown, token: { value: string | undefined } = { value: "t".repeat(40) }) =>
  fetchDeviceFile({ url: SITE, token: token.value, dataDir, workspaceId: "local-ws", request, fetch: fake.fetch });

test("a figure is fetched once with the device token, into this computer's own folder of the workspace", async () => {
  const fake = site({ "portrait/u1-character.png": "PNG" });
  expect(await get(fake, { kind: "portrait", path: "u1-character.png" })).toMatchObject({ status: 200, body: { ok: true, bytes: 3 } });
  const file = path.join(dataDir, "portrait", "local-ws", "u1-character.png");
  expect(readFileSync(file, "utf8")).toBe("PNG");
  expect(fake.asked).toEqual([{ url: `${SITE}/api/device/file?kind=portrait&path=u1-character.png`, authorization: `Bearer ${"t".repeat(40)}` }]);
  // Held here now: not asked again, and nothing half-written is left beside it.
  expect((await get(fake, { kind: "portrait", path: "u1-character.png" })).status).toBe(200);
  expect(fake.asked).toHaveLength(1);
  expect(readdirSync(path.dirname(file))).toEqual(["u1-character.png"]);
});

test("a document and a task's material land under the same path here; a missing one is a 404 and writes nothing", async () => {
  const fake = site({ "sources/abc.pdf": "%PDF", "materials/w1/nodes/intro/tutorial.md": "# 一" });
  expect((await get(fake, { kind: "sources", path: "abc.pdf" })).status).toBe(200);
  expect((await get(fake, { kind: "materials", path: "w1/nodes/intro/tutorial.md" })).status).toBe(200);
  expect(readFileSync(path.join(dataDir, "sources", "abc.pdf"), "utf8")).toBe("%PDF");
  expect(readFileSync(path.join(dataDir, "materials", "w1", "nodes", "intro", "tutorial.md"), "utf8")).toBe("# 一");
  expect(await get(fake, { kind: "sources", path: "gone.pdf" })).toMatchObject({ status: 404, body: { blocker: { code: "DEVICE_FILE_HTTP_404" } } });
  expect(existsSync(path.join(dataDir, "sources", "gone.pdf"))).toBe(false);
});

test("a capture attachment lands in this computer's attachments folder under its capture", async () => {
  const fake = site({ "attachments/c1/aaa.png": "PNG" });
  expect((await get(fake, { kind: "attachments", path: "c1/aaa.png" })).status).toBe(200);
  expect(readFileSync(path.join(dataDir, "attachments", "c1", "aaa.png"), "utf8")).toBe("PNG");
  expect(fake.asked).toEqual([{ url: `${SITE}/api/device/file?kind=attachments&path=c1%2Faaa.png`, authorization: `Bearer ${"t".repeat(40)}` }]);
});

test("a run's file lands in this computer's replica outputs folder, apart from its own output directory", async () => {
  const fake = site({ "outputs/r1/audit.json": "{}", "outputs/r1/out/report.md": "# 报告" });
  expect((await get(fake, { kind: "outputs", path: "r1/audit.json" })).status).toBe(200);
  expect((await get(fake, { kind: "outputs", path: "r1/out/report.md" })).status).toBe(200);
  expect(readFileSync(path.join(dataDir, "outputs", "r1", "out", "report.md"), "utf8")).toBe("# 报告");
});

test("a copy older than the site's rebuild is fetched again; a newer one is kept", async () => {
  const fake = site({ "materials/w1/flow.json": "{\"v\":2}" });
  const file = path.join(dataDir, "materials", "w1", "flow.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "{\"v\":1}");
  utimesSync(file, new Date("2026-11-01T00:00:00Z"), new Date("2026-11-01T00:00:00Z"));
  expect((await get(fake, { kind: "materials", path: "w1/flow.json", since: Date.parse("2026-10-01T00:00:00Z") })).status).toBe(200);
  expect(fake.asked).toHaveLength(0);
  expect((await get(fake, { kind: "materials", path: "w1/flow.json", since: Date.parse("2026-11-20T00:00:00Z") })).status).toBe(200);
  expect(readFileSync(file, "utf8")).toBe("{\"v\":2}");
});

test("nothing outside the allowed folders is asked for, and without a token nothing is sent", async () => {
  const fake = site({});
  for (const request of [{ kind: "secrets", path: "device-token" }, { kind: "sources", path: "../auth.db" }, { kind: "materials", path: "w1/../../x" },
    { kind: "portrait", path: "desktop-face.txt" }, { kind: "sources", path: "a\\b" }, { kind: "attachments", path: "../secrets/device-token" },
    { kind: "attachments", path: "c1" }, { kind: "attachments", path: "c1/../../auth.db" }, { kind: "evidence", path: "w1/a.md" }, { kind: "outputs", path: "r1" }, { kind: "outputs", path: "r1/../../auth.db" }, undefined, "sources/a.pdf"])
    expect((await get(fake, request)).status, JSON.stringify(request)).toBe(400);
  expect((await get(fake, { kind: "sources", path: "abc.pdf" }, { value: undefined })).status).toBe(401);
  expect(fake.asked).toEqual([]);
});

test("the site out of reach is said as such, and leaves nothing behind", async () => {
  const down = { fetch: (async () => { throw new Error("ECONNREFUSED"); }) as typeof globalThis.fetch, asked: [] };
  expect(await get(down, { kind: "sources", path: "abc.pdf" })).toMatchObject({ status: 502, body: { blocker: { code: "REPLICA_PRIMARY_UNREACHABLE" } } });
  expect(existsSync(path.join(dataDir, "sources"))).toBe(false);
});
