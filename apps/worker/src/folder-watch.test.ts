import { EventEmitter } from "node:events";
import type { FSWatcher } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SourceFolder } from "@crossline/core";
import { FULL_WALK_EVERY_MS, MAX_PENDING_PATHS, createFolderWatch, type WatchFn } from "./folder-watch";

type Fake = { path: string; emit: (name: string | null) => void; fail: () => void; closed: boolean };

function fakeWatch() {
  const made: Fake[] = [];
  const watch: WatchFn = (target, _options, listener) => {
    const emitter = new EventEmitter() as EventEmitter & { close: () => void };
    const fake: Fake = { path: target, emit: (name) => listener("rename", name), fail: () => emitter.emit("error", new Error("gone")), closed: false };
    emitter.close = () => { fake.closed = true; };
    made.push(fake);
    return emitter as unknown as FSWatcher;
  };
  return { watch, made };
}
const folder = (id: string, path: string) => ({ id, path }) as SourceFolder;

afterEach(() => { vi.useRealTimers(); });

describe("live folder changes (2026-12-01)", () => {
  it("walks everything first, then only the changed paths, then nothing", () => {
    let now = 1_000;
    const { watch, made } = fakeWatch();
    const live = createFolderWatch(() => {}, { watch, now: () => now });
    live.sync([folder("f1", "D:\\资料")]);
    expect(made.map((item) => item.path)).toEqual(["D:\\资料"]);
    expect(live.changes.plan("f1")).toEqual({ mode: "full" });
    live.changes.done("f1", { full: true, waiting: 0 });
    expect(live.changes.plan("f1")).toEqual({ mode: "idle" });
    made[0]!.emit("week1\\notes.txt");
    made[0]!.emit("week1\\notes.txt");
    made[0]!.emit("..\\outside.md");
    expect(live.changes.plan("f1")).toEqual({ mode: "paths", paths: ["week1/notes.txt"] });
    expect(live.changes.plan("f1")).toEqual({ mode: "idle" });
    // Once a day the whole folder is walked anyway.
    now += FULL_WALK_EVERY_MS + 1;
    expect(live.changes.plan("f1")).toEqual({ mode: "full" });
    live.close();
    expect(made[0]!.closed).toBe(true);
  });

  it("lost events, too many paths, a failed watcher or files left waiting mean a full walk", () => {
    const { watch, made } = fakeWatch();
    const live = createFolderWatch(() => {}, { watch, now: () => 1 });
    live.sync([folder("f1", "D:\\a")]);
    live.changes.done("f1", { full: true, waiting: 0 });
    made[0]!.emit(null);
    expect(live.changes.plan("f1")).toEqual({ mode: "full" });
    live.changes.done("f1", { full: true, waiting: 0 });
    for (let index = 0; index <= MAX_PENDING_PATHS; index += 1) made[0]!.emit(`n${index}.md`);
    expect(live.changes.plan("f1")).toEqual({ mode: "full" });
    live.changes.done("f1", { full: true, waiting: 3 });
    expect(live.changes.plan("f1")).toEqual({ mode: "full" });
    live.changes.done("f1", { full: true, waiting: 0 });
    made[0]!.fail();
    expect(live.changes.plan("f1")).toEqual({ mode: "full" });
    // The next sync starts a new watcher for it.
    live.sync([folder("f1", "D:\\a")]);
    expect(made).toHaveLength(2);
    live.close();
  });

  it("stops watching a removed or moved folder, and calls back once things go quiet", () => {
    vi.useFakeTimers();
    const { watch, made } = fakeWatch();
    const onChange = vi.fn();
    const live = createFolderWatch(onChange, { watch });
    live.sync([folder("f1", "D:\\a"), folder("f2", "D:\\b")]);
    made[0]!.emit("x.md");
    vi.advanceTimersByTime(1_000);
    made[0]!.emit("y.md");
    expect(onChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3_000);
    expect(onChange).toHaveBeenCalledTimes(1);
    live.sync([folder("f2", "D:\\c")]);
    expect(made[0]!.closed && made[1]!.closed).toBe(true);
    expect(made[2]!.path).toBe("D:\\c");
    expect(live.changes.plan("f1")).toEqual({ mode: "full" });
    live.close();
  });
});
