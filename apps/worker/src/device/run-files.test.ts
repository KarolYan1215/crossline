import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CrosslineStore, mirrorSnapshot } from "@crossline/db";
import { fetchDeviceFile } from "./files";
import { mirrorPass } from "./mirror";
import { readDeviceState } from "./payloads";
import { createRunPrefetch, RUN_PREFETCH } from "./run-files";

let dataDir: string;
let store: CrosslineStore;
let workspaceId: string;
let clock: number;
beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "crossline-run-files-"));
  store = new CrosslineStore(":memory:");
  workspaceId = store.createPrincipalWithWorkspace("owner", "个人").workspace.id;
  clock = Date.parse("2026-11-29T12:00:00.000Z");
});
afterEach(() => { vi.useRealTimers(); store.close(); rmSync(dataDir, { recursive: true, force: true }); });

const SITE = "https://app.crossline.lol";
/** A site holding these run files (`<run>/<file>`); it records what it was asked and how many at once. */
function site(files: Record<string, string>, down = false) {
  const asked: string[] = [];
  let open = 0, most = 0;
  const fetch = (async (input: URL | RequestInfo) => {
    if (down) throw new Error("ECONNREFUSED");
    const url = new URL(String(input));
    asked.push(url.searchParams.get("path")!);
    open += 1; most = Math.max(most, open);
    await new Promise((resolve) => setTimeout(resolve, 1));
    open -= 1;
    const body = files[url.searchParams.get("path")!];
    return body === undefined ? Response.json({ ok: false }, { status: 404 }) : new Response(body);
  }) as typeof globalThis.fetch;
  return { fetch, asked, most: () => most };
}
const prefetcher = (fake: ReturnType<typeof site>) => createRunPrefetch({ store, workspaceId, dataDir, now: () => clock,
  fetchFile: (request) => fetchDeviceFile({ url: SITE, token: "t".repeat(40), dataDir, workspaceId, request, fetch: fake.fetch }) });

/** What the mirror brings in: a run the site finished, recorded in the site's own output folder. Each its own order, so no run replaces another. */
function siteRun(taskId: string, options: { review?: boolean; at?: string; directory?: string; artifacts?: Array<{ path: string; bytes: number }> } = {},
  ledger: { store: CrosslineStore; workspaceId: string } = { store, workspaceId }) {
  const ownerId = ledger.store.getWorkspaceOwnerId(ledger.workspaceId)!;
  // The ledger stamps an event with the time it is written: the clock is set to when the site finished the run.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse(options.at ?? "2026-11-28T10:00:00.000Z"));
  for (const [change, payload] of [["task_requested", { title: "整理资料", workOrderId: `order-${taskId}` }],
    ["task_completed", { directory: options.directory ?? `/data/ai-output/${taskId}`, reviewRequired: options.review === true, artifacts: options.artifacts ?? [] }]] as const)
    ledger.store.appendEvent({ ownerId, workspaceId: ledger.workspaceId, idempotencyKey: `${taskId}:${change}`, type: "agent.changed", entityId: taskId, payload: { ...payload, change } });
  vi.useRealTimers();
}
const fetched = (relative: string) => existsSync(path.join(dataDir, "outputs", ...relative.split("/")));
const minute = () => { clock += RUN_PREFETCH.gapMs; };

test("after a mirror pass brings runs in, the next tick fetches their records, and a result's or report's small text files only", async () => {
  // The hosted site: its ledger served as the mirror's snapshot (with the change feed's number), its output folder as device files.
  const server = new CrosslineStore(":memory:");
  const sw = server.createPrincipalWithWorkspace("hosted", "个人").workspace.id;
  server.installChangeFeed();
  const local = new CrosslineStore(path.join(dataDir, "crossline.db"));
  const lw = local.createPrincipalWithWorkspace("local", "个人").workspace.id;
  try {
    const files = site({ "r-review/audit.json": "{}", "r-review/report.md": "# 报告", "r-review/table.csv": "a,b", "r-review/big.md": "x", "r-review/doc.pdf": "%PDF",
      "r-plain/audit.json": "{}", "r-plain/notes.md": "# 笔记", "flow-xhs-1/audit.json": "{}", "flow-xhs-1/话题总览.md": "# 总览", "flow-xhs-1/落地.json": "[]" });
    const fetchImpl = (async (input: URL, init: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/device/file") return files.fetch(input, init);
      if (url.pathname !== "/api/device/snapshot") return new Response("not found", { status: 404 });
      return new Response(new Uint8Array(gzipSync(JSON.stringify({ ...mirrorSnapshot(server, sw), seq: server.changeSeq() }))), { headers: { etag: "\"e\"" } });
    }) as unknown as typeof fetch;
    const prefetch = createRunPrefetch({ store: local, workspaceId: lw, dataDir, now: () => clock,
      fetchFile: (request) => fetchDeviceFile({ url: SITE, token: "t".repeat(40), dataDir, workspaceId: lw, request, fetch: fetchImpl }) });
    expect(await prefetch.tick()).toEqual({ asked: 0, fetched: 0, missing: 0 });

    const hosted = { store: server, workspaceId: sw };
    siteRun("r-review", { review: true, artifacts: [{ path: "report.md", bytes: 9 }, { path: "table.csv", bytes: 3 }, { path: "big.md", bytes: 10 * 1024 * 1024 }, { path: "doc.pdf", bytes: 4 }] }, hosted);
    siteRun("r-plain", { artifacts: [{ path: "notes.md", bytes: 9 }] }, hosted);
    siteRun("flow-xhs-1", { artifacts: [{ path: "话题总览.md", bytes: 9 }] }, hosted);
    const state = readDeviceState(path.join(dataDir, "device"));
    const pass = await mirrorPass({ store: local, ledger: path.join(dataDir, "crossline.db"), workspaceId: lw, link: { url: SITE, token: "t".repeat(32) }, state,
      fetch: fetchImpl, waitSeconds: 0, now: new Date(clock) });
    expect(pass.error).toBeUndefined();
    expect(typeof state.mirror?.seq).toBe("number");
    minute();
    expect(await prefetch.tick()).toEqual({ asked: 7, fetched: 7, missing: 0 });
    expect(files.asked.slice(0, 3).sort()).toEqual(["flow-xhs-1/audit.json", "r-plain/audit.json", "r-review/audit.json"]);
    expect(files.asked.slice(3).sort()).toEqual(["flow-xhs-1/落地.json", "flow-xhs-1/话题总览.md", "r-review/report.md", "r-review/table.csv"]);
    expect(fetched("r-review/report.md") && fetched("flow-xhs-1/话题总览.md") && fetched("r-plain/audit.json")).toBe(true);
    // Big files and a run that is not waiting for review stay on demand.
    expect(fetched("r-review/big.md") || fetched("r-review/doc.pdf") || fetched("r-plain/notes.md")).toBe(false);
  } finally { server.close(); local.close(); }
});

test("a tick asks at most ten files, three at a time, once a minute; the latest sixty runs of the last thirty days and every result awaiting review", async () => {
  const files: Record<string, string> = {};
  for (let index = 0; index < 70; index += 1) {
    const id = `r${String(index).padStart(2, "0")}`;
    files[`${id}/audit.json`] = "{}";
    siteRun(id, { at: new Date(Date.parse("2026-11-20T00:00:00.000Z") + index * 60_000).toISOString() });
  }
  siteRun("old", { at: "2026-10-01T00:00:00.000Z" });
  files["old/audit.json"] = "{}";
  // An old result still awaiting review is on 待确认, so it is fetched however old.
  siteRun("old-review", { at: "2026-09-01T00:00:00.000Z", review: true });
  files["old-review/audit.json"] = "{}";
  // A run whose files the self-check found gone is never asked for.
  siteRun("gone", { at: "2026-11-27T00:00:00.000Z", review: true });
  store.appendEvent({ ownerId: store.getWorkspaceOwnerId(workspaceId)!, workspaceId, idempotencyKey: "gone:task_files_checked", type: "agent.changed", entityId: "gone",
    payload: { change: "task_files_checked", gone: true, missing: [] } });
  files["gone/audit.json"] = "{}";
  const fake = site(files);
  const prefetch = prefetcher(fake);
  expect((await prefetch.tick()).asked).toBe(RUN_PREFETCH.perTick);
  expect(fake.asked.slice(0, 3).sort()).toEqual(["r67/audit.json", "r68/audit.json", "r69/audit.json"]);
  expect(fake.most()).toBeLessThanOrEqual(RUN_PREFETCH.parallel);
  // Not again within the minute, even when a mirror pass asks.
  expect((await prefetch.tick()).asked).toBe(0);
  let ticks = 1;
  for (; ticks < 20; ticks += 1) { minute(); if (!(await prefetch.tick()).asked) break; }
  expect(fake.asked).toHaveLength(RUN_PREFETCH.runs + 1);
  expect(ticks).toBe(Math.ceil((RUN_PREFETCH.runs + 1) / RUN_PREFETCH.perTick));
  expect(fake.asked.at(-1)).toBe("old-review/audit.json");
  expect(fake.asked).not.toContain("gone/audit.json");
  expect(fake.asked).not.toContain("old/audit.json");
  expect(fake.asked).not.toContain("r09/audit.json");
});

test("nothing here is fetched again, nor a run whose recorded folder is on this computer", async () => {
  const local = path.join(dataDir, "ai-output", "mine");
  mkdirSync(local, { recursive: true });
  writeFileSync(path.join(local, "audit.json"), "{}");
  siteRun("mine", { directory: local, review: true, artifacts: [{ path: "a.md", bytes: 3 }] });
  siteRun("r1", { review: true, artifacts: [{ path: "a.md", bytes: 3 }] });
  const fake = site({ "r1/audit.json": "{}", "r1/a.md": "# a" });
  const prefetch = prefetcher(fake);
  expect(await prefetch.tick()).toMatchObject({ asked: 2, fetched: 2 });
  for (let tick = 0; tick < 3; tick += 1) { minute(); expect((await prefetch.tick()).asked).toBe(0); }
  expect(fake.asked).toEqual(["r1/audit.json", "r1/a.md"]);
});

test("a run the site no longer has backs off, five minutes then twice as long, and its files are never asked; the site down ends the tick", async () => {
  siteRun("gone", { review: true, artifacts: [{ path: "a.md", bytes: 3 }] });
  const fake = site({});
  const prefetch = prefetcher(fake);
  expect(await prefetch.tick()).toEqual({ asked: 1, fetched: 0, missing: 1 });
  const askedAt = () => fake.asked.length;
  for (let tick = 0; tick < 4; tick += 1) { minute(); await prefetch.tick(); }
  expect(askedAt()).toBe(1);
  minute(); await prefetch.tick();
  expect(askedAt()).toBe(2);
  for (let tick = 0; tick < 9; tick += 1) { minute(); await prefetch.tick(); }
  expect(askedAt()).toBe(2);
  minute(); await prefetch.tick();
  expect(fake.asked).toEqual(["gone/audit.json", "gone/audit.json", "gone/audit.json"]);

  // The site out of reach: one request, then the tick stops, and the next minute tries again.
  for (let index = 0; index < 5; index += 1) siteRun(`d${index}`);
  let calls = 0;
  const down = createRunPrefetch({ store, workspaceId, dataDir, now: () => clock, fetchFile: async () => { calls += 1; return { status: 502 }; } });
  await down.tick();
  expect(calls).toBe(RUN_PREFETCH.parallel);
  minute();
  await down.tick();
  expect(calls).toBe(2 * RUN_PREFETCH.parallel);
});
