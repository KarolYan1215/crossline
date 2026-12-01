import { watch as fsWatch, type FSWatcher } from "node:fs";
import type { SourceFolder } from "@crossline/core";

/**
 * Live changes in authorized folders (the owner's decision of 2026-12-01). Node's recursive `fs.watch` is ReadDirectoryChangesW on
 * Windows (and FSEvents / inotify elsewhere), so it gives what `@parcel/watcher` would without a second native module in the installer.
 * While a folder is watched the pass reads only the paths that changed; it walks the whole folder (with the Merkle roll-up in
 * folder-tree.ts) only when nothing watched it yet (the first pass after the worker starts), when the watcher failed or lost events,
 * when a previous pass left files waiting, and once a day as a safety net.
 */
export type FolderPlan = { mode: "full" } | { mode: "paths"; paths: string[] } | { mode: "idle" };
export type FolderChanges = {
  plan: (folderId: string) => FolderPlan;
  /** After a pass: `full` walked everything; `waiting` files are still queued (the next pass walks again to find them). */
  done: (folderId: string, outcome: { full: boolean; waiting: number }) => void;
};

/** Changed paths kept per folder; past this the next pass walks the whole folder instead. */
export const MAX_PENDING_PATHS = 5_000;
export const FULL_WALK_EVERY_MS = 24 * 3_600_000;
const QUIET_MS = 3_000;

type State = { path: string; watcher?: FSWatcher | undefined; paths: Set<string>; overflow: boolean; needFull: boolean; lastFullAt: number };
export type WatchFn = (path: string, options: { recursive: boolean; persistent: boolean }, listener: (event: string, name: string | Buffer | null) => void) => FSWatcher;

/**
 * One watcher set per workspace. `onChange` is called once things go quiet for three seconds after a change, so the caller runs a pass.
 * Directories the walk never enters (version control, dependencies, caches — `skipFolderDirectory`) still raise events; the pass filters
 * them like the walk does, so they cost a stat at most.
 */
export function createFolderWatch(onChange: () => void, deps: { watch?: WatchFn; now?: () => number } = {}) {
  const states = new Map<string, State>();
  const watchImpl: WatchFn = deps.watch ?? ((target, options, listener) => fsWatch(target, options, listener));
  const now = () => deps.now?.() ?? Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const soon = () => { if (timer) clearTimeout(timer); timer = setTimeout(() => { timer = undefined; onChange(); }, QUIET_MS); timer.unref?.(); };

  const start = (id: string, state: State) => {
    try {
      state.watcher = watchImpl(state.path, { recursive: true, persistent: false }, (_event, name) => {
        if (name === null || name === undefined) { state.overflow = true; soon(); return; }
        const relative = String(name).replace(/\\/g, "/");
        if (!relative || relative.startsWith("../")) return;
        if (state.paths.size >= MAX_PENDING_PATHS) state.overflow = true; else state.paths.add(relative);
        soon();
      });
      state.watcher.on("error", () => { state.watcher?.close(); state.watcher = undefined; state.needFull = true; soon(); });
    } catch { state.watcher = undefined; state.needFull = true; }
    states.set(id, state);
  };

  return {
    /** Matches the watchers to the folders now authorized: new ones start (and get a full walk), removed or moved ones stop. */
    sync(folders: readonly SourceFolder[]): void {
      const wanted = new Map(folders.map((folder) => [folder.id, folder.path]));
      for (const [id, state] of states) if (wanted.get(id) !== state.path) { state.watcher?.close(); states.delete(id); }
      for (const [id, target] of wanted) if (!states.has(id)) start(id, { path: target, paths: new Set(), overflow: false, needFull: true, lastFullAt: 0 });
      // A watcher that failed is tried again on the next sync.
      for (const [id, state] of states) if (!state.watcher) start(id, state);
    },
    changes: {
      plan(folderId: string): FolderPlan {
        const state = states.get(folderId);
        if (!state?.watcher || state.needFull || state.overflow || now() - state.lastFullAt > FULL_WALK_EVERY_MS) {
          // The walk sees everything changed so far; what changes while it runs is collected afresh.
          if (state) { state.paths.clear(); state.overflow = false; }
          return { mode: "full" };
        }
        if (!state.paths.size) return { mode: "idle" };
        const paths = [...state.paths];
        state.paths.clear();
        return { mode: "paths", paths };
      },
      done(folderId: string, outcome: { full: boolean; waiting: number }): void {
        const state = states.get(folderId);
        if (!state) return;
        if (outcome.full) { state.needFull = false; state.lastFullAt = now(); }
        if (outcome.waiting > 0) state.needFull = true;
      }
    } satisfies FolderChanges,
    close(): void { for (const state of states.values()) state.watcher?.close(); states.clear(); if (timer) clearTimeout(timer); }
  };
}
export type FolderWatch = ReturnType<typeof createFolderWatch>;
