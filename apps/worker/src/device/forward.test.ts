import { expect, test } from "vitest";
import { forwardToSite, validForward, type ForwardAnswer } from "./forward";
import type { MirrorState } from "./mirror";

const url = "https://app.crossline.lol";
const token = "t".repeat(32);
const swaps = { toSite: [["local-ws", "site-ws"], ["folder-doc", "device-aaaa"]] as Array<[string, string]>,
  toLocal: [["site-ws", "local-ws"], ["device-aaaa", "folder-doc"]] as Array<[string, string]> };
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
const unb64 = (answer: ForwardAnswer) => JSON.parse(Buffer.from(answer.body, "base64").toString("utf8")) as unknown;

test("only the site's own API is forwarded, with the headers routes read", () => {
  expect(validForward({ method: "POST", path: "/api/work-orders/a/execution?x=1" })).toMatchObject({ path: "/api/work-orders/a/execution?x=1" });
  for (const path of ["https://evil.example/api/x", "//evil.example/api/x", "/api/../device/token", "/v1/device/link", "/api/x y"])
    expect(validForward({ method: "POST", path }), path).toBeUndefined();
  expect(validForward({ method: "TRACE", path: "/api/x" })).toBeUndefined();
  expect(validForward({ method: "POST", path: "/api/x", headers: { cookie: "s", authorization: "Bearer x", "content-type": "application/json", "x-crossline-replica": "0", "x-crossline-undo": "1" } })!.headers)
    .toEqual({ "content-type": "application/json", "x-crossline-undo": "1" });
});

test("a write goes with the device token and the site's ids, comes back with this computer's, and waits until the mirror has it", async () => {
  const calls: Array<{ url: string; headers: Record<string, string>; body?: string }> = [];
  let mirror: MirrorState = { seq: 10 };
  const fetchImpl = (async (target: URL, init: { headers: Record<string, string>; body?: Uint8Array }) => {
    calls.push({ url: target.toString(), headers: init.headers, ...(init.body ? { body: Buffer.from(init.body).toString("utf8") } : {}) });
    if (target.pathname === "/api/device/seq") return Response.json({ ok: true, seq: 12 });
    // The feed loop lands the change a moment after the site answered.
    setTimeout(() => { mirror = { seq: 12 }; }, 150);
    return Response.json({ ok: true, workspaceId: "site-ws", documentId: "device-aaaa" }, { status: 201 });
  }) as unknown as typeof fetch;
  const result = await forwardToSite({ url, token, fetch: fetchImpl, swaps, mirror: () => mirror,
    request: { method: "POST", path: "/api/source-documents/folder-doc", headers: { "content-type": "application/json" }, body: b64({ workspaceId: "local-ws", id: "folder-doc" }) } });
  expect(result.status).toBe(200);
  const answer = result.body as ForwardAnswer;
  expect(answer).toMatchObject({ status: 201, synced: true });
  expect(unb64(answer)).toEqual({ ok: true, workspaceId: "local-ws", documentId: "folder-doc" });
  expect(calls[0]).toMatchObject({ url: `${url}/api/source-documents/folder-doc`, headers: { authorization: `Bearer ${token}`, "x-crossline-replica": "1" } });
  expect(JSON.parse(calls[0]!.body!)).toEqual({ workspaceId: "site-ws", id: "device-aaaa" });
  expect(calls[1]!.url).toBe(`${url}/api/device/seq`);
});

test("a read or a refusal is not waited for; a site that cannot be reached is said as such", async () => {
  const seen: string[] = [];
  const answer = (status: number) => (async (target: URL) => { seen.push(target.pathname); return Response.json({ ok: status < 400 }, { status }); }) as unknown as typeof fetch;
  const read = await forwardToSite({ url, token, fetch: answer(200), swaps, mirror: () => ({ seq: 0 }), request: { method: "GET", path: "/api/mail/accounts" } });
  expect((read.body as ForwardAnswer).synced).toBe(true);
  const refused = await forwardToSite({ url, token, fetch: answer(409), swaps, mirror: () => ({ seq: 0 }), request: { method: "POST", path: "/api/work-orders/a/approve" } });
  expect((refused.body as ForwardAnswer).status).toBe(409);
  expect(seen).toEqual(["/api/mail/accounts", "/api/work-orders/a/approve"]);
  // A mirror that never catches up gives the answer anyway after the wait, marked not synced.
  const slow = await forwardToSite({ url, token, swaps, mirror: () => ({ seq: 0 }), waitMs: 200, request: { method: "POST", path: "/api/x" },
    fetch: (async (target: URL) => target.pathname === "/api/device/seq" ? Response.json({ seq: 5 }) : Response.json({ ok: true })) as unknown as typeof fetch });
  expect(slow.body).toMatchObject({ status: 200, synced: false });
  const down = await forwardToSite({ url, token, swaps, mirror: () => undefined, request: { method: "POST", path: "/api/x" },
    fetch: (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch });
  expect(down).toMatchObject({ status: 502, body: { blocker: { code: "REPLICA_PRIMARY_UNREACHABLE" } } });
  expect(await forwardToSite({ url, token: undefined, swaps, mirror: () => undefined, request: { method: "POST", path: "/api/x" } })).toMatchObject({ status: 401 });
});
