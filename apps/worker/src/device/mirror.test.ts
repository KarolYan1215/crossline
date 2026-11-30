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
  state.mirror = { seq: 5, from: { url: link.url } };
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

/** A site with the feed and two accounts on it: the token's account answers, `account.ws` names which one now. */
const twoAccounts = () => {
  server.installChangeFeed();
  const other = server.createPrincipalWithWorkspace("owner", "个人").workspace.id;
  const account = { ws: sw };
  const calls: Array<{ path: string; etag: string | null; since: string | null }> = [];
  const fetchImpl = (async (url: URL, init: { headers: Record<string, string> }) => {
    calls.push({ path: url.pathname, etag: init.headers["if-none-match"] ?? null, since: url.searchParams.get("since") });
    const body = url.pathname === "/api/device/changes" ? mirrorChanges(server, account.ws, Number(url.searchParams.get("since")))
      : { ...mirrorSnapshot(server, account.ws), seq: server.changeSeq() };
    return new Response(new Uint8Array(gzipSync(JSON.stringify(body))), { headers: { etag: `"${account.ws}-${server.changeSeq()}"` } });
  }) as unknown as typeof fetch;
  return { other, account, calls, fetchImpl };
};

/** What this computer keeps of its own whoever it is linked to: a folder's file and its index, a machine setting. */
const localOnly = () => {
  const owner = local.getWorkspaceOwnerId(lw)!;
  local.saveSourceDocument({ id: "folder-doc", ownerId: owner, workspaceId: lw, kind: "text", fileName: "a.txt", mediaType: "text/plain", sha256: "a".repeat(64),
    uri: "file:///a.txt", extractedText: "a", extractionStatus: "done", createdAt: "2026-11-01T00:00:00.000Z" });
  local.setSetting(lw, SOURCE_FOLDERS_SETTING, JSON.stringify([{ id: "f1", path: "C:/notes", label: "notes", addedAt: "2026-11-01T00:00:00.000Z" }]));
  local.setSetting(lw, sourceFolderIndexSetting("f1"), JSON.stringify({ "a.txt": { documentId: "folder-doc", size: 1, mtimeMs: 1 } }));
  local.setSetting(lw, "localActivity.consent", "on");
};
const expectLocalOnlyKept = () => {
  expect(local.listSourceDocuments(lw).map((doc) => doc.id)).toEqual(["folder-doc"]);
  expect(local.getSetting(lw, sourceFolderIndexSetting("f1"))).toContain("folder-doc");
  expect(local.getSetting(lw, "localActivity.consent")).toBe("on");
};

test("relinked to another account (the incident of 2026-11-29): the copy starts over from a whole snapshot, the old account's rows go, this computer's stay", async () => {
  const { other, account, calls, fetchImpl } = twoAccounts();
  localOnly();
  server.setSetting(sw, "plan.testAccount", "interview of the test account");
  server.setSetting(other, "plan.owner", "the owner's");
  const state = readDeviceState(path.join(dir, "device"));
  const test = { ...link, email: "test@example.com" };
  await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link: test, state, fetch: fetchImpl, waitSeconds: 0 });
  server.setSetting(sw, "plan.testLater", "from the feed");
  const followed = await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link: test, state, fetch: fetchImpl, waitSeconds: 0 });
  expect(followed.from).toEqual({ url: link.url, email: "test@example.com" });
  expect(local.getSetting(lw, "plan.testLater")).toBe("from the feed");
  expect(followed.site?.workspaceId).toBe(sw);

  // Linked to the owner's account: its token answers for the owner's workspace.
  account.ws = other;
  server.setSetting(other, "plan.ownerLater", "after relinking");
  const before = calls.length;
  const switched = await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link: { ...link, email: "owner@example.com" }, state, fetch: fetchImpl, waitSeconds: 0 });
  // No feed from the old number and no ETag: the whole ledger of the new account.
  expect(calls.slice(before)).toEqual([{ path: "/api/device/snapshot", etag: null, since: null }]);
  expect(switched).toMatchObject({ from: { url: link.url, email: "owner@example.com" }, seq: server.changeSeq(), twins: {}, site: { workspaceId: other } });
  expect(switched.error).toBeUndefined();
  expect(local.getSetting(lw, "plan.testAccount")).toBeUndefined();
  expect(local.getSetting(lw, "plan.testLater")).toBeUndefined();
  expect(local.getSetting(lw, "plan.owner")).toBe("the owner's");
  expect(local.getSetting(lw, "plan.ownerLater")).toBe("after relinking");
  expectLocalOnlyKept();
});

test("the same account relinked keeps its place in the feed; another site address starts over", async () => {
  const { calls, fetchImpl } = twoAccounts();
  localOnly();
  server.setSetting(sw, "plan.a", "1");
  const state = readDeviceState(path.join(dir, "device"));
  const mine = { ...link, email: "owner@example.com" };
  const first = await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link: mine, state, fetch: fetchImpl, waitSeconds: 0 });

  // Unlinked and linked again with a new token of the same account: the feed goes on from the number held.
  server.setSetting(sw, "plan.b", "2");
  const before = calls.length;
  const again = await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link: { ...mine, token: "u".repeat(32) }, state, fetch: fetchImpl, waitSeconds: 0 });
  expect(calls.slice(before)).toEqual([{ path: "/api/device/changes", etag: null, since: String(first.seq) }]);
  expect(again.seq).toBe(server.changeSeq());
  expect(local.getSetting(lw, "plan.b")).toBe("2");

  // The same account at another address (a test site, say): its numbers are not this site's.
  const moved = calls.length;
  const elsewhere = await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link: { ...mine, url: "https://test.crossline.lol" }, state, fetch: fetchImpl, waitSeconds: 0 });
  expect(calls.slice(moved).map((call) => call.path)).toEqual(["/api/device/snapshot"]);
  expect(elsewhere.from).toEqual({ url: "https://test.crossline.lol", email: "owner@example.com" });
  expectLocalOnlyKept();
});

test("a link that names no account: a feed of another workspace is not applied, a whole snapshot of it replaces the copy", async () => {
  const { other, account, calls, fetchImpl } = twoAccounts();
  localOnly();
  server.setSetting(sw, "plan.testAccount", "1");
  const state = readDeviceState(path.join(dir, "device"));
  await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, fetch: fetchImpl, waitSeconds: 0 });
  account.ws = other;
  server.setSetting(other, "plan.owner", "2");
  const before = calls.length;
  const outcome = await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, fetch: fetchImpl, waitSeconds: 0 });
  expect(calls.slice(before).map((call) => call.path)).toEqual(["/api/device/changes", "/api/device/snapshot"]);
  expect(outcome).toMatchObject({ site: { workspaceId: other }, seq: server.changeSeq() });
  expect(local.getSetting(lw, "plan.testAccount")).toBeUndefined();
  expect(local.getSetting(lw, "plan.owner")).toBe("2");
  expectLocalOnlyKept();
});

test("a copy from before the link was kept (the contaminated one of 2026-11-29) is repaired on the next pass by a whole snapshot", async () => {
  const { fetchImpl, calls } = twoAccounts();
  localOnly();
  server.setSetting(sw, "plan.owner", "the owner's");
  // What the earlier test account left here, followed since by the owner's feed: same workspace id, wrong rows.
  local.setSetting(lw, "plan.testAccount", "interview of the test account");
  const state = readDeviceState(path.join(dir, "device"));
  state.mirror = { seq: server.changeSeq(), etag: "\"old\"", twins: { "src-site": "src-local" }, site: { workspaceId: sw, ownerId: server.getWorkspaceOwnerId(sw)! } };
  const repaired = await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, fetch: fetchImpl, waitSeconds: 0 });
  expect(calls.map((call) => [call.path, call.etag])).toEqual([["/api/device/snapshot", null]]);
  expect(repaired).toMatchObject({ from: { url: link.url }, twins: {} });
  expect(local.getSetting(lw, "plan.testAccount")).toBeUndefined();
  expect(local.getSetting(lw, "plan.owner")).toBe("the owner's");
  expectLocalOnlyKept();
  // Repaired once: the next pass follows the feed again.
  await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, fetch: fetchImpl, waitSeconds: 0 });
  expect(calls.at(-1)?.path).toBe("/api/device/changes");
});

test("a snapshot that fails after an account switch leaves no number to follow, so no page renders the old copy", async () => {
  const { other, account, fetchImpl } = twoAccounts();
  const state = readDeviceState(path.join(dir, "device"));
  await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, fetch: fetchImpl, waitSeconds: 0 });
  expect(typeof state.mirror?.seq).toBe("number");
  account.ws = other;
  server.setSetting(other, "plan.owner", "2");
  const down = (async (url: URL, init: RequestInit) => url.pathname === "/api/device/snapshot"
    ? new Response("busy", { status: 429 }) : fetchImpl(url, init)) as unknown as typeof fetch;
  const failed = await mirrorPass({ store: local, ledger: ledger(), workspaceId: lw, link, state, fetch: down, waitSeconds: 0 });
  expect(failed).toMatchObject({ error: "DEVICE_MIRROR_HTTP_429", from: { url: link.url } });
  expect(failed.seq).toBeUndefined();
  expect(failed.site).toBeUndefined();
});
