import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CrosslineStore } from "@crossline/db";
import type { AccessContext } from "@crossline/core";
vi.mock("server-only", () => ({}));
import { issueDeviceToken } from "../../../../lib/energy";
import { TEST_CTX } from "../../../../lib/test-support";
import { GET } from "./route";

let data: string;
let store: CrosslineStore;
let ctx: AccessContext;
let other: AccessContext;
beforeEach(() => {
  data = mkdtempSync(path.join(tmpdir(), "crossline-device-file-"));
  vi.stubEnv("CROSSLINE_DATA_DIR", data);
  store = globalThis.crosslineStore = new CrosslineStore(":memory:");
  const mine = store.createPrincipalWithWorkspace("hosted-owner", "个人").workspace;
  const theirs = store.createPrincipalWithWorkspace("someone-else", "个人").workspace;
  ctx = { ...TEST_CTX, workspaceId: mine.id, principalId: store.getWorkspaceOwnerId(mine.id)! };
  other = { ...TEST_CTX, workspaceId: theirs.id, principalId: store.getWorkspaceOwnerId(theirs.id)! };
});
afterEach(() => { store.close(); globalThis.crosslineStore = undefined; vi.unstubAllEnvs(); rmSync(data, { recursive: true, force: true }); });

const write = (relative: string, content: string) => {
  const file = path.join(data, ...relative.split("/"));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
};
const folder = (workspaceId: string) => workspaceId.replace(/[^a-zA-Z0-9_-]/g, "_");
const ask = (token: string | undefined, kind: string, relative: string) => {
  const url = new URL("https://app.crossline.lol/api/device/file");
  url.searchParams.set("kind", kind);
  url.searchParams.set("path", relative);
  return GET(new Request(url, { headers: token ? { authorization: `Bearer ${token}` } : {} }));
};
const document = (owner: AccessContext, id: string, file: string) => store.saveSourceDocument({ id, ownerId: owner.principalId, workspaceId: owner.workspaceId,
  kind: "text", fileName: "a.txt", mediaType: "text/plain", sha256: id, uri: pathToFileURL(file).href, extractedText: "", extractionStatus: "done", createdAt: new Date().toISOString() });
const task = (owner: AccessContext, id: string) => store.saveWorkOrder({ id, ownerId: owner.principalId, workspaceId: owner.workspaceId, identityId: "research",
  projectId: "p", milestoneId: "m", intent: "写教程", state: "ready_for_human", riskTier: "milestone",
  estimate: { p25Minutes: 10, p50Minutes: 20, p85Minutes: 40, source: "llm_prior", observationCount: 0, confidence: "low" },
  payload: { materialContract: [], evidenceContract: [] } });

test("only the device token of the account opens it, and a figure comes from that account's own folder", async () => {
  write(`portrait/${folder(ctx.workspaceId)}/u1-character.png`, "mine");
  write(`portrait/${folder(other.workspaceId)}/u2-character.png`, "theirs");
  expect((await ask(undefined, "portrait", "u1-character.png")).status).toBe(401);
  expect((await ask(issueDeviceToken(ctx, "capture"), "portrait", "u1-character.png")).status).toBe(401);
  const device = issueDeviceToken(ctx, "device");
  const answer = await ask(device, "portrait", "u1-character.png");
  expect(answer.status).toBe(200);
  expect(answer.headers.get("content-type")).toBe("application/octet-stream");
  expect(await answer.text()).toBe("mine");
  // Another account's figure is not in this account's folder.
  expect((await ask(device, "portrait", "u2-character.png")).status).toBe(404);
});

test("a document file only when one of the account's documents names it; a material only under one of its own tasks", async () => {
  const device = issueDeviceToken(ctx, "device");
  document(ctx, "d1", write("sources/aaa.pdf", "%PDF mine"));
  document(other, "d2", write("sources/bbb.pdf", "%PDF theirs"));
  expect(await (await ask(device, "sources", "aaa.pdf")).text()).toBe("%PDF mine");
  expect((await ask(device, "sources", "bbb.pdf")).status).toBe(404);
  write("sources/loose.txt", "no document names it");
  expect((await ask(device, "sources", "loose.txt")).status).toBe(404);
  task(ctx, "w1");
  task(other, "w2");
  write("materials/w1/nodes/intro/tutorial.md", "# 第一步");
  write("materials/w2/flow.json", "{}");
  expect(await (await ask(device, "materials", "w1/nodes/intro/tutorial.md")).text()).toBe("# 第一步");
  expect((await ask(device, "materials", "w2/flow.json")).status).toBe(404);
  expect((await ask(device, "materials", "w1/missing.md")).status).toBe(404);
});

test("a path that climbs out, an absolute one, a backslash or an unknown kind is refused before anything is read", async () => {
  const device = issueDeviceToken(ctx, "device");
  write("secrets/device-token", "never");
  write("auth.db", "never");
  task(ctx, "w1");
  for (const [kind, relative] of [["sources", "../secrets/device-token"], ["materials", "w1/../../auth.db"], ["materials", "/etc/passwd"],
    ["sources", "..\\auth.db"], ["sources", "C:/Windows/win.ini"], ["portrait", "../../auth.db"], ["portrait", "notes.txt"],
    ["secrets", "device-token"], ["codex-home", "auth.json"], ["materials", "w1"]] as const) {
    const answer = await ask(device, kind, relative);
    expect(answer.status, `${kind} ${relative}`).toBe(400);
    expect(await answer.json()).toMatchObject({ code: "DEVICE_FILE_INVALID" });
  }
});
