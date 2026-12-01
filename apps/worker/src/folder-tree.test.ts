import { describe, expect, it } from "vitest";
import { dirOf, dirtyDirs, readFolderTree, rollUpTree } from "./folder-tree";

const files = [
  { relative: "a.md", size: 1, mtimeMs: 1 },
  { relative: "x/b.md", size: 2, mtimeMs: 2 },
  { relative: "x/y/c.md", size: 3, mtimeMs: 3 },
  { relative: "z\\d.md", size: 4, mtimeMs: 4 }
];

describe("folder roll-ups (2026-12-01)", () => {
  it("names directories with / and the folder itself as empty", () => {
    expect(dirOf("a.md")).toBe("");
    expect(dirOf("x\\y\\c.md")).toBe("x/y");
    expect(Object.keys(rollUpTree(files)).sort()).toEqual(["", "x", "x/y", "z"]);
  });

  it("an unchanged folder has nothing dirty", () => {
    expect([...dirtyDirs(rollUpTree(files), rollUpTree([...files].reverse()))]).toEqual([]);
  });

  it("a change deep down dirties only its directory; its ancestors' own files are not compared again", () => {
    const after = rollUpTree(files.map((file) => file.relative === "x/y/c.md" ? { ...file, mtimeMs: 9 } : file));
    expect([...dirtyDirs(rollUpTree(files), after)]).toEqual(["x/y"]);
  });

  it("an added or removed directory is dirty; its parent is not, since its own files did not change", () => {
    const added = rollUpTree([...files, { relative: "x/new/e.md", size: 5, mtimeMs: 5 }]);
    expect([...dirtyDirs(rollUpTree(files), added)]).toEqual(["x/new"]);
    const removed = rollUpTree(files.filter((file) => !file.relative.startsWith("x/y")));
    expect([...dirtyDirs(rollUpTree(files), removed)]).toEqual(["x/y"]);
  });

  it("no saved roll-up or a different salt (the rules changed) makes everything dirty", () => {
    expect(dirtyDirs(undefined, rollUpTree(files)).size).toBe(4);
    expect(dirtyDirs(rollUpTree(files, "a"), rollUpTree(files, "b")).size).toBe(4);
  });

  it("reads back only a well-formed saved roll-up", () => {
    expect(readFolderTree(JSON.stringify({ rules: "r", dirs: rollUpTree(files) }))?.rules).toBe("r");
    expect(readFolderTree("not json")).toBeUndefined();
    expect(readFolderTree(JSON.stringify(rollUpTree(files)))).toBeUndefined();
    expect(readFolderTree(undefined)).toBeUndefined();
  });
});
