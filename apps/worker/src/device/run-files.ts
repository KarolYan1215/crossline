import { existsSync } from "node:fs";
import path from "node:path";
import { REPORT_ITEMS_FILE, deviceFileFolder, deviceFilePath } from "@crossline/core";
import { listAgentTasks, resultsAwaitingReview, type AgentTaskRow, type CrosslineStore } from "@crossline/db";

/**
 * The assistant's runs, fetched ahead on a live replica (docs/device-mode.md 「文件」): the lists a page here reads at once — Today's and
 * 工作台's task cards, 待确认's results, the reports, the output folder — find a run only once its record (`audit.json`) is in
 * `data/outputs/<run>`, and a result's previews or a report's documents only once those small text files are. A page asking for each of
 * them as it renders was a burst of requests per load and an incomplete list until each run had been opened once, so this worker fetches
 * them in the background instead, a few a minute, newest first. Big files (documents, images, downloads) are still fetched when opened.
 */
export const RUN_PREFETCH = {
  /** Runs finished in the last 30 days, the latest 60 of them, and every result awaiting review however old: other older ones are fetched when a page opens them. */
  days: 30, runs: 60,
  /** Requests a tick, three at a time, a tick at most once a minute: at most 600 an hour of the device token's 3600, and only while some are missing. */
  perTick: 10, parallel: 3, gapMs: 60_000,
  /** A result's or a report's text files up to 256 KB, at most 24 a run. */
  smallBytes: 256 * 1024, filesPerRun: 24,
  /** A file the site has not got is asked for again after 5 minutes, then twice as long each time, up to a day. */
  backoffMs: 5 * 60_000, maxBackoffMs: 24 * 3_600_000
};

/** One fetch through the worker's own `fetchDeviceFile`: 200 here now, 404 not on the site, anything else the site or the token unusable. */
export type FetchRunFile = (request: { kind: "outputs"; path: string }) => Promise<{ status: number }>;

/** What a page here reads from a run without fetching: its record, and for a result under review or a report its small text files. */
function wanted(row: AgentTaskRow, withFiles: boolean): string[] {
  const files = [`${row.taskId}/audit.json`];
  if (!withFiles) return files;
  const small = row.artifacts.map((item) => ({ ...item, path: item.path.replace(/\\/g, "/") }))
    // Previews (Markdown, text, CSV), the texts names are read from, a workflow's manifest, a report's documents and its actions.
    .filter((item) => (/\.(md|csv|txt)$/i.test(item.path) || /(^|\/)workflow\.json$/i.test(item.path) || item.path === REPORT_ITEMS_FILE)
      && Number(item.bytes) <= RUN_PREFETCH.smallBytes && !item.path.split("/").some((segment) => segment.startsWith(".")))
    .map((item) => item.path);
  // A report's actions may have been written beside it after the run was recorded (`carryTopicFiles`).
  if (row.taskId.startsWith("flow-") && !small.includes(REPORT_ITEMS_FILE)) small.push(REPORT_ITEMS_FILE);
  return [...files, ...[...new Set(small)].slice(0, RUN_PREFETCH.filesPerRun).map((file) => `${row.taskId}/${file}`)];
}

export function createRunPrefetch(input: { store: CrosslineStore; workspaceId: string; dataDir: string; fetchFile: FetchRunFile; now?: () => number }) {
  const now = input.now ?? Date.now;
  const root = path.resolve(input.dataDir, ...deviceFileFolder("outputs", ""));
  const here = (relative: string) => existsSync(path.join(root, ...relative.split("/")));
  // In memory: a restart asks each missing file once more, then backs off again.
  const missing = new Map<string, { until: number; wait: number }>();
  let last = -Infinity;
  let running = false;

  /** The runs a list here may show whose folder is on the site, newest first, each with what to fetch. */
  const runs = () => {
    const rows = listAgentTasks(input.store, input.workspaceId);
    const review = new Set(resultsAwaitingReview(input.store, input.workspaceId, rows).map((row) => row.taskId));
    const since = now() - RUN_PREFETCH.days * 86_400_000;
    const at = (row: AgentTaskRow) => row.completedAt ?? row.requestedAt;
    // A run whose files the self-check found gone has nothing on the site to fetch either.
    const elsewhere = rows.filter((row) => row.directory && !row.filesGone && deviceFilePath("outputs", `${row.taskId}/audit.json`)
      && !existsSync(path.join(row.directory, "audit.json"))).sort((a, b) => at(b).localeCompare(at(a)));
    const recent = new Set(elsewhere.filter((row) => Date.parse(at(row)) >= since).slice(0, RUN_PREFETCH.runs));
    // A result awaiting review, however old, is always fetched: 待确认 lists every one.
    return elsewhere.filter((row) => recent.has(row) || review.has(row.taskId))
      .map((row) => wanted(row, review.has(row.taskId) || (row.taskId.startsWith("flow-") && (row.status === "accepted" || row.status === "needs_review"))))
      .map((files) => files.filter((file) => deviceFilePath("outputs", file)));
  };

  /**
   * One tick: the missing records first, then, with what is left of the tick's requests, the small files of runs whose record is here.
   * A file here is never asked for again; one the site has not got waits out its backoff; the site or the token failing ends the tick.
   */
  async function tick(): Promise<{ asked: number; fetched: number; missing: number }> {
    const done = { asked: 0, fetched: 0, missing: 0 };
    if (running || now() - last < RUN_PREFETCH.gapMs) return done;
    running = true;
    last = now();
    try {
      const due = (file: string) => !here(file) && (missing.get(file)?.until ?? 0) <= now();
      const plan = runs();
      let halted = false;
      const fetchAll = async (files: string[]) => {
        for (let at = 0; at < files.length && !halted; at += RUN_PREFETCH.parallel) {
          await Promise.all(files.slice(at, at + RUN_PREFETCH.parallel).map(async (file) => {
            done.asked += 1;
            const answer = await input.fetchFile({ kind: "outputs", path: file }).catch(() => ({ status: 502 }));
            if (answer.status === 200) { missing.delete(file); done.fetched += 1; return; }
            if (answer.status === 404 || answer.status === 413 || answer.status === 400) {
              const wait = Math.min(RUN_PREFETCH.maxBackoffMs, (missing.get(file)?.wait ?? RUN_PREFETCH.backoffMs / 2) * 2);
              missing.set(file, { until: now() + wait, wait });
              done.missing += 1;
              return;
            }
            halted = true;
          }));
        }
      };
      await fetchAll(plan.map((files) => files[0]!).filter(due).slice(0, RUN_PREFETCH.perTick));
      const left = RUN_PREFETCH.perTick - done.asked;
      if (!halted && left > 0) await fetchAll(plan.filter((files) => here(files[0]!)).flatMap((files) => files.slice(1)).filter(due).slice(0, left));
      return done;
    } finally { running = false; }
  }
  return { tick };
}
