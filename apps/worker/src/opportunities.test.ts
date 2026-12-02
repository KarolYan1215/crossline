import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  CCFDDL_URL, RUNTIME_OWNER_SETTING, SCOUT_NEEDS_SETTING, SCOUT_PURPOSE, SCOUT_STATS_SETTING, WATCHES_SETTING, emptyStats, readScoutStats,
  type StoredNeed, type StoredWatch
} from "@crossline/core";
import { CrosslineStore, readWatchList, saveWatchList } from "@crossline/db";
import {
  MAIL_CANDIDATES_SETTING, OPPORTUNITY_NEEDS, OPPORTUNITY_READER, deriveWatches, lineNodeEventsSince, opportunityAgentOn, runWatch, todayFor, watchesDeriveDue, watchesToRun
} from "./opportunities";
import { afterScout, opportunityScoutDue } from "./opportunity-scout";
import { LINE_SETTING } from "@crossline/identity-packs";
import { fakeRuntime } from "./testing/fake-runtime";

let store: CrosslineStore;
let ws: string;
const NOW = new Date("2026-11-01T12:00:00.000Z");
beforeEach(() => {
  store = new CrosslineStore(":memory:");
  ws = store.createPrincipalWithWorkspace("u", "w").workspace.id;
});
afterEach(() => store.close());

const watch = (over: Partial<StoredWatch> = {}): StoredWatch => ({
  id: "need:research:venue", lineId: "research", title: "顶会投稿", why: "研究线的论文需要投稿去处", origin: "derived",
  basis: { factIds: [], milestoneIds: [], opportunityIds: [] }, query: "NeurIPS", tools: ["deadline_list"], targets: [], judge: "顶会", explore: false,
  everyDays: 1, horizonDays: 365, state: "active", stats: emptyStats(), createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), leadDays: 30,
  prescreen: [], weight: 1, strictness: 0, ...over
});

const routes = (map: Record<string, { body: string; type: string }>) => ({
  isPublicHost: async () => true,
  fetchImpl: (async (input: string | URL | Request) => {
    const url = String(input);
    const hit = Object.entries(map).find(([prefix]) => url.startsWith(prefix));
    return hit ? new Response(hit[1].body, { status: 200, headers: { "content-type": hit[1].type } }) : new Response("not found", { status: 404 });
  }) as typeof fetch
});
const setUp = () => store.saveOnboardingSession({ id: "s", ownerId: "o", workspaceId: ws, state: "complete", coverage: {}, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() });
const usage = (purpose: string, inputTokens: number, at = NOW.toISOString()) => store.saveModelUsage({ workspaceId: ws, skill: "x", tier: "mid", model: "m", effort: "high",
  spendMode: "normal", threadId: "t", ok: true, errorCode: "", repairs: 0, turns: 1, inputTokens, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0,
  totalTokens: inputTokens, durationMs: 1, at, purpose } as Parameters<CrosslineStore["saveModelUsage"]>[0]);

test("only the machine owner's workspace runs the agent, on the hosted beta too", () => {
  const guest = store.createPrincipalWithWorkspace("g", "g").workspace.id;
  store.setSetting(ws, RUNTIME_OWNER_SETTING, "1");
  expect(opportunityAgentOn(store, ws, {})).toBe(true);
  expect(opportunityAgentOn(store, guest, {})).toBe(false);
  expect(opportunityAgentOn(store, ws, { CROSSLINE_PUBLIC_BETA: "1" })).toBe(true);
  expect(opportunityAgentOn(store, guest, { CROSSLINE_PUBLIC_BETA: "1" })).toBe(false);
});

test("watches are not derived before the account is set up; a result, a gate or a confirmed sign-up is a node of its line", () => {
  expect(watchesDeriveDue(store, ws, NOW)).toEqual([]);
  setUp();
  expect(watchesDeriveDue(store, ws, NOW)).toContain("research");
  expect(lineNodeEventsSince(store, ws, NOW.toISOString()).size).toBe(0);
  store.appendEvent({ ownerId: "o", workspaceId: ws, idempotencyKey: "r1", type: "opportunity.changed", entityId: "opp-1", payload: { lineId: "research", result: "rejected", change: "result" } });
  store.appendEvent({ ownerId: "o", workspaceId: ws, idempotencyKey: "x1", type: "capture.changed", entityId: "c-1", payload: { lineId: "media", change: "discarded" } });
  const nodes = lineNodeEventsSince(store, ws, "");
  expect([...nodes.keys()]).toEqual(["research"]);
  expect(nodes.get("research")?.[0]?.type).toBe("opportunity.changed:result");
});

test("old needs become watches one to one, decisions kept, and a migrated deadline list is run without a model", async () => {
  const yaml = `- title: NeurIPS
  description: Neural Information Processing Systems
  dblp: nips
  confs:
    - year: 2027
      link: https://neurips.cc
      timezone: AoE
      place: Sydney
      timeline:
        - deadline: '2027-05-15 23:59:59'
        - deadline: '2026-05-15 23:59:59'
`;
  const need = (over: Partial<StoredNeed>): StoredNeed => ({ id: "need:research:venue", lineId: "research", kind: "stream", title: "顶会投稿", why: "论文去处",
    factIds: [], milestoneIds: [], leadDays: 30, eligibility: [], sources: [{ kind: "deadline_list", list: "ccfddl", query: "NeurIPS" }], state: "tracking", ...over });
  store.setSetting(ws, SCOUT_NEEDS_SETTING, JSON.stringify([need({}), need({ id: "need:research:no", state: "declined" }), need({ id: "need:research:new", state: "proposed" })]));
  const watches = readWatchList(store, ws);
  expect(watches.map((item) => [item.id, item.state, item.origin])).toEqual([
    ["need:research:venue", "active", "migrated"], ["need:research:no", "retired", "migrated"], ["need:research:new", "proposed", "migrated"]]);
  expect(store.getSetting(ws, SCOUT_NEEDS_SETTING)).toContain("tracking");
  const deps = { client: () => undefined, cwd: ".", http: routes({ [CCFDDL_URL]: { body: yaml, type: "text/yaml" } }), now: () => NOW, costSince: () => 0 };
  const first = await runWatch(store, ws, watches[0]!, deps);
  expect(first).toMatchObject({ found: 1, fresh: 1, surfaced: 1, modelCalls: 0 });
  expect(store.listOpportunities(ws)[0]).toMatchObject({ title: "NeurIPS 2027", needId: "need:research:venue", deadlines: [{ day: "2027-05-15" }] });
  expect(readWatchList(store, ws)[0]?.stats).toMatchObject({ runs: 1, found: 1, surfaced: 1, outcomes: { surfaced: 1 } });
  expect(watchesToRun(store, ws, NOW)).toEqual([]);
  const again = await runWatch(store, ws, readWatchList(store, ws)[0]!, deps);
  expect(again).toMatchObject({ found: 1, fresh: 0, surfaced: 0 });
});

test("a page that has not changed is not read again; a changed one is", async () => {
  let body = "<p>Spring School 2027. Applications close on December 1, 2026.</p>";
  const http = { isPublicHost: async () => true, fetchImpl: (async () => new Response(body, { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch };
  const answer = JSON.stringify({ items: [{ pageId: "p1", url: "https://school.example.org/", title: "Spring School 2027", organizer: "Example", kind: "application",
    deadlines: [{ day: "2026-12-01", quote: "Applications close on December 1, 2026" }], startsAt: { day: "", quote: "" },
    cost: { known: false, amount: 0, currency: "", quote: "" }, location: "", eligibility: [], needsAccount: false, materials: [], consents: [], registrationUrl: "" }], blocked: "" });
  const runtime = fakeRuntime([answer, answer], OPPORTUNITY_READER);
  const page = watch({ tools: ["web_fetch"], targets: [{ tool: "web_fetch", url: "https://school.example.org/" }] });
  saveWatchList(store, ws, [page]);
  const deps = { client: () => runtime.rpc, cwd: ".", http, now: () => NOW, costSince: () => 120 };
  expect(await runWatch(store, ws, page, deps)).toMatchObject({ fresh: 1, modelCalls: 1 });
  expect(await runWatch(store, ws, page, deps)).toMatchObject({ fresh: 0, modelCalls: 0 });
  body = "<p>Spring School 2027. Applications close on December 1, 2026. Now with travel grants.</p>";
  expect(await runWatch(store, ws, page, deps)).toMatchObject({ modelCalls: 1 });
  expect(readWatchList(store, ws)[0]?.stats).toMatchObject({ runs: 3, cost: 360 });
});

test("today is the person's own: a deadline that is today in Chicago is still open after midnight UTC", async () => {
  const lateNight = new Date("2026-11-02T03:00:00.000Z");
  expect(todayFor(store, ws, lateNight)).toBe("2026-11-01");
  store.setSetting(ws, MAIL_CANDIDATES_SETTING, JSON.stringify([{ key: "m1", lineId: "research", subject: "Call for Workshop Papers",
    from: "chair@example.org", text: "Submissions are due November 1, 2026.", url: "https://example.org/workshop", at: NOW.toISOString() }]));
  const answer = JSON.stringify({ items: [{ pageId: "p1", url: "https://example.org/workshop", title: "Workshop", organizer: "Example", kind: "application",
    deadlines: [{ day: "2026-11-01", quote: "Submissions are due November 1, 2026" }], startsAt: { day: "", quote: "" },
    cost: { known: false, amount: 0, currency: "", quote: "" }, location: "", eligibility: [], needsAccount: false, materials: [], consents: [], registrationUrl: "" }], blocked: "" });
  const runtime = fakeRuntime([answer], OPPORTUNITY_READER);
  const result = await runWatch(store, ws, watch({ tools: [], targets: [] }), { client: () => runtime.rpc, cwd: ".", http: routes({}), now: () => lateNight, costSince: () => 0 });
  expect(result.fresh).toBe(1);
  expect(store.listOpportunities(ws)[0]?.foundVia).toBe("mail");
  expect(store.getSetting(ws, MAIL_CANDIDATES_SETTING)).toBe("[]");
});

test("an infeasible find is kept but never surfaced", async () => {
  const yaml = `- title: ICML
  description: Machine Learning
  confs:
    - year: 2027
      link: https://icml.cc
      timezone: AoE
      place: Seoul
      timeline:
        - deadline: '2027-01-30 23:59:59'
`;
  const result = await runWatch(store, ws, watch({ query: "ICML", targets: [{ tool: "deadline_list", list: "ccfddl", query: "ICML" }] }), {
    client: () => undefined, cwd: ".", http: routes({ [CCFDDL_URL]: { body: yaml, type: "text/yaml" } }), now: () => NOW, costSince: () => 0,
    feasibility: async () => ({ state: "infeasible", reasons: [{ code: "visa_too_late", detail: "签证来不及" }] })
  });
  expect(result).toMatchObject({ fresh: 1, surfaced: 0 });
  expect(store.listOpportunities(ws)[0]?.feasibility).toMatchObject({ state: "infeasible" });
  expect(store.listEvents(ws, { type: "opportunity.changed", change: "outcome" })).toEqual([]);
});

test("exploration waits once it has had its 20% of the week", () => {
  saveWatchList(store, ws, [watch(), watch({ id: "explore:research:x", explore: true, origin: "scout" })]);
  expect(watchesToRun(store, ws, NOW).map((item) => item.id)).toEqual(["need:research:venue", "explore:research:x"]);
  usage("opportunity:watch:need:research:venue", 1000);
  usage(SCOUT_PURPOSE, 400);
  expect(watchesToRun(store, ws, NOW).map((item) => item.id)).toEqual(["need:research:venue"]);
  store.setSetting(ws, SCOUT_STATS_SETTING, JSON.stringify({ runs: 0, cost: 0, outcomes: {} }));
  setUp();
  expect(opportunityScoutDue(store, ws, NOW)).toBe(false);
});

test("deriving proposes watches and never one for work already done", async () => {
  setUp();
  store.upsertProfileFact({ workspaceId: ws, identityId: "research", projectId: "", slot: "stage", value: "PhD 二年级", status: "confirmed", sourceRef: "reply-1",
    sourceQuote: "PhD 二年级", updatedAt: NOW.toISOString() });
  const proposal = (key: string, title: string) => ({ key, title, why: "研究线需要暑期实习", factIds: ["research//stage"], milestoneIds: [], query: "暑期研究实习",
    judge: "研究型岗位", tools: ["ats_board"], targets: [{ tool: "ats_board", provider: "greenhouse", board: "lab", query: "intern" }], everyDays: 3, horizonDays: 200,
    leadDays: 30, cycle: { opensMonth: 0, closesMonth: 0, basis: "", sourceUrl: "" }, prescreen: [] });
  const runtime = fakeRuntime([JSON.stringify({ watches: [proposal("intern", "暑期研究实习"), proposal("other", "顶会 workshop")], blocked: "" })], OPPORTUNITY_NEEDS);
  saveWatchList(store, ws, [watch({ id: "need:research:old", title: "顶会 workshop 投稿", state: "retired", retiredBy: "person" })]);
  const result = await deriveWatches(store, ws, "research", { client: () => runtime.rpc, cwd: ".", http: routes({}), now: () => NOW, webBlocker: () => undefined });
  expect(result).toEqual({ proposed: 1 });
  expect(readWatchList(store, ws).find((item) => item.id === "need:research:intern")).toMatchObject({ state: "proposed", origin: "derived", everyDays: 3 });
  expect(JSON.parse(store.getSetting(ws, WATCHES_SETTING)!)).toHaveLength(2);
});

test("after the person changes a line's goal, the next derivation is told the goal the kept watches were made for (2026-11-30)", async () => {
  setUp();
  const lines = (goal: string) => store.setSetting(ws, LINE_SETTING, JSON.stringify([{ id: "research", label: "研究", goals: [goal] }]));
  const derive = async (at: Date) => {
    const runtime = fakeRuntime([JSON.stringify({ watches: [], blocked: "已有的盯着都还在看" })], OPPORTUNITY_NEEDS);
    await deriveWatches(store, ws, "research", { client: () => runtime.rpc, cwd: ".", http: routes({}), now: () => at, webBlocker: () => undefined });
    return runtime.prompts().join("\n");
  };
  lines("类脑硬件方向的研究者");
  expect(await derive(NOW)).not.toContain("goalBefore");
  // The research direction widened: the old watches stay, and the derivation sees what changed.
  lines("新型计算范式方向的研究者，近两年以类脑硬件为重点");
  const after = await derive(new Date(NOW.getTime() + 86_400_000));
  expect(after).toContain("\"goalBefore\":\"类脑硬件方向的研究者\"");
  expect(after).toContain("新型计算范式");
  // Once a derivation has run for the new goal, it is no longer news.
  expect(await derive(new Date(NOW.getTime() + 2 * 86_400_000))).not.toContain("goalBefore");
});

test("the scout's file is checked like any find; its watches wait in 视野外 as proposals", async () => {
  store.saveMilestone({ id: "m-lab", ownerId: "o", workspaceId: ws, identityId: "research", projectId: "", title: "visit two neuromorphic labs", version: 1, status: "approved" });
  const dir = mkdtempSync(path.join(tmpdir(), "scout-"));
  writeFileSync(path.join(dir, "scout.json"), JSON.stringify({
    opportunities: [
      { url: "https://lab.example.org/day", title: "Open Day", organizer: "Lab", kind: "event", lineId: "research",
        deadlines: [{ day: "2026-11-10", quote: "Register by November 10, 2026" }], eligibility: [], why: "近",
        type: "event", reason: "类脑实验室开放日", lines: [{ lineId: "research", confidence: 0.8, reason: "正对参观实验室的里程碑", anchors: ["m-lab"] }] },
      // No lines given: its one line rests on nothing, so it waits for 视野外 (§18) even though it is near.
      { url: "https://lab.example.org/day", title: "Lab Tour", organizer: "Lab", kind: "event", lineId: "research",
        deadlines: [{ day: "2026-11-10", quote: "Register by November 10, 2026" }], eligibility: [], why: "近" },
      { url: "https://made.example.org/", title: "Invented", organizer: "Nobody", kind: "event", lineId: "research",
        deadlines: [{ day: "2026-11-20", quote: "Due November 20, 2026" }], eligibility: [] }
    ],
    watches: [{ lineId: "research", key: "open-days", title: "实验室开放日", why: "相邻方向", query: "实验室 开放日", judge: "同方向", tools: ["web_search"] }],
    notes: ["试了两条线的交叉"]
  }));
  const http = routes({ "https://lab.example.org/": { body: "<h1>Open Day</h1><p>Neuromorphic lab. Lab Tour too. Register by November 10, 2026.</p>", type: "text/html" } });
  const result = await afterScout(store, ws, { state: "done", taskId: "scout-1", directory: dir } as never, NOW, { http, now: () => NOW, costSince: () => 900 });
  rmSync(dir, { recursive: true, force: true });
  expect(result).toEqual({ kept: 2, surfaced: 1, watches: 1 });
  expect(store.listOpportunities(ws).find((row) => row.title === "Open Day")).toMatchObject({ needId: "scout:2026-11-01", type: "event" });
  expect(store.listOpportunities(ws).find((row) => row.title === "Lab Tour")?.lines?.[0]?.relevance).toBeLessThan(0.6);
  expect(readWatchList(store, ws)[0]).toMatchObject({ id: "explore:research:open-days", state: "proposed", origin: "scout", explore: true });
  expect(readScoutStats(store.getSetting(ws, SCOUT_STATS_SETTING))).toMatchObject({ runs: 1, cost: 900, outcomes: { surfaced: 1 } });
});

test("an arxiv target reads the newest papers through the public API, one reading each; a paper older than a month is not new", async () => {
  setUp();
  store.setSetting(ws, RUNTIME_OWNER_SETTING, "1");
  const entry = (id: string, title: string, published: string) => `<entry><id>http://arxiv.org/abs/${id}</id><published>${published}</published>`
    + `<title>${title}</title><summary>We train spiking networks on chip.</summary><author><name>A. Author</name></author></entry>`;
  const feed = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${entry("2611.00001v1", "Spiking &amp; Sparse", "2026-10-30T10:00:00Z")}`
    + `${entry("2601.00002v1", "Old paper", "2026-01-02T10:00:00Z")}</feed>`;
  const runtime = fakeRuntime([JSON.stringify({ items: [] })], OPPORTUNITY_READER);
  await runWatch(store, ws, watch({ tools: ["arxiv"], targets: [{ tool: "arxiv", query: "all:\"spiking neural network\"" }] }),
    { client: () => runtime.rpc, cwd: ".", http: routes({ "https://export.arxiv.org/api/query?search_query=": { body: feed, type: "application/atom+xml" } }), now: () => NOW, costSince: () => 0 });
  const prompts = runtime.prompts().join("\n");
  expect(prompts).toContain("Spiking & Sparse");
  expect(prompts).toContain("https://arxiv.org/abs/2611.00001v1");
  expect(prompts).not.toContain("Old paper");
});

// Review of 2026-11-25: the reader's input carries the person's confirmed facts (`person`) since the eligibility widening, so its web
// search is `web_research`'s separate scout run, never the hosted search on the thread that holds them.
test("a web search watch never opens the hosted search on the thread holding the person's facts", async () => {
  store.setSetting(ws, RUNTIME_OWNER_SETTING, "1");
  const runtime = fakeRuntime([JSON.stringify({ items: [] })], OPPORTUNITY_READER);
  await runWatch(store, ws, watch({ tools: ["web_search"], targets: [{ tool: "web_search", query: "summer research internship" }] }),
    { client: () => runtime.rpc, cwd: ".", http: routes({}), now: () => NOW, costSince: () => 0, webBlocker: () => undefined });
  const config = runtime.threadStarts()[0]!.config as Record<string, unknown>;
  expect(config).toMatchObject({ web_search: "disabled" });
});

test("a search that brings back the pages it did last run opens none again; each reading sets the watch's next check, and an ending is final (2026-12-01)", async () => {
  store.setSetting(ws, RUNTIME_OWNER_SETTING, "1");
  let fetched = 0;
  const http = { isPublicHost: async () => true, fetchImpl: (async () => { fetched += 1;
    return new Response("<h1>Lab Summer Intern 2027</h1><p>Lab Summer Intern 2027. Applications close on December 1, 2026.</p>", { status: 200, headers: { "content-type": "text/html" } }); }) as unknown as typeof fetch };
  const item = { pageId: "", url: "https://lab.example.org/intern", title: "Lab Summer Intern 2027", organizer: "Lab", kind: "application",
    deadlines: [{ day: "2026-12-01", quote: "Applications close on December 1, 2026" }], startsAt: { day: "", quote: "" },
    cost: { known: false, amount: 0, currency: "", quote: "" }, location: "", eligibility: [], needsAccount: false, materials: [], consents: [], registrationUrl: "" };
  const reading = (next: Record<string, unknown>) => JSON.stringify({ items: [item], blocked: "", next: { days: 10, reason: "截止前一个月", stage: "", ended: "", conclusion: "", ...next } });
  const runtime = fakeRuntime([reading({}), reading({ days: 3, reason: "截止在即" }), reading({ ended: "deadline", conclusion: "截止已过，无待办" })], OPPORTUNITY_READER);
  const searching = watch({ tools: ["web_search"], targets: [{ tool: "web_search", query: "lab summer intern" }] });
  saveWatchList(store, ws, [searching]);
  const deps = { client: () => runtime.rpc, cwd: ".", http, now: () => NOW, costSince: () => 0, webBlocker: () => undefined };
  expect(await runWatch(store, ws, searching, deps)).toMatchObject({ fresh: 1, modelCalls: 1 });
  expect(fetched).toBe(1);
  expect(readWatchList(store, ws)[0]).toMatchObject({ everyDays: 10, cadenceReason: "截止前一个月", nextCheckAt: "2026-11-11T12:00:00.000Z" });
  // The same result set: the page is not opened again, and the next reading is told.
  expect(await runWatch(store, ws, readWatchList(store, ws)[0]!, deps)).toMatchObject({ fresh: 0, modelCalls: 1 });
  expect(fetched).toBe(1);
  expect(readWatchList(store, ws)[0]).toMatchObject({ everyDays: 3, cadenceReason: "截止在即" });
  await runWatch(store, ws, readWatchList(store, ws)[0]!, deps);
  expect(JSON.parse(runtime.prompts()[2]!.slice(runtime.prompts()[2]!.indexOf("{"))).watch).toMatchObject({ next: true, lastResultsSame: true });
  expect(readWatchList(store, ws)[0]).toMatchObject({ state: "concluded", conclusion: { by: "deadline", text: "截止已过，无待办" } });
  expect(watchesToRun(store, ws, new Date("2027-01-01T00:00:00Z"))).toEqual([]);
});

test("the search API's pages decide before any model whether a search target has anything new; a query carrying the person is never sent (2026-12-01)", async () => {
  store.setSetting(ws, RUNTIME_OWNER_SETTING, "1");
  const reading = JSON.stringify({ items: [], blocked: "", next: { days: 7, reason: "每周看一次", stage: "", ended: "", conclusion: "" } });
  const runtime = fakeRuntime([reading, reading], OPPORTUNITY_READER);
  let hits = ["https://a.example.org/1", "https://b.example.org/2"];
  const sent: string[] = [];
  const backend = { id: "test", search: async (query: string) => { sent.push(query); return hits.map((url) => ({ title: url, url, snippet: "" })); } };
  const guard = async () => ({ terms: ["张三"], passages: [] }) as never;
  const searching = watch({ tools: ["web_search"], targets: [{ tool: "web_search", query: "summer research internship" }] });
  saveWatchList(store, ws, [searching]);
  const deps = { client: () => runtime.rpc, cwd: ".", http: routes({}), now: () => NOW, costSince: () => 0, webBlocker: () => undefined, preSearch: { backend, guard } };
  // First time: the model searches (nothing to compare with).
  expect(await runWatch(store, ws, searching, deps)).toMatchObject({ modelCalls: 1 });
  // The same pages from the API: no model run.
  expect(await runWatch(store, ws, readWatchList(store, ws)[0]!, deps)).toMatchObject({ modelCalls: 0 });
  // A new page: the model searches again.
  hits = [...hits, "https://c.example.org/3"];
  expect(await runWatch(store, ws, readWatchList(store, ws)[0]!, deps)).toMatchObject({ modelCalls: 1 });
  expect(sent).toEqual(["summer research internship", "summer research internship", "summer research internship"]);
  // A query with the person's name never reaches the API; the model's own (guarded) search runs as before.
  const named = watch({ id: "need:research:named", tools: ["web_search"], targets: [{ tool: "web_search", query: "张三 summer internship" }] });
  const before = sent.length;
  await runWatch(store, ws, named, { ...deps, client: () => fakeRuntime([reading], OPPORTUNITY_READER).rpc });
  expect(sent.length).toBe(before);
});
