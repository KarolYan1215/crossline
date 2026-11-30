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
afterEach(() => { store.close(); globalThis.crosslineStore = undefined; vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(data, { recursive: true, force: true }); });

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
  // Streamed from disk, its length said up front.
  expect(answer.headers.get("content-length")).toBe("4");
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

/** The repository the site runs from (`process.cwd()` is its `apps/web`), with its own attachment and legacy material folders. */
const inRepository = () => vi.spyOn(process, "cwd").mockReturnValue(path.join(data, "repo", "apps", "web"));
const attachment = (owner: AccessContext, captureId: string, file: string) => store.saveCaptureAttachment({ id: `a-${captureId}`,
  ownerId: owner.principalId, workspaceId: owner.workspaceId, captureId, uri: pathToFileURL(file).href, mediaType: "image/png", fileName: "照片.png",
  createdAt: new Date().toISOString() });

test("a capture attachment only when one of the account's attachment rows names it", async () => {
  inRepository();
  const device = issueDeviceToken(ctx, "device");
  attachment(ctx, "c1", write("repo/.crossline-attachments/c1/aaa.png", "PNG mine"));
  attachment(other, "c2", write("repo/.crossline-attachments/c2/bbb.png", "PNG theirs"));
  write("repo/.crossline-attachments/c1/loose.png", "no row names it");
  expect(await (await ask(device, "attachments", "c1/aaa.png")).text()).toBe("PNG mine");
  expect((await ask(device, "attachments", "c2/bbb.png")).status).toBe(404);
  expect((await ask(device, "attachments", "c1/loose.png")).status).toBe(404);
});

test("a task's material written to the repository before the move is found there; the data directory's copy comes first", async () => {
  inRepository();
  const device = issueDeviceToken(ctx, "device");
  task(ctx, "w1");
  task(other, "w2");
  write("repo/.crossline-materials/w1/summary.md", "旧的");
  write("repo/.crossline-materials/w1/flow.json", "{\"legacy\":true}");
  write("materials/w1/flow.json", "{}");
  write("repo/.crossline-materials/w2/summary.md", "别人的");
  expect(await (await ask(device, "materials", "w1/summary.md")).text()).toBe("旧的");
  expect(await (await ask(device, "materials", "w1/flow.json")).text()).toBe("{}");
  expect((await ask(device, "materials", "w2/summary.md")).status).toBe(404);
});

/** One finished assistant run of `owner`, recorded in `directory`. */
const run = (owner: AccessContext, taskId: string, directory: string) => {
  for (const [change, payload] of [["task_requested", { title: "整理", workOrderId: "" }], ["task_completed", { directory, artifacts: [{ path: "out/report.md", bytes: 4 }] }]] as const)
    store.appendEvent({ ownerId: owner.principalId, workspaceId: owner.workspaceId, idempotencyKey: `${taskId}:${change}`, type: "agent.changed", entityId: taskId,
      payload: { ...payload, change } });
};

test("a run's file only from one of the account's own runs, recorded in that run's folder, and never a secret in it", async () => {
  vi.stubEnv("CROSSLINE_AI_OUTPUT_DIR", path.join(data, "ai-output"));
  const device = issueDeviceToken(ctx, "device");
  run(ctx, "r1", path.join(data, "ai-output", "r1"));
  run(other, "r2", path.join(data, "ai-output", "r2"));
  run(ctx, "r3", path.join(data, "elsewhere", "r3"));
  write("ai-output/r1/audit.json", "{}");
  write("ai-output/r1/out/report.md", "# 报告");
  write("ai-output/r1/.env", "TOKEN=never");
  write("ai-output/r2/out/report.md", "别人的");
  write("ai-output/r3/out/report.md", "记录在别处");
  write("ai-output/r4/out/report.md", "没有这次运行");
  expect(await (await ask(device, "outputs", "r1/out/report.md")).text()).toBe("# 报告");
  expect(await (await ask(device, "outputs", "r1/audit.json")).text()).toBe("{}");
  for (const relative of ["r1/.env", "r2/out/report.md", "r3/out/report.md", "r4/out/report.md", "r1/missing.md"])
    expect((await ask(device, "outputs", relative)).status, relative).toBe(404);
});

test("a path that climbs out, an absolute one, a backslash or an unknown kind is refused before anything is read", async () => {
  inRepository();
  const device = issueDeviceToken(ctx, "device");
  write("secrets/device-token", "never");
  write("auth.db", "never");
  write("repo/.env", "never");
  task(ctx, "w1");
  for (const [kind, relative] of [["sources", "../secrets/device-token"], ["materials", "w1/../../auth.db"], ["materials", "/etc/passwd"],
    ["sources", "..\\auth.db"], ["sources", "C:/Windows/win.ini"], ["portrait", "../../auth.db"], ["portrait", "notes.txt"],
    ["secrets", "device-token"], ["codex-home", "auth.json"], ["materials", "w1"], ["attachments", "../.env"], ["attachments", "c1/../../.env"],
    ["attachments", "c1"], ["attachments", "c1/x/y.png"], ["evidence", "w1/a.md"], ["outputs", "r1"], ["outputs", "../auth.db"],
    ["outputs", "r1/../r2/out/report.md"], ["outputs", "r1/..\\..\\auth.db"]] as const) {
    const answer = await ask(device, kind, relative);
    expect(answer.status, `${kind} ${relative}`).toBe(400);
    expect(await answer.json()).toMatchObject({ code: "DEVICE_FILE_INVALID" });
  }
});
