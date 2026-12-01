import { expect, test } from "vitest";
import { CHANGE_FEED_SKIPPED_TABLES } from "./schema";
import { applicationProfile, applyMirrorChanges, CrosslineStore, editApplyKit, lastTravellingSeq, mirrorChanges, readKit, recordSensitiveSlot, removeProfileFact, saveProfileFact, type MirrorChanges } from "./index";

/** A hosted ledger with the feed on (the constructor installs it only under CROSSLINE_PUBLIC_BETA=1). */
const hosted = () => {
  const store = new CrosslineStore(":memory:");
  store.installChangeFeed();
  return store;
};

test("every workspace table but the skipped ones gets the three triggers, and installing again changes nothing", () => {
  const store = hosted();
  const names = store.tableNames().filter((table) => !CHANGE_FEED_SKIPPED_TABLES.includes(table) && store.tableKeys(table).unique[0]?.length);
  const covered = store.installChangeFeed();
  expect(covered % 3).toBe(0);
  // Discovered from the schema: a table with a workspace id and a key is in the feed the day it exists.
  const ws = store.createPrincipalWithWorkspace("hosted", "个人").workspace.id;
  const before = store.changeSeq();
  store.setSetting(ws, "schedule.lineShares", "{}");
  expect(store.changeSeq()).toBeGreaterThan(before);
  expect(store.installChangeFeed()).toBe(covered);
  expect(covered / 3).toBeLessThanOrEqual(names.length);
  expect(names).toContain("settings");
  expect(names).toContain("work_orders");
  store.close();
});

test("insert, update and delete reach the feed once per key, with the row as it is now; another workspace's never", () => {
  const store = hosted();
  const ws = store.createPrincipalWithWorkspace("hosted", "个人").workspace.id;
  const other = store.createPrincipalWithWorkspace("other", "别人").workspace.id;
  const since = store.changeSeq();
  store.setSetting(ws, "schedule.lineShares", "one");
  store.setSetting(ws, "schedule.lineShares", "two");
  store.setSetting(ws, "plan.note", "gone soon");
  store.setSetting(other, "schedule.lineShares", "theirs");
  store.deleteSetting(ws, "plan.note");
  const feed = store.changesSince(ws, since);
  expect(feed.reset).toBe(false);
  expect(feed.more).toBe(false);
  expect(feed.seq).toBe(store.changeSeq());
  const settings = feed.changes.filter((change) => change.table === "settings");
  expect(settings).toHaveLength(2);
  expect(settings.find((change) => change.key.key === "schedule.lineShares")).toMatchObject({ op: "u", row: { value: "two" } });
  expect(settings.find((change) => change.key.key === "plan.note")).toMatchObject({ op: "d" });
  expect(feed.changes.some((change) => change.row?.workspace_id === other)).toBe(false);
  // Caught up: nothing more, and the number stays.
  expect(store.changesSince(ws, feed.seq)).toMatchObject({ changes: [], reset: false, seq: feed.seq });
  store.close();
});

test("a full batch says there is more; a number outside the feed asks for a snapshot", () => {
  const store = hosted();
  const ws = store.createPrincipalWithWorkspace("hosted", "个人").workspace.id;
  const since = store.changeSeq();
  for (let index = 0; index < 5; index++) store.setSetting(ws, `plan.k${index}`, String(index));
  const first = store.changesSince(ws, since, 3);
  expect(first).toMatchObject({ more: true, reset: false });
  expect(first.changes).toHaveLength(3);
  const rest = store.changesSince(ws, first.seq, 3);
  expect(rest.more).toBe(false);
  expect(rest.changes.map((change) => change.key.key)).toEqual(["plan.k3", "plan.k4"]);
  // Ahead of the feed (a ledger replaced under the reader) or behind what it still holds (pruned past it).
  expect(store.changesSince(ws, store.changeSeq() + 10).reset).toBe(true);
  expect(store.pruneChanges(0, new Date(Date.now() + 60_000))).toBeGreaterThan(0);
  store.setSetting(ws, "plan.after", "x");
  expect(store.changesSince(ws, since).reset).toBe(true);
  expect(store.changesSince(ws, store.changeSeq() - 1).changes.map((change) => change.key.key)).toEqual(["plan.after"]);
  store.close();
});

test("the device side leaves out machine settings, keeps its own rows, rewrites ids and follows twins", () => {
  const server = hosted();
  const sw = server.createPrincipalWithWorkspace("hosted", "个人").workspace.id;
  const serverOwner = server.getWorkspaceOwnerId(sw)!;
  const since = server.changeSeq();
  server.setSetting(sw, "schedule.lineShares", JSON.stringify({ owner: serverOwner }));
  server.setSetting(sw, "device.token.sha256", "secret hash");
  server.setSetting(sw, "activity.hourly", "site copy");
  const save = (store: CrosslineStore, ws: string, id: string, sha: string) => store.saveSourceDocument({ id, ownerId: store.getWorkspaceOwnerId(ws)!, workspaceId: ws,
    kind: "text", fileName: `${id}.txt`, mediaType: "text/plain", sha256: sha.repeat(64), uri: `file:///x/${id}.txt`, extractedText: `text of ${id}`,
    extractionStatus: "done", createdAt: "2026-11-01T00:00:00.000Z" });
  save(server, sw, "upload-1", "a");
  save(server, sw, "device-twin", "b");
  const feed = mirrorChanges(server, sw, since);
  expect(feed.changes.some((change) => change.table === "settings" && change.key.key === "device.token.sha256")).toBe(false);

  const local = new CrosslineStore(":memory:");
  const lw = local.createPrincipalWithWorkspace("local", "个人").workspace.id;
  const localOwner = local.getWorkspaceOwnerId(lw)!;
  local.setSetting(lw, "activity.hourly", "this machine's");
  save(local, lw, "folder-doc", "b");
  const keep = (table: string, row: Record<string, unknown>) => table === "source_documents" ? row.id === "folder-doc"
    : false;
  const result = applyMirrorChanges(local, feed, { workspaceId: lw, keep });
  expect(JSON.parse(local.getSetting(lw, "schedule.lineShares")!)).toEqual({ owner: localOwner });
  expect(local.getSetting(lw, "activity.hourly")).toBe("this machine's");
  expect(local.getSetting(lw, "device.token.sha256")).toBeUndefined();
  expect(local.listSourceDocuments(lw).map((doc) => doc.id).sort()).toEqual(["folder-doc", "upload-1"]);
  expect(result.twins).toEqual({ "device-twin": "folder-doc" });

  // A later batch names the twin by its site id and lands on the local one; a delete removes the row.
  const next = server.changeSeq();
  server.setSetting(sw, "plan.ref", "see device-twin");
  server.deleteSetting(sw, "schedule.lineShares");
  applyMirrorChanges(local, mirrorChanges(server, sw, next), { workspaceId: lw, keep, twins: result.twins });
  expect(local.getSetting(lw, "plan.ref")).toBe("see folder-doc");
  expect(local.getSetting(lw, "schedule.lineShares")).toBeUndefined();

  // A table this copy does not know is refused by name, before anything is written.
  const unknown: MirrorChanges = { ...feed, changes: [{ table: "from_the_future", op: "u", key: { id: "x" }, row: { id: "x", workspace_id: sw } }] };
  expect(() => applyMirrorChanges(local, unknown, { workspaceId: lw, keep })).toThrow(/^RESTORE_UNKNOWN_TABLE:from_the_future/);
  server.close();
  local.close();
});

test("without the feed's triggers (a local ledger) writes leave the feed empty", () => {
  const store = new CrosslineStore(":memory:");
  const ws = store.createPrincipalWithWorkspace("local", "个人").workspace.id;
  store.setSetting(ws, "schedule.lineShares", "{}");
  expect(store.changeSeq()).toBe(0);
  store.close();
});

test("read-your-writes waits for the last change a device receives, never for the site's own bookkeeping", () => {
  const store = hosted();
  const ws = store.createPrincipalWithWorkspace("hosted", "个人").workspace.id;
  store.setSetting(ws, "plan.note", "the write");
  const written = store.changeSeq();
  store.setSetting(ws, "device.recent", "[1]");
  store.setSetting(ws, "device.token.sha256", "x".repeat(64));
  expect(lastTravellingSeq(store, ws)).toBe(written);
  store.close();
});

test("the 代填隐私卡 kept on the site reads the same on the linked computer, and a later change arrives in the next batch (2026-12-01)", () => {
  const server = hosted();
  const sw = server.createPrincipalWithWorkspace("hosted", "个人").workspace.id;
  const local = new CrosslineStore(":memory:");
  const lw = local.createPrincipalWithWorkspace("local", "个人").workspace.id;
  const keep = () => false;
  const since = server.changeSeq();
  // A name from before the two names, then the card as it is edited today (on either page: the computer's writes are forwarded here).
  saveProfileFact(server, sw, "full_name", "林乔", "settings");
  saveProfileFact(server, sw, "name_en", "Qiao Lin", "settings");
  server.saveSourceDocument({ id: "cv", ownerId: server.getWorkspaceOwnerId(sw)!, workspaceId: sw, kind: "text", fileName: "cv.pdf", mediaType: "application/pdf",
    sha256: "c".repeat(64), uri: "file:///x/cv.pdf", extractedText: "cv", extractionStatus: "done", createdAt: "2026-12-01T00:00:00.000Z" });
  saveProfileFact(server, sw, "resume", "cv", "settings");
  editApplyKit(server, sw, { op: "document", kind: "transcript", label: "成绩单.pdf", documentId: "cv" });
  // A sensitive item: only that it is held travels, never a value (there is none in the ledger to travel).
  recordSensitiveSlot(server, sw, "phone", true);
  const first = applyMirrorChanges(local, mirrorChanges(server, sw, since), { workspaceId: lw, keep });
  const card = (store: CrosslineStore, ws: string) => ({ profile: applicationProfile(store, ws), kit: readKit(store, ws), files: store.listSourceDocuments(ws).map((doc) => doc.id) });
  expect(card(local, lw)).toEqual(card(server, sw));
  const by = Object.fromEntries(applicationProfile(local, lw).map((item) => [item.slot, item]));
  expect(by.name_zh).toMatchObject({ present: true, value: "林乔" });
  expect(by.name_en).toMatchObject({ present: true, value: "Qiao Lin" });
  expect(by.resume).toMatchObject({ present: true, value: "cv" });
  expect(by.phone).toMatchObject({ present: true, sensitive: true });
  expect(by.phone?.value).toBeUndefined();
  expect(readKit(local, lw).documents).toEqual([expect.objectContaining({ kind: "transcript", documentId: "cv" })]);

  // A change made after the first batch reaches the computer in the next one.
  const next = server.changeSeq();
  removeProfileFact(server, sw, "name_en");
  saveProfileFact(server, sw, "school", "UW–Madison", "settings");
  applyMirrorChanges(local, mirrorChanges(server, sw, next), { workspaceId: lw, keep, twins: first.twins });
  expect(card(local, lw)).toEqual(card(server, sw));
  expect(applicationProfile(local, lw).find((item) => item.slot === "name_en")?.present).toBe(false);
  server.close();
  local.close();
});
