import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CrosslineStore } from "@crossline/db";
import { LINE_SETTING } from "@crossline/identity-packs";
import { ENERGY_CATEGORIES, PORTRAIT_SCHEMA_VERSION, SAY_DO_DIMENSIONS, SCHWARTZ_VALUES, type PortraitReport } from "@crossline/core";
import { createPortraitWriter, DOCUMENT_OPENING, documentIndex, PORTRAIT_REWRITE_MARKER, PORTRAIT_WRITER, portraitRewriteDue } from "./portrait-writer";
import { fakeRuntime } from "./testing/fake-runtime";

const SKILL = readFileSync(path.resolve(import.meta.dirname, "../../../skills/marketplace/plugins/crossline/skills/crossline-portrait/SKILL.md"), "utf8");

let store: CrosslineStore;
let workspaceId: string;
beforeEach(() => {
  store = new CrosslineStore(":memory:");
  workspaceId = store.createPrincipalWithWorkspace("user-1", "个人 workspace").workspace.id;
  store.setSetting(workspaceId, LINE_SETTING, JSON.stringify([{ id: "research", label: "研究者", color: "research", goal: "", goals: [], createdAt: "" }]));
});
afterEach(() => store.close());

const report = (overrides: Partial<PortraitReport> = {}): PortraitReport => ({
  cover: { portrait: "一名研究者。", coreConflict: "精力分散", keywords: ["研究"], tagline: "把研究做成产品", coreWord: "系统化" },
  problem: { statement: "s", gravity: [], designable: [], reframes: [] },
  compass: { workView: "w", lifeView: "l", consistency: "c", trueNorth: "n", values: SCHWARTZ_VALUES.map((value, index) => ({ name: value.name, score: 30 + index * 5, evidence: "e" })) },
  energy: { summary: "", flow: [], map: [{ activity: "写代码", skill: "high", love: "high", charge: "charge", skillScore: 80, loveScore: 80, category: ENERGY_CATEGORIES[0] }] },
  lines: { allocation: "", items: [{ lineId: "research", description: "d", goals: [], feeds: [], share: 100, targetShare: 100 }] },
  gap: { says: "说", does: "做", reading: "r", anchor: "a", realWant: "w", reframe: "f", pairs: SAY_DO_DIMENSIONS.map((dimension) => ({ dimension: dimension.label, says: 60, evidence: "e" })) },
  insights: [], sensitive: [], ...overrides
});
const saved = () => JSON.parse(store.getSetting(workspaceId, "portrait.report")!) as { version: number; at: string; schema?: number; report: PortraitReport };
// Since 2026-11-27 the narrative is the same Skill's other mode, so it runs here too: on a route of its own, where it fails and is left out
// (as it was when the narrative was a Skill these tests did not install), and the report's turns and threads are counted apart from it.
const writerRuntime = (answers: string[]) => fakeRuntime(answers, PORTRAIT_WRITER, { routes: [{ match: "\"mode\":\"narrative\"", answers: [""] }] });
const reportPrompt = (runtime: ReturnType<typeof fakeRuntime>) => runtime.prompts().find((prompt) => prompt.includes("\"mode\":\"report\""))!;
const reportThreads = (runtime: ReturnType<typeof fakeRuntime>) => runtime.threadStarts().filter((start) => String(start.developerInstructions).includes("画像报告"));

test("the Skill describes the contract: core word, the ten values, six energy categories, five say–do dimensions and the ledger's doing", () => {
  expect(SKILL).toContain("coreWord");
  for (const value of SCHWARTZ_VALUES) expect(SKILL).toContain(value.name);
  for (const category of ENERGY_CATEGORIES) expect(SKILL).toContain(category);
  for (const dimension of SAY_DO_DIMENSIONS) expect(SKILL).toContain(dimension.label);
  expect(SKILL).toContain("doing");
  expect(SKILL).not.toContain("5–8 things");
});

test("the report is saved with its schema version, and the model is given what the ledger says was done", async () => {
  const runtime = writerRuntime([JSON.stringify(report())]);
  expect(await createPortraitWriter(store, workspaceId, "C:\\repo", () => runtime.rpc)()).toEqual({ state: "written", version: 1 });
  expect(saved()).toMatchObject({ version: 1, schema: PORTRAIT_SCHEMA_VERSION });
  expect(reportPrompt(runtime)).toContain("\"doing\"");
  expect(reportPrompt(runtime)).toContain("\"sufficient\":false");
});

test("an answer whose values stay incomplete after the repairs is kept; an unknown line is left out, not the whole report", async () => {
  const nine = report({ compass: { ...report().compass, values: report().compass.values!.slice(0, 9) } });
  const runtime = fakeRuntime([JSON.stringify(nine), JSON.stringify(nine), JSON.stringify(nine)], PORTRAIT_WRITER);
  expect(await createPortraitWriter(store, workspaceId, "C:\\repo", () => runtime.rpc)()).toMatchObject({ state: "written" });
  expect(saved().report.compass.values).toHaveLength(9);
  const ghost = report({ lines: { allocation: "", items: [{ lineId: "ghost", description: "", goals: [], feeds: [] }] } });
  const ghostly = fakeRuntime([JSON.stringify(ghost)], PORTRAIT_WRITER);
  expect(await createPortraitWriter(store, workspaceId, "C:\\repo", () => ghostly.rpc)()).toMatchObject({ state: "written" });
  expect(saved().report.lines.items).toEqual([]);
});

test("three answers that never parse in one run are written again once in a fresh thread; a second failure stays blocked", async () => {
  const broken = `${JSON.stringify(report()).slice(0, 300)}"`;
  const runtime = writerRuntime([broken, broken, broken, JSON.stringify(report())]);
  expect(await createPortraitWriter(store, workspaceId, "C:\repo", () => runtime.rpc)()).toEqual({ state: "written", version: 1 });
  expect(reportThreads(runtime)).toHaveLength(2);
  const never = writerRuntime([broken]);
  expect(await createPortraitWriter(store, workspaceId, "C:\repo", () => never.rpc)()).toMatchObject({ state: "blocked", code: "SKILL_SCHEMA_INVALID" });
  expect(reportThreads(never)).toHaveLength(2);
});

const NOW = new Date("2026-10-12T12:00:00.000Z");
const keep = (value: object) => store.setSetting(workspaceId, "portrait.report", JSON.stringify(value));
// Ten finished sessions from twenty days back: enough for the say–do readings to be drawn.
function enoughExecutions() {
  for (let index = 0; index < 10; index += 1) {
    const id = `o${index}`;
    const day = new Date(NOW.getTime() - (20 - index) * 86_400_000).toISOString().slice(0, 10);
    store.saveWorkOrder({ id, ownerId: "o", workspaceId, identityId: "research", projectId: "p", milestoneId: "m", intent: id, state: "ready_for_human", riskTier: "routine",
      estimate: { p25Minutes: 10, p50Minutes: 20, p85Minutes: 40, source: "llm_prior", observationCount: 0, confidence: "low" }, payload: { materialContract: [], evidenceContract: [] } });
    store.transitionWorkOrder(workspaceId, id, { type: "human.started" }, `s:${id}`, { occurredAt: `${day}T09:00:00.000Z` });
    store.transitionWorkOrder(workspaceId, id, { type: "human.completed" }, `d:${id}`, { occurredAt: `${day}T10:00:00.000Z` });
  }
}

test("an old report is rewritten once after the new version ships; never twice, never over a run in progress", () => {
  expect(portraitRewriteDue(store, workspaceId, NOW)).toBeNull();
  keep({ version: 3, at: "2026-10-01T00:00:00.000Z", report: report() });
  expect(portraitRewriteDue(store, workspaceId, NOW)).toBe("schema");
  keep({ version: 3, at: "2026-10-01T00:00:00.000Z", schema: 1, report: report() });
  expect(portraitRewriteDue(store, workspaceId, NOW)).toBe("schema");
  store.appendEvent({ ownerId: "o", workspaceId, idempotencyKey: "req", type: "portrait.changed", entityId: workspaceId, payload: { change: "requested" } });
  expect(portraitRewriteDue(store, workspaceId, new Date())).toBeNull();
  store.setSetting(workspaceId, PORTRAIT_REWRITE_MARKER, "2026-10-14T00:00:00.000Z");
  expect(portraitRewriteDue(store, workspaceId, NOW)).toBeNull();
});

test("the marker is per schema version: a report rewritten for schema 2 is rewritten once more for 3", () => {
  store.setSetting(workspaceId, "portrait.rewrite.v2", "2026-10-12T00:00:00.000Z");
  keep({ version: 3, at: "2026-10-01T00:00:00.000Z", schema: 2, report: report() });
  expect(portraitRewriteDue(store, workspaceId, NOW)).toBe("schema");
  store.setSetting(workspaceId, PORTRAIT_REWRITE_MARKER, "2026-10-14T00:00:00.000Z");
  expect(portraitRewriteDue(store, workspaceId, NOW)).toBeNull();
});

test("the say–do part is rewritten at most monthly, once there is enough record; the old schema comes first", () => {
  keep({ version: 2, at: "2026-10-01T00:00:00.000Z", schema: PORTRAIT_SCHEMA_VERSION, report: report() });
  expect(portraitRewriteDue(store, workspaceId, NOW)).toBeNull();
  enoughExecutions();
  expect(portraitRewriteDue(store, workspaceId, NOW)).toBe("gap");
  store.setSetting(workspaceId, "portrait.gap.at", "2026-09-20T00:00:00.000Z");
  expect(portraitRewriteDue(store, workspaceId, NOW)).toBeNull();
  store.setSetting(workspaceId, "portrait.gap.at", "2026-09-10T00:00:00.000Z");
  expect(portraitRewriteDue(store, workspaceId, NOW)).toBe("gap");
  keep({ version: 2, at: "2026-10-01T00:00:00.000Z", schema: 1, report: report() });
  expect(portraitRewriteDue(store, workspaceId, NOW)).toBe("schema");
});

test("a say–do rewrite replaces the gap only: the rest, the version and the figure stay", async () => {
  const before = report();
  keep({ version: 4, at: "2026-10-01T00:00:00.000Z", schema: PORTRAIT_SCHEMA_VERSION, report: before });
  const gap = { ...before.gap, reading: "按计划投入偏低", pairs: before.gap.pairs!.map((pair) => ({ ...pair, says: 80 })) };
  const runtime = fakeRuntime([JSON.stringify({ gap })], PORTRAIT_WRITER);
  expect(await createPortraitWriter(store, workspaceId, "C:\\repo", () => runtime.rpc, { only: "gap" })()).toEqual({ state: "written", version: 4 });
  const after = saved();
  expect(after).toMatchObject({ version: 4, at: "2026-10-01T00:00:00.000Z", schema: PORTRAIT_SCHEMA_VERSION });
  expect(after.report).toEqual({ ...before, gap });
  expect(runtime.prompts()[0]).toContain("\"previous\"");
  expect(store.getSetting(workspaceId, "portrait.gap.at")).toBeTruthy();
  expect(store.listEvents(workspaceId, { type: "portrait.changed", change: "gap_rewritten" })).toHaveLength(1);
  expect(store.listEvents(workspaceId, { type: "portrait.changed", change: "written" })).toHaveLength(0);
});

// 2026-10-15 walkthrough: the first report was asked for only by the interview page that saw the last round land.
test("with no report yet, a complete interview makes the first one due; an unfinished one does not", () => {
  expect(portraitRewriteDue(store, workspaceId, NOW)).toBeNull();
  store.saveOnboardingSession({ id: "s1", ownerId: "o", workspaceId, state: "active", coverage: {}, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() });
  expect(portraitRewriteDue(store, workspaceId, NOW)).toBeNull();
  store.saveOnboardingSession({ id: "s1", ownerId: "o", workspaceId, state: "complete", coverage: {}, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() });
  expect(portraitRewriteDue(store, workspaceId, NOW)).toBe("first");
});

test("the portrait reads the files the person uploaded about themselves, not the files read from an authorized folder", async () => {
  const owner = store.getWorkspaceOwnerId(workspaceId)!;
  const doc = (id: string, fileName: string, text: string) => store.saveSourceDocument({ id, ownerId: owner, workspaceId, kind: "text", fileName,
    mediaType: "text/markdown", sha256: id, uri: `file:///x/${id}`, extractedText: text, extractionStatus: "done", createdAt: "2026-10-19T00:00:00Z" });
  doc("lecture", "Entrepreneurship.pdf", "下载的讲义正文");
  doc("profile", "personal-profile.md", "本人自述");
  store.setSetting(workspaceId, "sources.folders", JSON.stringify([{ id: "f1", path: "C:\Users\me\Downloads" }]));
  store.setSetting(workspaceId, "sources.folder.index:f1", JSON.stringify({ "Entrepreneurship.pdf": { documentId: "lecture" } }));
  const runtime = fakeRuntime([JSON.stringify(report())], PORTRAIT_WRITER);
  await createPortraitWriter(store, workspaceId, "C:\repo", () => runtime.rpc)();
  expect(runtime.prompts()[0]).toContain("本人自述");
  expect(runtime.prompts()[0]).not.toContain("下载的讲义正文");
});

test("a long file goes in as its opening, and the runs are given read_file and search_evidence to read the rest (input_too_large, 2026-11-29)", async () => {
  const owner = store.getWorkspaceOwnerId(workspaceId)!;
  store.saveOnboardingSession({ id: "s1", ownerId: owner, workspaceId, state: "complete", coverage: {}, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() });
  const tail = "全书最后一句。";
  store.saveSourceDocument({ id: "book", ownerId: owner, workspaceId, kind: "text", fileName: "book.pdf", mediaType: "text/plain", sha256: "book",
    uri: "file:///x/book", extractedText: `${"正文".repeat(1_200_000)}${tail}`, extractionStatus: "done", createdAt: "2026-10-19T00:00:00Z" });
  const runtime = writerRuntime([JSON.stringify(report())]);
  expect(await createPortraitWriter(store, workspaceId, "C:\repo", () => runtime.rpc)()).toMatchObject({ state: "written" });
  for (const prompt of runtime.prompts()) {
    expect(prompt.length).toBeLessThan(1_048_576);
    expect(prompt).not.toContain(tail);
  }
  expect(reportPrompt(runtime)).toContain("\"chars\":2400007");
  const tools = reportThreads(runtime).flatMap((start) => (start.dynamicTools as Array<{ name: string }> | undefined ?? []).map((tool) => tool.name));
  expect(tools).toEqual(expect.arrayContaining(["read_file", "search_evidence", "read_sentences", "read_ledger"]));
});

// The owner, 2026-11-26: under the points rules the interview's end no longer rewrites the sections whole; the report written then is
// what the profile's sections read, and what the report left empty keeps the profile's.
test("the report written at the end is projected into the profile; a field it left empty keeps the profile's", async () => {
  const { EMPTY_PROFILE_MODEL } = await import("@crossline/core");
  const { projectReport } = await import("./portrait-writer");
  const before = { ...EMPTY_PROFILE_MODEL, portrait: "旧的肖像", allocation: "旧的分配", careerTheme: "旧的主题", flow: ["旧的心流"] };
  const after = projectReport(before, report());
  expect(after).toMatchObject({ portrait: "一名研究者。", coreConflict: "精力分散", problem: "s", workView: "w", trueNorth: "n", says: "说", does: "做", anchor: "a", realWant: "w" });
  expect(after.energyMap).toEqual([{ activity: "写代码", skill: "high", love: "high", charge: "charge" }]);
  expect(after.values[0]).toEqual({ value: SCHWARTZ_VALUES[0]!.name, score: 30 });
  // Left empty by the report: kept. Fields the report has no place for are not touched.
  expect(after).toMatchObject({ allocation: "旧的分配", flow: ["旧的心流"], careerTheme: "旧的主题" });
});

test("the report reads every confirmed fact, not the first 120 by line and slot", async () => {
  for (let index = 0; index < 150; index++) store.upsertProfileFact({ workspaceId, identityId: "research", projectId: "", slot: `note_${String(index).padStart(3, "0")}`,
    value: `事实 ${index}`, status: "confirmed", sourceRef: "reply-1", sourceQuote: "", updatedAt: "2026-10-01T00:00:00Z" });
  const runtime = writerRuntime([JSON.stringify(report())]);
  expect(await createPortraitWriter(store, workspaceId, "C:\repo", () => runtime.rpc)()).toMatchObject({ state: "written" });
  expect(reportPrompt(runtime)).toContain("note_149");
});

// 2026-11-27 (docs/plans/condense-1127.md A2): the values' scores are the scale's, never the writer's; a value the scale did not measure is
// null in the report and keeps the profile's earlier score.
test("the values' scores come from TwIVI, over whatever the writer wrote; an unmeasured value is null and the profile keeps its score", async () => {
  const { PROFILE_INSTRUMENTS_SETTING, PROFILE_ITEMS, instrumentScores, EMPTY_PROFILE_MODEL } = await import("@crossline/core");
  const { projectReport } = await import("./portrait-writer");
  const unmeasured = SCHWARTZ_VALUES[0]!.name;
  const answers = Object.fromEntries(PROFILE_ITEMS.filter((item) => item.instrument === "twivi" && item.dimension !== unmeasured)
    .map((item, index) => [item.id, { itemId: item.id, score: 1 + (index % 6), by: "tapped", at: "2026-11-27T00:00:00Z" }]));
  store.setSetting(workspaceId, PROFILE_INSTRUMENTS_SETTING, JSON.stringify(answers));
  const runtime = writerRuntime([JSON.stringify(report())]);
  expect(await createPortraitWriter(store, workspaceId, "C:\repo", () => runtime.rpc)()).toMatchObject({ state: "written" });
  expect(reportPrompt(runtime)).toContain("\"valueScores\"");
  const scale = new Map(instrumentScores(answers as never, "twivi").map((score) => [score.dimension, score.score]));
  expect([...scale.values()].filter((score) => score !== null)).toHaveLength(9);
  const values = saved().report.compass.values!;
  expect(values.find((value) => value.name === unmeasured)!.score).toBeNull();
  for (const value of values.filter((item) => item.name !== unmeasured)) expect(value.score).toBe(scale.get(value.name));
  expect(values.map((value) => value.evidence)).toEqual(report().compass.values!.map((value) => value.evidence));
  const after = projectReport({ ...EMPTY_PROFILE_MODEL, values: [{ value: unmeasured, score: 77 }] }, saved().report);
  expect(after.values.find((value) => value.value === unmeasured)).toEqual({ value: unmeasured, score: 77 });
});

test("the person's files reach the portrait as an index — every file, its length and its opening — and are read whole on demand, never pasted in", () => {
  const cv = { id: "d1", fileName: "cv.md", text: "简历".repeat(500) };
  const book = { id: "d2", fileName: "book.pdf", text: "x".repeat(4_000_000) };
  const index = documentIndex([book, cv]);
  expect(index).toEqual([
    { id: "d2", fileName: "book.pdf", chars: 4_000_000, opening: "x".repeat(DOCUMENT_OPENING) },
    { id: "d1", fileName: "cv.md", chars: 1_000, text: cv.text }
  ]);
  // Sixty long files still fit one input with room for the rest (the runtime refuses more than 1,048,576 characters).
  expect(JSON.stringify(documentIndex(Array.from({ length: 60 }, (_, at) => ({ ...book, id: `d${at}` })))).length).toBeLessThan(150_000);
});
