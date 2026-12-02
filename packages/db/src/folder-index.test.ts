import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CHANGE_FEED_SKIPPED_TABLES } from "./schema";
import { CrosslineStore, DEVICE_LOCAL_TABLES, mirrorSnapshot, replaceWorkspaceFrom } from "./index";

// The authorized folders' indexes in their own tables (migration 30, the owner's decision of 2026-12-01).
let store: CrosslineStore;
let ws: string;
beforeEach(() => {
  store = new CrosslineStore(":memory:");
  ws = store.createPrincipalWithWorkspace("user-1", "个人 workspace").workspace.id;
});
afterEach(() => store.close());

const entry = (documentId: string, extra: object = {}) => ({ size: 10, mtimeMs: 1_764_547_200_123.5, documentId, ...extra });

test("an index reads back as written; a save rewrites only what changed and deletes what is gone; removing the folder clears both tables", () => {
  store.saveFolderIndex(ws, "f1", { "a.txt": entry("d1", { created: true }), "sub\\b.m4a": entry("d2", { audio: "queued" }), "c.txt": entry("", { hard: true }) });
  expect(store.folderIndex(ws, "f1")).toEqual({ "a.txt": entry("d1", { created: true }), "sub\\b.m4a": entry("d2", { audio: "queued" }), "c.txt": entry("", { hard: true }) });
  const index = store.folderIndex(ws, "f1");
  delete index["c.txt"];
  index["sub\\b.m4a"] = { ...index["sub\\b.m4a"]!, audio: "done" };
  store.saveFolderIndex(ws, "f1", index);
  expect(store.folderIndex(ws, "f1")).toEqual({ "a.txt": entry("d1", { created: true }), "sub\\b.m4a": entry("d2", { audio: "done" }) });
  expect(store.folderIndex(ws, "f2")).toEqual({});
  expect(store.folderIndex("another", "f1")).toEqual({});

  store.saveFolderTree(ws, "f1", { rules: "r1", dirs: { "": { own: "x", tree: "y" } } });
  expect(store.folderTree(ws, "f1")).toEqual({ rules: "r1", dirs: { "": { own: "x", tree: "y" } } });
  store.deleteFolderIndex(ws, "f1");
  expect(store.folderIndex(ws, "f1")).toEqual({});
  expect(store.folderTree(ws, "f1")).toBeUndefined();
});

test("migration 30 moves the folder settings into the tables and deletes the keys; an unreadable one is dropped", () => {
  const path = `crossline-test-${randomUUID()}.db`;
  try {
    const first = new CrosslineStore(path);
    const workspace = first.createPrincipalWithWorkspace("user-1", "w").workspace.id;
    first.close();
    // The ledger as it was before migration 30: each folder's index and roll-up a settings row.
    const legacy = new Database(path);
    const put = legacy.prepare("INSERT OR REPLACE INTO settings (workspace_id, key, value, updated_at) VALUES (?, ?, ?, '2026-11-30T00:00:00Z')");
    put.run(workspace, "sources.folder.index:f1", JSON.stringify({ "notes\\a.txt": entry("d1", { created: true }), "rec.m4a": entry("", { audio: "failed", note: "太短" }) }));
    put.run(workspace, "sources.folder.tree:f1", JSON.stringify({ rules: "digest", dirs: { "": { own: "o", tree: "t" } } }));
    put.run(workspace, "sources.folder.index:broken", "not json");
    put.run("other-ws", "sources.folder.index:f9", JSON.stringify({ "x.txt": entry("d9") }));
    put.run(workspace, "sources.folders", "[]");
    legacy.exec("DROP TABLE folder_index; DROP TABLE folder_trees;");
    legacy.pragma("user_version = 29");
    legacy.close();

    const reopened = new CrosslineStore(path);
    try {
      expect(existsSync(`${path}.v29.bak`)).toBe(true);
      expect(reopened.folderIndex(workspace, "f1")).toEqual({ "notes\\a.txt": entry("d1", { created: true }), "rec.m4a": entry("", { audio: "failed", note: "太短" }) });
      expect(reopened.folderTree(workspace, "f1")).toEqual({ rules: "digest", dirs: { "": { own: "o", tree: "t" } } });
      expect(reopened.folderIndex("other-ws", "f9")).toEqual({ "x.txt": entry("d9") });
      expect(reopened.folderIndex(workspace, "broken")).toEqual({});
      const keys = (reopened.exportSnapshot(workspace).tables.settings ?? []).map((row) => String(row.key));
      expect(keys.filter((key) => key.startsWith("sources.folder."))).toEqual([]);
      expect(keys).toContain("sources.folders");
    } finally { reopened.close(); }
  } finally {
    for (const file of [path, `${path}-wal`, `${path}-shm`, `${path}.v29.bak`]) if (existsSync(file)) rmSync(file);
  }
});

test("a backup carries the tables and restores them; a backup taken before them restores its settings into them", () => {
  store.saveFolderIndex(ws, "f1", { "a.txt": entry("d1") });
  store.saveFolderTree(ws, "f1", { rules: "r", dirs: {} });
  const snapshot = store.exportSnapshot(ws);
  expect(snapshot.tables.folder_index).toHaveLength(1);
  const target = new CrosslineStore(":memory:");
  try {
    target.importSnapshot({ ...snapshot, workspaceId: "w-new", tables: Object.fromEntries(Object.entries(snapshot.tables)
      .filter(([table]) => !["principals", "workspaces", "workspace_members"].includes(table))
      .map(([table, rows]) => [table, rows.map((row) => ({ ...row, ...("workspace_id" in row ? { workspace_id: "w-new" } : {}) }))])) });
    expect(target.folderIndex("w-new", "f1")).toEqual({ "a.txt": entry("d1") });
    expect(target.folderTree("w-new", "f1")).toEqual({ rules: "r", dirs: {} });

    const old = { workspace_id: "w-old", key: "sources.folder.index:f2", value: JSON.stringify({ "b.txt": entry("d2") }), updated_at: "2026-11-01T00:00:00Z" };
    target.importSnapshot({ ...snapshot, workspaceId: "w-old", tables: { settings: [old] } });
    expect(target.folderIndex("w-old", "f2")).toEqual({ "b.txt": entry("d2") });
    expect(target.getSetting("w-old", "sources.folder.index:f2")).toBeUndefined();
  } finally { target.close(); }
});

test("this computer's own: not in the change feed, never sent to a device, and kept when a mirror replaces the workspace", () => {
  expect(DEVICE_LOCAL_TABLES).toEqual(expect.arrayContaining(["folder_index", "folder_trees"]));
  for (const table of DEVICE_LOCAL_TABLES) expect(CHANGE_FEED_SKIPPED_TABLES).toContain(table);
  const server = new CrosslineStore(":memory:");
  try {
    const sw = server.createPrincipalWithWorkspace("hosted", "个人").workspace.id;
    server.saveFolderIndex(sw, "f-site", { "site.txt": entry("ds") });
    expect(Object.keys(mirrorSnapshot(server, sw).tables)).not.toContain("folder_index");
    store.saveFolderIndex(ws, "f1", { "a.txt": entry("d1") });
    store.saveFolderTree(ws, "f1", { rules: "r", dirs: {} });
    replaceWorkspaceFrom(store, mirrorSnapshot(server, sw), { workspaceId: ws, keep: () => false, spare: [...DEVICE_LOCAL_TABLES] });
    expect(store.folderIndex(ws, "f1")).toEqual({ "a.txt": entry("d1") });
    expect(store.folderTree(ws, "f1")).toEqual({ rules: "r", dirs: {} });
    expect(store.folderIndex(ws, "f-site")).toEqual({});
  } finally { server.close(); }
});
