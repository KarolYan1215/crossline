import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CrosslineStore } from "@crossline/db";
import { RECORDING_VOICEPRINT_CONSENT, uploadRules, type UploadSurface } from "@crossline/core";
vi.mock("server-only", () => ({}));
vi.mock("./codex-runtime", () => ({ requestCodexSupervisor: vi.fn(async () => ({})), CodexSupervisorRequestError: class extends Error {} }));
vi.mock("./access-guard", async () => ({ resolveAccessContext: async () => ({ ctx: (await import("./test-support")).TEST_CTX }) }));
import { TEST_CTX } from "./test-support";
import { POST as onboardingSources } from "../app/api/onboarding/sources/route";
import { POST as conversationFiles } from "../app/api/conversation/files/route";
import { POST as provide } from "../app/api/work-orders/[id]/steps/provide/route";
import { POST as evidence } from "../app/api/work-orders/[id]/evidence-attachments/route";
import { POST as confirm } from "../app/api/confirm/[id]/route";
import { POST as captureAttachments } from "../app/api/captures/[id]/attachments/route";
import { POST as importUpload } from "../app/api/import/upload/route";
import { POST as voiceprint } from "../app/api/recordings/voiceprint/route";

let dir: string;
let store: CrosslineStore;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "crossline-upload-routes-"));
  vi.stubEnv("CROSSLINE_DATA_DIR", dir);
  vi.stubEnv("CROSSLINE_SEED_EXAMPLES", "");
  store = globalThis.crosslineStore = new CrosslineStore(":memory:");
});
afterEach(() => { store.close(); globalThis.crosslineStore = undefined; vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

const params = { params: Promise.resolve({ id: "x1" }) };
const ROUTES: Array<[UploadSurface, string, (request: Request) => Promise<Response>]> = [
  ["sources", "/api/onboarding/sources", (request) => onboardingSources(request)],
  ["conversation", "/api/conversation/files", (request) => conversationFiles(request)],
  ["provide", "/api/work-orders/x1/steps/provide", (request) => provide(request, params)],
  ["evidence", "/api/work-orders/x1/evidence-attachments", (request) => evidence(request, params)],
  ["evidence", "/api/confirm/x1", (request) => confirm(request, params)],
  ["capture", "/api/captures/x1/attachments", (request) => captureAttachments(request, params)],
  ["import", "/api/import/upload", (request) => importUpload(request)],
  ["voiceprint", "/api/recordings/voiceprint", (request) => voiceprint(request)]
];

test.each([false, true])("every upload route refuses a send over its total with 413 before reading the body (hosted: %s)", async (hosted) => {
  if (hosted) vi.stubEnv("CROSSLINE_PUBLIC_BETA", "1");
  store.setSetting(TEST_CTX.workspaceId, RECORDING_VOICEPRINT_CONSENT, "granted");
  const formData = vi.spyOn(Request.prototype, "formData");
  const arrayBuffer = vi.spyOn(Request.prototype, "arrayBuffer");
  for (const [surface, url, post] of ROUTES) {
    const bytes = uploadRules(surface, hosted).sendBytes + 1024 * 1024 + 1;
    const response = await post(new Request(`http://localhost${url}`, { method: "POST", headers: { "content-length": String(bytes) } }));
    expect(response.status, url).toBe(413);
    const body = await response.json() as { message?: string; blocker?: { message?: string } };
    expect(body.message ?? body.blocker?.message, url).toMatch(/MB/);
    // Only a file that becomes a source is sent to the computer's Crossline.
    expect((body.message ?? body.blocker?.message)?.includes("电脑上的 Crossline"), url).toBe(hosted && ["sources", "conversation", "provide"].includes(surface));
  }
  expect(formData).not.toHaveBeenCalled();
  expect(arrayBuffer).not.toHaveBeenCalled();
});

test("on the hosted site a send of 100 MB goes through to the form; a send over it does not", async () => {
  vi.stubEnv("CROSSLINE_PUBLIC_BETA", "1");
  const sized = (bytes: number) => new Request("http://localhost/api/conversation/files", { method: "POST", headers: { "content-length": String(bytes) } });
  expect((await conversationFiles(sized(101 * 1024 * 1024 + 1))).status).toBe(413);
  // Within the total, the body is read (here there is none, so the form is invalid).
  expect((await conversationFiles(sized(100 * 1024 * 1024))).status).toBe(400);
});
