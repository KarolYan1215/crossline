import { createHash } from "node:crypto";

/**
 * Per-directory roll-ups of an authorized folder (the owner's decision of 2026-12-01, Merkle-style): each directory has an `own` hash of
 * its files (name, size, modified time) and a `tree` hash of `own` plus its subdirectories' `tree` hashes. After the worker was off,
 * the startup walk compares the new roll-up with the saved one from the top: a directory whose `tree` hash is unchanged is skipped with
 * everything under it, and only directories whose `own` hash moved (or that appeared or vanished) have their files compared with the
 * index. While the worker runs, the live watcher (folder-watch.ts) says what changed and no walk is needed at all.
 */
export type TreeNode = { own: string; tree: string };
export type FolderTree = Record<string, TreeNode>;
export type TreeFile = { relative: string; size: number; mtimeMs: number };

/** `""` is the folder itself; directories use `/`. */
export const dirOf = (relative: string): string => {
  const slashed = relative.replace(/\\/g, "/");
  const at = slashed.lastIndexOf("/");
  return at < 0 ? "" : slashed.slice(0, at);
};
const parentOf = (dir: string): string | undefined => dir === "" ? undefined : dirOf(dir);
const digest = (text: string) => createHash("sha1").update(text).digest("hex").slice(0, 16);

/**
 * The roll-up of a scan. `salt` stands for everything that changes what a file becomes without changing the file — the rules (exclusions,
 * inclusions, names, 仅本地, PDK terms) — so changing them makes every directory dirty.
 */
export function rollUpTree(files: readonly TreeFile[], salt = ""): FolderTree {
  const own = new Map<string, string[]>();
  const children = new Map<string, Set<string>>();
  const touch = (dir: string) => {
    if (!own.has(dir)) own.set(dir, []);
    for (let child = dir, parent = parentOf(dir); parent !== undefined; child = parent, parent = parentOf(parent)) {
      const set = children.get(parent) ?? new Set<string>();
      set.add(child);
      children.set(parent, set);
      if (!own.has(parent)) own.set(parent, []);
    }
  };
  touch("");
  for (const file of files) {
    const relative = file.relative.replace(/\\/g, "/");
    const dir = dirOf(relative);
    touch(dir);
    own.get(dir)!.push(`${relative.slice(dir ? dir.length + 1 : 0)}\u0000${file.size}\u0000${file.mtimeMs}`);
  }
  const tree: FolderTree = {};
  const build = (dir: string): string => {
    const ownHash = digest(`${salt}\u0001${own.get(dir)!.sort().join("\u0002")}`);
    const kids = [...(children.get(dir) ?? [])].sort().map((child) => `${child}=${build(child)}`);
    const node = { own: ownHash, tree: digest(`${ownHash}\u0003${kids.join("\u0004")}`) };
    tree[dir] = node;
    return node.tree;
  };
  build("");
  return tree;
}

/**
 * Directories whose files must be compared with the index, walking down from the top and skipping every subtree whose `tree` hash is the
 * same on both sides. A directory present on one side only is dirty, and so is everything under it.
 */
export function dirtyDirs(before: FolderTree | undefined, after: FolderTree): Set<string> {
  const dirty = new Set<string>();
  if (!before) { for (const dir of Object.keys(after)) dirty.add(dir); return dirty; }
  const children = new Map<string, Set<string>>();
  for (const dir of [...Object.keys(before), ...Object.keys(after)]) {
    const parent = parentOf(dir);
    if (parent === undefined) continue;
    const set = children.get(parent) ?? new Set<string>();
    set.add(dir);
    children.set(parent, set);
  }
  const visit = (dir: string) => {
    const old = before[dir], fresh = after[dir];
    if (old && fresh && old.tree === fresh.tree) return;
    if (!old || !fresh || old.own !== fresh.own) dirty.add(dir);
    for (const child of children.get(dir) ?? []) visit(child);
  };
  visit("");
  return dirty;
}

/**
 * What is saved per folder: the roll-up and a digest of the rules it was made under. A pass driven by the watcher compares the rules
 * digest first: rules that changed since (an exclusion, 仅本地, the PDK terms) make that pass a full walk, since no file event says so.
 */
export type SavedTree = { rules: string; dirs: FolderTree };
export const rulesDigest = (salt: string): string => digest(salt);

export function readFolderTree(raw: string | undefined | null): SavedTree | undefined {
  try {
    const value = JSON.parse(raw ?? "null") as Partial<SavedTree> | null;
    return value && typeof value.rules === "string" && value.dirs && typeof value.dirs === "object" && !Array.isArray(value.dirs)
      ? { rules: value.rules, dirs: value.dirs } : undefined;
  } catch { return undefined; }
}
