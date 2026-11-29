import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CrosslineStore } from "@crossline/db";
import { PORTRAIT_FIGURE_SETTING, type AccessContext } from "@crossline/core";
vi.mock("server-only", () => ({}));
const linked: { url?: string | undefined } = {};
vi.mock("./device-mode", () => ({ devicePrimaryUrl: () => linked.url }));
const worker = vi.hoisted(() => ({ calls: [] as Array<{ path: string; body: Record<string, unknown> }>, answer: (_body: Record<string, unknown>): void => undefined }));
vi.mock("./codex-runtime", () => {
  class CodexSupervisorRequestError extends Error { constructor(readonly status: number, readonly blocker: { code: string; message: string }) { super(blocker.message); } }
  return { CodexSupervisorRequestError, requestCodexSupervisor: vi.fn(async (_ctx: AccessContext, pathname: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    worker.calls.push({ path: pathname, body });
    try { worker.answer(body); } catch (error) { throw new CodexSupervisorRequestError(404, { code: String((error as Error).message), message: "" }); }
    return { ok: true };
  }) };
});
const session = vi.hoisted(() => ({ ctx: undefined as AccessContext | undefined }));
vi.mock("./access-guard", () => ({ resolveAccessContext: async () => ({ ctx: session.ctx }) }));
import { TEST_CTX } from "./test-support";
import { currentFigure, figureUrl } from "./figures";
import { forgetMissingFiles, replicaFile } from "./replica-files";
import { GET as figureImage } from "../app/api/portrait/image/[slot]/route";
import { GET as captureAttachment } from "../app/api/captures/[id]/attachments/route";
import { GET as material } from "../app/api/work-orders/[id]/materials/route";

let data: string;
let store: CrosslineStore;
let ctx: AccessContext;
beforeEach(() => {
  data = mkdtempSync(path.join(tmpdir(), "crossline-replica-files-"));
  vi.stubEnv("CROSSLINE_DATA_DIR", data);
  store = globalThis.crosslineStore = new CrosslineStore(":memory:");
  const { workspace } = store.createPrincipalWithWorkspace("owner", "个人");
  ctx = { ...TEST_CTX, workspaceId: workspace.id, principalId: store.getWorkspaceOwnerId(workspace.id)! };
  worker.calls.length = 0;
  worker.answer = () => undefined;
  forgetMissingFiles();
});
afterEach(() => { store.close(); globalThis.crosslineStore = undefined; linked.url = undefined; vi.unstubAllEnvs(); rmSync(data, { recursive: true, force: true }); });

const figureFile = (name: string) => path.join(data, "portrait", ctx.workspaceId.replace(/[^a-zA-Z0-9_-]/g, "_"), name);
/** The worker's part: it writes the file where the page will look. */
const delivers = (body: Record<string, unknown>) => {
  const file = body.kind === "portrait" ? figureFile(String(body.path)) : path.join(data, String(body.kind), ...String(body.path).split("/"));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "bytes");
};

test("a file this disk holds is served from it; off a linked computer a missing one is simply missing", async () => {
  delivers({ kind: "sources", path: "abc.pdf" });
  expect(await replicaFile(ctx, "sources", "abc.pdf")).toBe(path.join(data, "sources", "abc.pdf"));
  expect(await replicaFile(ctx, "sources", "gone.pdf")).toBeUndefined();
  expect(worker.calls).toEqual([]);
});

test("on a linked computer a missing file is fetched by the worker once, and one the site lacks is not asked for again at once", async () => {
  linked.url = "https://app.crossline.lol";
  worker.answer = delivers;
  expect(await replicaFile(ctx, "portrait", "u1-character.png")).toBe(figureFile("u1-character.png"));
  expect(worker.calls).toEqual([{ path: "/v1/device/file", body: { kind: "portrait", path: "u1-character.png" } }]);
  expect(await replicaFile(ctx, "portrait", "u1-character.png")).toBe(figureFile("u1-character.png"));
  expect(worker.calls).toHaveLength(1);
  worker.answer = () => { throw new Error("DEVICE_FILE_HTTP_404"); };
  expect(await replicaFile(ctx, "materials", "w1/nodes/a/analysis.md")).toBeUndefined();
  expect(await replicaFile(ctx, "materials", "w1/nodes/a/analysis.md")).toBeUndefined();
  expect(worker.calls).toHaveLength(2);
  // A path that is not plain is never passed on.
  expect(await replicaFile(ctx, "sources", "../secrets/x")).toBeUndefined();
  expect(worker.calls).toHaveLength(2);
});

test("on a linked computer a capture's attachment is fetched under its capture; one another capture's row names is not asked for", async () => {
  linked.url = "https://app.crossline.lol";
  session.ctx = ctx;
  worker.answer = delivers;
  const uri = "file:///srv/crossline/.crossline-attachments/c1/aaa.png";
  store.saveCaptureAttachment({ id: "a1", ownerId: ctx.principalId, workspaceId: ctx.workspaceId, captureId: "c1", uri, mediaType: "image/png",
    fileName: "照片.png", createdAt: "2026-11-29T10:00:00.000Z" });
  const open = (captureId: string) => captureAttachment(new Request(`http://localhost:3210/api/captures/${captureId}/attachments?uri=${encodeURIComponent(uri)}`),
    { params: Promise.resolve({ id: captureId }) });
  const answer = await open("c1");
  expect(answer.status).toBe(200);
  expect(answer.headers.get("content-type")).toBe("image/png");
  expect(await answer.text()).toBe("bytes");
  expect(worker.calls).toEqual([{ path: "/v1/device/file", body: { kind: "attachments", path: "c1/aaa.png" } }]);
  expect((await open("c2")).status).toBe(404);
  expect(worker.calls).toHaveLength(1);
});

test("on a linked computer a material the site wrote to the repository's legacy folder is fetched into this task's folder", async () => {
  linked.url = "https://app.crossline.lol";
  session.ctx = ctx;
  worker.answer = delivers;
  const uri = "file:///srv/crossline/.crossline-materials/w1/summary.md";
  store.saveMaterial({ id: "m1", ownerId: ctx.principalId, workspaceId: ctx.workspaceId, workOrderId: "w1", uri, mediaType: "text/markdown",
    sourceRefs: [], createdAt: "2026-11-29T10:00:00.000Z" });
  const answer = await material(new Request(`http://localhost:3210/api/work-orders/w1/materials?uri=${encodeURIComponent(uri)}`), { params: Promise.resolve({ id: "w1" }) });
  expect(answer.status).toBe(200);
  expect(await answer.text()).toBe("bytes");
  expect(worker.calls).toEqual([{ path: "/v1/device/file", body: { kind: "materials", path: "w1/summary.md" } }]);
});

test("on a linked computer the chosen figure holds before its file arrives, and the image route then fetches it", async () => {
  store.setSetting(ctx.workspaceId, PORTRAIT_FIGURE_SETTING, JSON.stringify({ file: "u1-character.png", at: "2026-11-29T10:00:00.000Z" }));
  expect(currentFigure(ctx)).toBeNull();
  linked.url = "https://app.crossline.lol";
  expect(currentFigure(ctx)).toEqual({ file: "u1-character.png", at: "2026-11-29T10:00:00.000Z" });
  session.ctx = ctx;
  worker.answer = delivers;
  const figure = currentFigure(ctx)!;
  const answer = await figureImage(new Request(`http://localhost:3210${figureUrl(figure)}`), { params: Promise.resolve({ slot: "character" }) });
  expect(answer.status).toBe(200);
  expect(worker.calls).toEqual([{ path: "/v1/device/file", body: { kind: "portrait", path: "u1-character.png" } }]);
});
