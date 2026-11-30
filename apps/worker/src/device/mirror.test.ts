import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, test } from "vitest";
import { SOURCE_FOLDERS_SETTING, sourceFolderIndexSetting } from "@crossline/core";
import { CrosslineStore, mirrorChanges, mirrorSnapshot } from "@crossline/db";
import { installVersion, mirrorPass, nextMirrorDelay } from "./mirror";
import { readDeviceState } from "./payloads";

let dir: string;
let server: CrosslineStore;
let local: CrosslineStore;
let sw: string;
let lw: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "crossline-mirror-"));
  server = new CrosslineStore(":memory:");
  sw = server.createPrincipalWithWorkspace("hosted", "个人").workspace.id;
  local = new CrosslineStore(path.join(dir, "crossline.db"));
  lw = local.createPrincipalWithWorkspace("local", "个人").workspace.id;
});
afterEach(() => { server.close(); local.close(); rmSync(dir, { recursive: true, force: true }); });

/** The hosted route in miniature: the mirror gzipped, its ETag, and 304 for the same one. */
const site = (status?: number) => {
  const calls: Array<string | null> = [];
  const fetchImpl = (async (_url: URL, init: { headers: Record<string, string> }) => {
    calls.push(init.headers["if-none-match"] ?? null);
    if (status) return new Response("{}", { status });
    const json = JSON.stringify(mirrorSnapshot(server, sw));
    const etag = `"${createHash("sha256").update(json).digest("hex")}"`;
    if (init.headers["if-none-match"] === etag) return new Response(null, { status: 304 });
    return new Response(new Uint8Array(gzipSync(json)), { headers: { etag } });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
};
const link = { url: "https://app.crossline.lol", token: "t".repeat(32) };
const ledger = () => path.join(dir, "crossline.db");

test("the device takes the site's ledger, keeps its folder files and its own transcripts, and asks with the ETag next time", async () => {
  server.setSetting(sw, "schedule.lineShares", "{\"research\":50}");
  server.appendEvent({ ownerId: server.getWorkspaceOwnerId(sw)!, workspaceId: sw, idempotencyKey: "recording.transcribed:" + "f".repeat(64),
    type: "recording.changed", entityId: "f".repeat(64), payload: { where: "server", change: "transcribed" } });
  const owner = local.getWorkspaceOwnerId(lw)!;
  local.saveSourceDocument({ id: "folder-doc", ownerId: owner, workspaceId: lw, kind: "text", fileName: "a.txt", mediaType: "text/plain", sha256: "a".repeat(64),
    uri: "file:///a.txt", extractedText: "a", extractionStatus: "done", createdAt: "2026-11-01T00:00:00.000Z" });
  local.setSetting(lw, SOURCE_FOLDERS_SETTING, JSON.stringify([{ id: "f1", path: "C:/notes", label: "notes", addedAt: "2026-11-01T00:00:00.000Z" }]));
  local.setSetting(lw, sourceFolderIndexSetting("f1"), JSON.stringify({ "a.txt": { documentId: "folder-doc", size: 1, mtimeMs: 1 } }));
  const state = readDeviceState(path.join(dir, "device"));
  state.recordings = ["e".repeat(64)];
  const { calls, fetchImpl } = site();

  const first = await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, fetch: fetchImpl, now: new Date("2026-11-03T10:00:00Z") });
  expect(first.error).toBeUndefined();
  expect(local.getSetting(lw, "schedule.lineShares")).toBe("{\"research\":50}");
  expect(local.listSourceDocuments(lw).map((doc) => doc.id)).toEqual(["folder-doc"]);
  // What the site transcribed itself is never this device's to send up.
  expect(state.recordings.sort()).toEqual(["e".repeat(64), "f".repeat(64)]);
  expect(readdirSync(dir).filter((name) => name.includes(".mirror-"))).toEqual(["crossline.db.mirror-2026-11-03.bak"]);

  // Unchanged: a 304, nothing written.
  const second = await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, fetch: fetchImpl, now: new Date("2026-11-03T10:10:00Z") });
  expect(calls[1]).toBe(first.etag);
  expect(second).toMatchObject({ at: first.at, checkedAt: "2026-11-03T10:10:00.000Z" });
});

test("a failure is recorded and the next pass asks again without the ETag; backups keep three days", async () => {
  const state = readDeviceState(path.join(dir, "device"));
  const down = site(503);
  const failed = await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, fetch: down.fetchImpl, now: new Date("2026-11-03T10:00:00Z") });
  expect(failed.error).toBe("DEVICE_MIRROR_HTTP_503");
  expect(await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link: { ...link, token: undefined }, state })).toMatchObject({ error: "DEVICE_TOKEN_UNREADABLE" });

  const up = site();
  for (const day of ["01", "02", "03", "04"]) {
    server.setSetting(sw, "schedule.lineShares", day);
    const done = await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, fetch: up.fetchImpl, now: new Date(`2026-11-${day}T10:00:00Z`) });
    expect(done.error).toBeUndefined();
  }
  expect(up.calls.at(-1)).not.toBeNull();
  expect(local.getSetting(lw, "schedule.lineShares")).toBe("04");
  expect(readdirSync(dir).filter((name) => name.includes(".mirror-")).sort()).toEqual(["02", "03", "04"].map((day) => `crossline.db.mirror-2026-11-${day}.bak`));
  // After a failure the whole ledger is asked for again, not "what changed since".
  await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, fetch: down.fetchImpl });
  await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, fetch: up.fetchImpl });
  expect(up.calls.at(-1)).toBeNull();
  expect(state.mirror?.error).toBeUndefined();
});

test("a site ledger newer than this install says to update, and is not fetched again until the install changes", async () => {
  // A table the install does not know: the site moved on to a migration this computer has not got yet.
  const calls: number[] = [];
  const fetchImpl = (async () => {
    calls.push(1);
    const mirror = mirrorSnapshot(server, sw) as unknown as { tables: Record<string, unknown[]> };
    mirror.tables.future_table = [{ workspace_id: sw, id: "x" }];
    return new Response(new Uint8Array(gzipSync(JSON.stringify(mirror))), { headers: { etag: "\"e\"" } });
  }) as unknown as typeof fetch;
  const state = readDeviceState(path.join(dir, "device"));
  const first = await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, fetch: fetchImpl });
  expect(first).toMatchObject({ code: "DEVICE_INSTALL_OUTDATED", error: "需要更新这台电脑上的 Crossline", outdated: installVersion(local) });
  await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, fetch: fetchImpl });
  expect(calls).toHaveLength(1);
  // Updated: the next pass asks again.
  const previous = process.env.CROSSLINE_APP_VERSION;
  process.env.CROSSLINE_APP_VERSION = "9.9.9";
  try { await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, fetch: fetchImpl }); }
  finally { if (previous === undefined) delete process.env.CROSSLINE_APP_VERSION; else process.env.CROSSLINE_APP_VERSION = previous; }
  expect(calls).toHaveLength(2);
});

test("after a snapshot from a site with the feed, the device follows the feed row by row and falls back to a snapshot on reset", async () => {
  server.installChangeFeed();
  server.setSetting(sw, "schedule.lineShares", "start");
  const paths: string[] = [];
  let resetNext = false;
  const fetchImpl = (async (url: URL) => {
    paths.push(url.pathname);
    const body = url.pathname === "/api/device/changes"
      ? (resetNext ? { ...mirrorChanges(server, sw, 0), reset: true, changes: [] } : mirrorChanges(server, sw, Number(url.searchParams.get("since")), 2))
      : { ...mirrorSnapshot(server, sw), seq: server.changeSeq() };
    return new Response(new Uint8Array(gzipSync(JSON.stringify(body))), { headers: { etag: "\"e\"" } });
  }) as unknown as typeof fetch;
  const state = readDeviceState(path.join(dir, "device"));
  const run = () => mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, fetch: fetchImpl, waitSeconds: 0 });

  const first = await run();
  expect(first.seq).toBe(server.changeSeq());
  expect(nextMirrorDelay(first)).toBe(1_000);
  expect(local.getSetting(lw, "schedule.lineShares")).toBe("start");

  // Three changes, two per batch: one pass reads both batches.
  server.setSetting(sw, "schedule.lineShares", "phone");
  server.setSetting(sw, "plan.a", "1");
  server.setSetting(sw, "plan.b", "2");
  const second = await run();
  expect(paths.slice(1)).toEqual(["/api/device/changes", "/api/device/changes"]);
  expect(second).toMatchObject({ seq: server.changeSeq(), at: second.checkedAt });
  expect(local.getSetting(lw, "schedule.lineShares")).toBe("phone");
  expect(local.getSetting(lw, "plan.b")).toBe("2");

  // Nothing new: the feed answers empty and nothing is written.
  const quiet = await run();
  expect(quiet.at).toBe(second.at);

  // The site fails a pass (a redeploy): the next pass follows the feed again from the same number, never a whole snapshot.
  const failing = await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, waitSeconds: 0,
    fetch: (async () => new Response("bad gateway", { status: 502 })) as unknown as typeof fetch });
  expect(failing).toMatchObject({ error: "DEVICE_MIRROR_HTTP_502", seq: second.seq });
  server.setSetting(sw, "plan.c", "3");
  const afterFailure = paths.length;
  const recovered = await run();
  expect(paths.slice(afterFailure)).toEqual(["/api/device/changes"]);
  expect(recovered.error).toBeUndefined();
  expect(local.getSetting(lw, "plan.c")).toBe("3");

  // The feed no longer reaches back: a whole snapshot, without the ETag, and its number taken.
  resetNext = true;
  server.setSetting(sw, "schedule.lineShares", "after reset");
  const before = paths.length;
  const reset = await run();
  expect(paths.slice(before)).toEqual(["/api/device/changes", "/api/device/snapshot"]);
  expect(reset.seq).toBe(server.changeSeq());
  expect(local.getSetting(lw, "schedule.lineShares")).toBe("after reset");
});

test("a site without the feed (404) keeps the device on the ten-minute snapshot", async () => {
  const state = readDeviceState(path.join(dir, "device"));
  state.mirror = { seq: 5 };
  const paths: string[] = [];
  const fetchImpl = (async (url: URL) => {
    paths.push(url.pathname);
    if (url.pathname === "/api/device/changes") return new Response("not found", { status: 404 });
    return new Response(new Uint8Array(gzipSync(JSON.stringify(mirrorSnapshot(server, sw)))), { headers: { etag: "\"e\"" } });
  }) as unknown as typeof fetch;
  const outcome = await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, fetch: fetchImpl, waitSeconds: 0 });
  expect(paths).toEqual(["/api/device/changes", "/api/device/snapshot"]);
  expect(outcome.seq).toBeUndefined();
  expect(nextMirrorDelay(outcome)).toBe(10 * 60_000);
});
