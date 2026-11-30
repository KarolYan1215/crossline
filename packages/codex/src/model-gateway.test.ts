import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import { startModelGateway, type GatewayUpstream } from "./model-gateway";
import { breakdownOfResponsesUsage, flushMeteredUsage, recordMeteredUsage, setUsageSink, takeMeteredUsage, type SkillUsage } from "./usage";

/**
 * Real sockets on both sides: an upstream on 127.0.0.1 that answers like a provider, and the gateway in front of it. What is checked is
 * what a provider actually receives (path, key, body) and what Codex actually reads back.
 */
type Seen = { path: string; authorization: string | undefined; body: Record<string, unknown> };
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

async function upstream(answer: (seen: Seen, response: import("node:http").ServerResponse) => void) {
  const seen: Seen[] = [];
  const server = createServer(async (request: IncomingMessage, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const entry = { path: request.url ?? "", authorization: request.headers.authorization, body: raw ? JSON.parse(raw) as Record<string, unknown> : {} };
    seen.push(entry);
    answer(entry, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
}

async function gateway(resolve: (workspaceId: string, providerId: string) => GatewayUpstream | undefined) {
  const started = await startModelGateway({ resolve });
  closers.push(started.close);
  return started;
}

const sse = (chunks: object[]) => chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";

test("chat: the key is added by the gateway, the request translated, and the stream comes back as Responses events", async () => {
  const provider = await upstream((_seen, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(sse([{ choices: [{ delta: { content: "{\"ok\":" } }] }, { choices: [{ delta: { content: "true}" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 } }]));
  });
  const gw = await gateway((workspaceId, providerId) => workspaceId === "ws-a" && providerId === "deepseek"
    ? { kind: "chat", baseUrl: provider.base, key: "sk-secret-1234" } : undefined);
  const url = gw.urlFor("ws-a", "deepseek");
  const answer = await fetch(`${url}/responses`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "deepseek-chat", stream: true, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }) });
  const text = await answer.text();
  expect(provider.seen[0]).toMatchObject({ path: "/v1/chat/completions", authorization: "Bearer sk-secret-1234",
    body: { model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] } });
  expect(text).toContain("event: response.created");
  expect(text).toContain("\"text\":\"{\\\"ok\\\":true}\"");
  expect(text).toMatch(/event: response.completed\ndata: .*"total_tokens":12/);
});

test("a route that names its models refuses any other before it reaches the upstream (the server's key on the developer's model)", async () => {
  const provider = await upstream((_seen, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(sse([{ choices: [{ delta: { content: "{}" }, finish_reason: "stop" }] }]));
  });
  const gw = await gateway(() => ({ kind: "chat", baseUrl: provider.base, key: "server-key", thinkingControl: true, models: ["deepseek-ai/DeepSeek-V4.1-Flash"] }));
  const post = (model: unknown) => fetch(`${gw.urlFor("ws", "sponsor")}/responses`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, stream: true, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }) });
  // A compute node relays its own requests: one naming a model the route does not list never reaches the provider on the server's key.
  for (const model of ["Pro/deepseek-ai/DeepSeek-R1", "", undefined]) expect((await post(model)).status).toBe(400);
  expect(provider.seen).toHaveLength(0);
  expect((await post("deepseek-ai/DeepSeek-V4.1-Flash@think:off")).status).toBe(200);
  expect(provider.seen).toHaveLength(1);
});

test("a strict schema the endpoint refuses (400) is asked again at once in JSON mode, and the refusal is logged", async () => {
  const provider = await upstream((seen, response) => {
    if ((seen.body.response_format as { type?: string } | undefined)?.type === "json_schema") {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "unsupported keyword: pattern" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(sse([{ choices: [{ delta: { content: "{\"a\":\"x\"}" }, finish_reason: "stop" }] }]));
  });
  const logged: Array<Record<string, unknown>> = [];
  const gw = await startModelGateway({ log: (event) => logged.push(event),
    resolve: () => ({ kind: "chat", baseUrl: provider.base, key: "k", responseFormat: "json_object", strictModels: ["org/Strict"] }) });
  closers.push(gw.close);
  const schema = { type: "object", properties: { a: { type: "string", pattern: "^x$" } }, required: ["a"], additionalProperties: false };
  const answer = await fetch(`${gw.urlFor("ws", "sponsor")}/responses`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "org/Strict", stream: true, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      text: { format: { type: "json_schema", strict: true, schema, name: "s" } } }) });
  expect(answer.status).toBe(200);
  expect(await answer.text()).toContain("event: response.completed");
  expect(provider.seen.map((item) => (item.body.response_format as { type: string }).type)).toEqual(["json_schema", "json_object"]);
  expect(logged).toContainEqual(expect.objectContaining({ type: "gateway.strict_refused", model: "org/Strict", message: "unsupported keyword: pattern" }));
});

test("responses: passed through unchanged to /responses, with the key", async () => {
  const provider = await upstream((_seen, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end("event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"r\"}}\n\n");
  });
  const gw = await gateway(() => ({ kind: "responses", baseUrl: provider.base, key: "or-key" }));
  const body = { model: "openai/gpt", input: [], store: false, stream: true, text: { format: { type: "json_schema" } } };
  const answer = await fetch(`${gw.urlFor("ws", "openrouter")}/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(await answer.text()).toContain("response.completed");
  expect(provider.seen[0]).toEqual({ path: "/v1/responses", authorization: "Bearer or-key", body });
});

test("a refused key is a 401 to Codex, an upstream error is a failed response with a code it knows", async () => {
  let status = 401;
  const provider = await upstream((_seen, response) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify({ error: { message: "Insufficient Balance" } })); });
  const gw = await gateway(() => ({ kind: "chat", baseUrl: provider.base, key: "k" }));
  const post = () => fetch(`${gw.urlFor("ws", "p")}/responses`, { method: "POST", body: JSON.stringify({ model: "m", input: [] }) });
  expect((await post()).status).toBe(401);
  status = 402;
  const failed = await post();
  expect(failed.status).toBe(200);
  expect(await failed.text()).toMatch(/response.failed[\s\S]*"code":"insufficient_quota"/);
});

test("routes cannot be guessed or aimed elsewhere: an unknown route, a workspace with no provider, a GET — none reaches an upstream", async () => {
  const provider = await upstream((_seen, response) => { response.end("{}"); });
  const gw = await gateway((workspaceId) => workspaceId === "ws-a" ? { kind: "chat", baseUrl: provider.base } : undefined);
  const port = new URL(gw.urlFor("ws-a", "p")).port;
  expect((await fetch(`http://127.0.0.1:${port}/ws-a/responses`, { method: "POST", body: "{}" })).status).toBe(404);
  expect((await fetch(`${gw.urlFor("ws-b", "p")}/responses`, { method: "POST", body: "{}" })).status).toBe(404);
  expect((await fetch(`${gw.urlFor("ws-a", "p")}/responses`)).status).toBe(405);
  // Same workspace and provider, same route; another workspace, another route.
  expect(gw.urlFor("ws-a", "p")).toBe(gw.urlFor("ws-a", "p"));
  expect(gw.urlFor("ws-a", "p")).not.toBe(gw.urlFor("ws-b", "p"));
  expect(provider.seen).toHaveLength(0);
});

const ok = (response: import("node:http").ServerResponse) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(sse([{ choices: [{ delta: { content: "{}" }, finish_reason: "stop" }] }]));
};
const busy = (response: import("node:http").ServerResponse, status = 429) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: { message: "System is too busy now, 满载" } }));
};
const post = (url: string, skill: string, model = "m-main") => fetch(`${url}/responses`, { method: "POST",
  headers: { "content-type": "application/json", ...(skill ? { "x-crossline-skill": skill } : {}) }, body: JSON.stringify({ model, input: [] }) });

test("a background request refused for load waits and tries the same model again; nobody sees the refusal", async () => {
  let refusals = 2;
  const provider = await upstream((_seen, response) => { if (refusals-- > 0) busy(response); else ok(response); });
  const events: Array<Record<string, unknown>> = [];
  const started = await startModelGateway({ resolve: () => ({ kind: "chat", baseUrl: provider.base, key: "k", fallback: () => ["m-other"] }),
    backoffMs: [10, 10, 10], quickRetryMs: 10, log: (event) => events.push(event) });
  closers.push(started.close);
  const answer = await post(started.urlFor("ws", "sponsor"), "crossline:crossline-task-planner:steps");
  expect(await answer.text()).toContain("response.completed");
  // Three requests, all to the same model: background work is not moved to another (dearer) model.
  expect(provider.seen.map((seen) => seen.body.model)).toEqual(["m-main", "m-main", "m-main"]);
  expect(events.map((event) => event.action)).toEqual(["retry", "retry"]);
});

test("a person's request refused for load is tried once more, then on the next model that passed this Skill's checks", async () => {
  const provider = await upstream((seen, response) => { if (seen.body.model === "m-main") busy(response, 503); else ok(response); });
  const events: Array<Record<string, unknown>> = [];
  const asked: string[] = [];
  const started = await startModelGateway({ resolve: () => ({ kind: "chat", baseUrl: provider.base, key: "k",
    fallback: (skill, model) => { asked.push(`${skill}|${model}`); return ["m-main", "m-backup"]; } }),
    backoffMs: [10], quickRetryMs: 10, log: (event) => events.push(event) });
  closers.push(started.close);
  const answer = await post(started.urlFor("ws", "sponsor"), "crossline:crossline-onboarding");
  expect(await answer.text()).toContain("response.completed");
  expect(provider.seen.map((seen) => seen.body.model)).toEqual(["m-main", "m-main", "m-backup"]);
  expect(asked).toEqual(["crossline:crossline-onboarding|m-main"]);
  expect(events.map((event) => event.action)).toEqual(["retry", "fallback"]);
  // With no other model to go to, the refusal reaches Codex as a rate limit it retries itself.
  const none = await startModelGateway({ resolve: () => ({ kind: "chat", baseUrl: provider.base, key: "k" }), backoffMs: [10], quickRetryMs: 10, log: () => {} });
  closers.push(none.close);
  expect(await (await post(none.urlFor("ws", "sponsor"), "crossline:crossline-concierge")).text()).toMatch(/response.failed/);
});

test("a route being measured waits out a refusal like background work, even for a person's Skill, and never changes model", async () => {
  let refusals = 2;
  const provider = await upstream((_seen, response) => { if (refusals-- > 0) busy(response); else ok(response); });
  const events: Array<Record<string, unknown>> = [];
  const started = await startModelGateway({ resolve: () => ({ kind: "chat", baseUrl: provider.base, key: "k", patient: true }),
    backoffMs: [10, 10, 10], quickRetryMs: 10, log: (event) => events.push(event) });
  closers.push(started.close);
  const answer = await post(started.urlFor("sponsor-eval:m-main", "sponsor"), "crossline:crossline-onboarding");
  expect(await answer.text()).toContain("response.completed");
  expect(provider.seen.map((seen) => seen.body.model)).toEqual(["m-main", "m-main", "m-main"]);
  expect(events.map((event) => [event.interactive, event.action])).toEqual([[false, "retry"], [false, "retry"]]);
});

test("the limit on requests in flight to one model halves on a refusal and grows back with successes", async () => {
  let inFlight = 0, most = 0, refuse = true;
  const provider = await upstream((_seen, response) => {
    inFlight += 1; most = Math.max(most, inFlight);
    if (refuse) { refuse = false; inFlight -= 1; busy(response); return; }
    // Long enough that the six requests overlap on a loaded machine (the pre-commit hook beside other suites): at 30 ms they sometimes ran one by one.
    setTimeout(() => { inFlight -= 1; ok(response); }, 150);
  });
  const started = await startModelGateway({ resolve: () => ({ kind: "chat", baseUrl: provider.base, key: "k" }), initialConcurrency: 4,
    backoffMs: [10, 10], quickRetryMs: 10, log: () => {} });
  closers.push(started.close);
  const url = started.urlFor("ws", "sponsor");
  // The first refusal halves 4 to 2: at most two of the six requests reach the model at once afterwards.
  await post(url, "crossline:crossline-goal-backplanner:title").then((answer) => answer.text());
  most = 0;
  await Promise.all(Array.from({ length: 6 }, () => post(url, "crossline:crossline-goal-backplanner:title").then((answer) => answer.text())));
  expect(most).toBeLessThanOrEqual(3);
  expect(most).toBeGreaterThanOrEqual(2);
});

test("a refused upstream is answered as an error without contacting it, and an upstream redirect is not followed with the key", async () => {
  const target = await upstream((_seen, response) => { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); });
  const redirecting = await upstream((_seen, response) => { response.writeHead(307, { location: `${target.base}/responses` }); response.end(); });
  let refused: string | undefined = "provider host does not resolve to a public address";
  const gw = await gateway(() => ({ kind: "responses", baseUrl: redirecting.base, key: "sk-secret-1234", ...(refused ? { refused } : {}) }));
  const post = () => fetch(`${gw.urlFor("ws-a", "relay")}/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", input: "hi" }) });
  const blocked = await post();
  expect(blocked.status).toBe(502);
  expect(await blocked.json()).toMatchObject({ error: { code: "upstream_refused" } });
  expect(redirecting.seen).toHaveLength(0);
  refused = undefined;
  expect((await post()).status).toBe(307);
  expect(redirecting.seen).toHaveLength(1);
  expect(target.seen).toHaveLength(0);
});

test("方案 C: a route says whose it is, and tokens a node run spent are taken by the run or billed on their own", async () => {
  const started = await gateway(() => undefined);
  const route = new URL(started.urlFor("ws-a", "sponsor")).pathname;
  expect(started.workspaceOfPath(`${route}/responses`)).toBe("ws-a");
  expect(started.workspaceOfPath(`${route}/models?x=1`)).toBe("ws-a");
  expect(started.workspaceOfPath(`${route}/chat/completions`)).toBeUndefined();
  expect(started.workspaceOfPath(`/${"f".repeat(32)}/responses`)).toBeUndefined();

  const rows: SkillUsage[] = [];
  setUsageSink((usage) => rows.push(usage));
  try {
    const tokens = breakdownOfResponsesUsage({ input_tokens: 100, input_tokens_details: { cached_tokens: 40 }, output_tokens: 20,
      output_tokens_details: { reasoning_tokens: 5 }, total_tokens: 120 })!;
    expect(tokens).toEqual({ inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: 120 });
    recordMeteredUsage({ threadId: "t1", workspaceId: "ws-a" }, tokens, 0);
    recordMeteredUsage({ threadId: "t1", workspaceId: "ws-a" }, tokens, 10);
    expect(takeMeteredUsage("t1").totalTokens).toBe(240);
    expect(takeMeteredUsage("t1").totalTokens).toBe(0);
    // A request that named no thread (or one no run takes) is still billed, once it has been quiet half an hour.
    recordMeteredUsage({ workspaceId: "ws-a", skill: "crossline-task-planner:steps", model: "m1" }, tokens, 0);
    flushMeteredUsage(30 * 60_000, 10 * 60_000);
    expect(rows).toHaveLength(0);
    flushMeteredUsage(30 * 60_000, 31 * 60_000);
    expect(rows).toEqual([expect.objectContaining({ workspaceId: "ws-a", skillName: "crossline-task-planner:steps", model: "m1", totalTokens: 120, purpose: "node_unclaimed" })]);
  } finally { setUsageSink(undefined); }
});
