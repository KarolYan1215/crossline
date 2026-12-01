import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { DEVICE_LIMITS, SLEEP_TRACKING_CONSENT, SOURCE_FOLDERS_SETTING, sourceFolderIndexSetting } from "@crossline/core";
import { createMemorySecretStore } from "@crossline/connectors";
import { CrosslineStore } from "@crossline/db";
import { ACTIVITY_DETAIL_CONSENT, LOCAL_ACTIVITY_CONSENT } from "../activity-recorder";
import { createDeviceLinkService, DEVICE_SECRET_NAME, DEVICE_SECRET_SLOT, linkFile, nodeEnabled, readDeviceLink, standardDeviceService } from "./link";
import { backupBeforeLink } from "./mirror";
import { DEVICE_PASSES, MODEL_PASSES, PRIMARY_ONLY_PASSES, passesFor, workerMode } from "./mode";
import { activityItem, appToken, buildActivityPayload, readDeviceState, recordingItems, reviveDocuments, sourceItems, tooLargeForSite } from "./payloads";

let dir: string;
let store: CrosslineStore;
let ws: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "crossline-device-"));
  store = new CrosslineStore(":memory:");
  ws = store.createPrincipalWithWorkspace("local-owner-principal", "个人").workspace.id;
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

test("a linked computer runs only the passes that read this machine — none of the model passes, none that act on the plan", () => {
  expect(workerMode(undefined)).toBe("full");
  expect(workerMode({ url: "https://app.crossline.lol" })).toBe("device");
  const device = passesFor("device");
  expect(device).toEqual(DEVICE_PASSES);
  for (const pass of [...MODEL_PASSES, ...PRIMARY_ONLY_PASSES]) expect(device).not.toContain(pass);
  expect(passesFor("full")).toEqual(expect.arrayContaining([...MODEL_PASSES, ...PRIMARY_ONLY_PASSES]));
});

test("the device worker's code imports no model runner, no Codex runtime and nothing that plans: it cannot spend the quota", () => {
  const here = import.meta.dirname;
  // Modules of the full worker that start Codex, run a Skill or change the plan. A device file importing one is a new path to the quota.
  const forbidden = /from "(?:\.\.\/)?(?:\.\/)?(?:analysis|goal-backplanner|step-planner|manualbook|milestone-[a-z-]+|onboarding-[a-z-]+|agent-(?:task|service|dispatch|tools)|automations|mailbox|graph-sync|calendar-[a-z-]+|concierge|diligence|flywheel|nightly|portrait-[a-z-]+|recording-digest|folder-classifier|sponsor|model-[a-z-]+|notify|dedupe|date-advance|return-tidy|work-split-repair|skill-library|public-skills|workflow-smith|insight-compiler)"|@crossline\/codex"(?!\/capability)/;
  expect(forbidden.test('import { createStepPlanner } from "../step-planner";')).toBe(true);
  expect(forbidden.test('import { startCodexSupervisor } from "@crossline/codex";')).toBe(true);
  expect(forbidden.test('import { agentHistoryPass } from "../agent-history";')).toBe(false);
  for (const file of readdirSync(here).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))) {
    const source = readFileSync(path.join(here, file), "utf8");
    const imports = source.split("\n").filter((line) => /^import /.test(line));
    // The server shares the supervisor's folder routes (pure HTTP helpers), and nothing else of that package. The Outlook read takes
    // the stored calendar choice and whose the sign-in is from `calendar-sources` (ledger reads), and nothing that syncs or plans.
    const offending = imports.filter((line) => forbidden.test(line) && !/handleSourceFolderRequest, readJsonBody, sendJson/.test(line)
      && line !== 'import { mayUseGraphLogin, readSelection, sourceKey } from "../calendar-sources";');
    expect(offending, file).toEqual([]);
    expect(source, file).not.toMatch(/startCodexSupervisor|runCodexSkill|startCodexAppServer|createModelProviderService/);
  }
});

test("the compute node is the one way a device runs Codex: only the raw app-server, only on the person's switch, and only for the site's requests", () => {
  const agent = readFileSync(path.join(import.meta.dirname, "..", "node", "agent.ts"), "utf8");
  const codexImports = (file: string) => file.split("\n").filter((line) => /^import /.test(line) && line.includes("@crossline/codex"));
  // The relay itself imports nothing of the Codex package (the standalone node bundles it alone); the device hands it the raw app-server.
  expect(codexImports(agent)).toEqual([]);
  expect(codexImports(readFileSync(path.join(import.meta.dirname, "..", "node", "local-runtime.ts"), "utf8")))
    .toEqual(['import { spawnAppServerLines } from "@crossline/codex";']);
  // It answers and relays; it never starts a thread or a turn of its own.
  expect(agent).not.toMatch(/runCodexSkill|startCodexSupervisor|startCodexAppServer|method: "(?:thread|turn)\/start"/);
  // The sign-in the local `/login` asks for (codex-account.ts) reads, starts and ends a login; it never runs a thread either.
  expect(readFileSync(path.join(import.meta.dirname, "codex-account.ts"), "utf8")).not.toMatch(/"(?:thread|turn)\/start"|runCodexSkill/);
  // The device worker starts it only when the switch file says so.
  expect(readFileSync(path.join(import.meta.dirname, "worker.ts"), "utf8")).toMatch(/nodeEnabled\(dataDir\) && link\.token/);
});

test("a standard-mode worker serves only the link, only off the hosted beta and only to the machine owner", async () => {
  const handled: string[] = [];
  const handle = async (method: string, pathname: string, workspaceId: string) => { handled.push(`${method} ${pathname} ${workspaceId}`); return { status: 200, body: {} }; };
  // The hosted server is never a device: no account there may relink it or write its one node.json.
  expect(standardDeviceService(handle, { hostedBeta: true, machineOwner: () => true })).toEqual([]);
  const [service] = standardDeviceService(handle, { hostedBeta: false, machineOwner: (workspaceId) => workspaceId === "owner" });
  expect(service!.prefix).toBe("/v1/device");
  expect(await service!.handle("POST", "/v1/device/link", "guest", { url: "https://evil.example", token: "t".repeat(32) })).toBeUndefined();
  // A standard worker is not linked, so it has no compute node switch to set.
  expect(await service!.handle("POST", "/v1/device/node", "owner", { enabled: true })).toBeUndefined();
  expect(await service!.handle("GET", "/v1/device/link", "owner", undefined)).toMatchObject({ status: 200 });
  expect(handled).toEqual(["GET /v1/device/link owner"]);
});

test("the node switch is kept beside the link, needs a link first, restarts the worker when it changes, and goes with the link", async () => {
  const secrets = createMemorySecretStore();
  let restarts = 0;
  const service = createDeviceLinkService({ dataDir: dir, secrets, onChanged: () => { restarts += 1; }, nodeStatus: () => ({ state: "ready" }),
    fetch: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch });
  expect(await service.handle("POST", "/v1/device/node", ws, { enabled: true })).toMatchObject({ status: 400, body: { code: "DEVICE_NOT_LINKED" } });
  await service.handle("POST", "/v1/device/link", ws, { url: "https://app.crossline.lol", token: "t".repeat(32), confirm: true });
  restarts = 0;
  expect(await service.handle("POST", "/v1/device/node", ws, { enabled: true })).toMatchObject({ status: 200, body: { enabled: true } });
  expect(nodeEnabled(dir)).toBe(true);
  expect(restarts).toBe(1);
  // Saying the same again changes nothing and restarts nothing.
  await service.handle("POST", "/v1/device/node", ws, { enabled: true });
  expect(restarts).toBe(1);
  expect((await service.handle("GET", "/v1/device/link", ws, undefined))!.body).toMatchObject({ node: { enabled: true, status: { state: "ready" } } });
  // An API key for this computer's Codex goes to the sign-in and is not echoed back.
  const key = `sk-${"b".repeat(40)}`;
  const withLogin = createDeviceLinkService({ dataDir: dir, secrets, onChanged: () => {}, nodeLogin: async () => ({ ok: true, account: { type: "apiKey" } }) });
  const signed = await withLogin.handle("POST", "/v1/device/node", ws, { apiKey: key });
  expect(signed).toMatchObject({ status: 200, body: { ok: true, account: { type: "apiKey" } } });
  expect(JSON.stringify(signed)).not.toContain(key);
  await service.handle("DELETE", "/v1/device/link", ws, undefined);
  expect(nodeEnabled(dir)).toBe(false);
});

test("the activity snapshot carries no app name, only a salted token, and titles only masked; nothing changes, nothing is queued", () => {
  store.setSetting(ws, LOCAL_ACTIVITY_CONSENT, "granted");
  store.setSetting(ws, ACTIVITY_DETAIL_CONSENT, "granted");
  store.setSetting(ws, SLEEP_TRACKING_CONSENT, "granted");
  store.setSetting(ws, SOURCE_FOLDERS_SETTING, JSON.stringify([{ id: "f1", path: "D:\\research\\tapeout-data", label: "tapeout-data", addedAt: "", lines: [], linesBy: "", localOnly: true }]));
  const at = new Date();
  at.setUTCMinutes(0, 0, 0);
  const minute = (n: number) => new Date(at.getTime() + n * 60_000).toISOString();
  store.recordActivityReading({ workspaceId: ws, at: minute(0), intervalSeconds: 60, app: "WINWORD.EXE", title: "Cover letter.docx - Word", category: "writing", idle: false });
  store.recordActivityReading({ workspaceId: ws, at: minute(5), intervalSeconds: 60, app: "Code.exe", title: "tapeout-data - Visual Studio Code", category: "coding", idle: false });
  store.recordActivityReading({ workspaceId: ws, at: minute(10), intervalSeconds: 60, app: "virtuoso", title: "gf180mcu PDK cells.lib", category: "coding", idle: false });
  const state = readDeviceState(dir);
  const payload = buildActivityPayload(store, ws, state);
  const text = JSON.stringify(payload);
  expect(text).not.toContain("WINWORD");
  expect(text).not.toMatch(/tapeout|gf180|cells\.lib/);
  expect(payload.segments.map((segment) => segment.title)).toEqual(["Cover letter.docx - Word", "[仅本地]", "[仅本地]"]);
  expect(payload.segments[0]).toMatchObject({ category: "writing", app: appToken(state.salt, "WINWORD.EXE") });
  expect(payload.segments[0]!.app).toMatch(/^[a-f0-9]{8}$/);
  // Without the detail consent, no segment and no title leaves.
  store.setSetting(ws, ACTIVITY_DETAIL_CONSENT, "denied");
  expect(buildActivityPayload(store, ws, readDeviceState(dir)).segments).toEqual([]);
  store.setSetting(ws, ACTIVITY_DETAIL_CONSENT, "granted");
  expect(payload.consents).toMatchObject({ activity: true, detail: true, sleep: true, rhythm: false });
  // The first send carries the last weeks; the next the last two days; after that, the same snapshot is not queued again.
  expect(activityItem(store, ws, state)).toMatchObject({ route: "/api/device/activity", supersedes: "activity" });
  activityItem(store, ws, state);
  expect(activityItem(store, ws, state)).toBeUndefined();
});

test("folder files are queued once each by sha256, transcripts go as recordings, and a dropped file is queued for removal", () => {
  store.setSetting(ws, SOURCE_FOLDERS_SETTING, JSON.stringify([{ id: "f1", path: "C:\\Users\\karol\\Downloads", label: "Downloads", addedAt: "", lines: ["research"], linesBy: "person", files: 2 }]));
  const owner = store.getWorkspaceOwnerId(ws)!;
  const doc = (id: string, sha: string, fileName: string, text: string) => store.saveSourceDocument({ id, ownerId: owner, workspaceId: ws, kind: "text", fileName,
    mediaType: "text/plain", sha256: sha, uri: "file:///x", extractedText: text, extractionStatus: "done", createdAt: "2026-10-21T00:00:00.000Z" });
  doc("d1", "a".repeat(64), "Downloads/syllabus.txt", "ECE 555");
  doc("d2", "b".repeat(64), "Downloads/录音.m4a 转写.txt", "[00:01] 明天交报告");
  store.setSetting(ws, sourceFolderIndexSetting("f1"), JSON.stringify({ "syllabus.txt": { size: 1, mtimeMs: 1, documentId: "d1", created: true },
    "录音.m4a": { size: 1, mtimeMs: 1, documentId: "d2", audio: "done" } }));
  store.appendEvent({ ownerId: owner, workspaceId: ws, idempotencyKey: `t:${"c".repeat(64)}`, type: "recording.changed", entityId: "c".repeat(64),
    payload: { fileName: "录音.m4a", seconds: 60, speechSeconds: 30, workMs: 1, wallMs: 1, documentId: "d2", folderId: "f1", change: "transcribed" } });

  const state = readDeviceState(dir);
  const first = sourceItems(store, ws, state);
  expect(first.map((item) => item.id.split(":")[0])).toEqual(["folders", "sources"]);
  const documents = (first[1]!.body as { documents: Array<{ sha256: string }> }).documents;
  expect(documents.map((item) => item.sha256)).toEqual(["a".repeat(64)]);
  expect(JSON.stringify(first[0]!.body)).not.toContain("karol");
  expect(sourceItems(store, ws, state)).toEqual([]);
  const recordings = recordingItems(store, ws, state);
  expect(recordings).toHaveLength(1);
  expect((recordings[0]!.body as { transcripts: Array<{ text: string; label: string }> }).transcripts[0]).toMatchObject({ text: "[00:01] 明天交报告", label: "Downloads" });
  expect(recordingItems(store, ws, state)).toEqual([]);

  store.deleteSourceDocument(ws, "d1");
  store.setSetting(ws, sourceFolderIndexSetting("f1"), JSON.stringify({ "录音.m4a": { size: 1, mtimeMs: 1, documentId: "d2", audio: "done" } }));
  expect(sourceItems(store, ws, state).map((item) => item.body)).toEqual([{ remove: ["a".repeat(64)] }]);
});

test("folder batches are counted in bytes, so Chinese files fit the site's limit; a batch refused for size is sent again", () => {
  store.setSetting(ws, SOURCE_FOLDERS_SETTING, JSON.stringify([{ id: "f1", path: "C:/notes", label: "notes", addedAt: "" }]));
  const owner = store.getWorkspaceOwnerId(ws)!;
  const index: Record<string, unknown> = {};
  // Three files of 1.2M Chinese characters: 3.6 MB each, under the old 3M-character batch twice over and over 8 MB together.
  for (const n of [1, 2, 3]) {
    store.saveSourceDocument({ id: `d${n}`, ownerId: owner, workspaceId: ws, kind: "text", fileName: `notes/${n}.txt`, mediaType: "text/plain", sha256: String(n).repeat(64),
      uri: "file:///x", extractedText: "讲".repeat(1_200_000), extractionStatus: "done", createdAt: "2026-11-01T00:00:00.000Z" });
    index[`${n}.txt`] = { size: 1, mtimeMs: 1, documentId: `d${n}`, created: true };
  }
  store.setSetting(ws, sourceFolderIndexSetting("f1"), JSON.stringify(index));
  const state = readDeviceState(dir);
  const batches = sourceItems(store, ws, state).filter((item) => item.id.startsWith("sources:"));
  expect(batches.length).toBeGreaterThan(1);
  for (const batch of batches) expect(Buffer.byteLength(JSON.stringify(batch.body))).toBeLessThanOrEqual(DEVICE_LIMITS.bodyBytes);
  expect(batches.some(tooLargeForSite)).toBe(false);

  // A batch made before (all three at once) went to dead/ with 413: its documents are unmarked and queued again.
  const old = { route: "/api/device/sources", body: { documents: [1, 2, 3].map((n) => ({ sha256: String(n).repeat(64), text: "讲".repeat(1_200_000) })) } };
  expect(tooLargeForSite(old)).toBe(true);
  expect(reviveDocuments(state, [old])).toBe(3);
  expect(sourceItems(store, ws, state).filter((item) => item.id.startsWith("sources:")).length).toBe(batches.length);
});

test("linking checks the token against the site before keeping it, keeps the token only in the secret store, and restarts the worker", async () => {
  const secrets = createMemorySecretStore();
  let restarts = 0;
  const answers = [401, 200];
  const service = createDeviceLinkService({ dataDir: dir, secrets, onChanged: () => { restarts += 1; },
    fetch: (async () => new Response(JSON.stringify({ ok: true, email: "Owner@Example.com" }), { status: answers.shift() ?? 200 })) as typeof fetch });
  const token = "t".repeat(32);
  expect(await service.handle("POST", "/v1/device/link", ws, { url: "http://example.com", token })).toMatchObject({ status: 400, body: { code: "DEVICE_URL_INVALID" } });
  expect(await service.handle("POST", "/v1/device/link", ws, { url: "https://app.crossline.lol", token })).toMatchObject({ status: 400, body: { code: "DEVICE_TOKEN_INVALID" } });
  expect(existsSync(linkFile(dir))).toBe(false);
  // The token's account is this computer's own: linked at once, and the link names it.
  expect(await service.handle("POST", "/v1/device/link", ws, { url: "https://app.crossline.lol/settings?x=1", token, localEmail: "owner@example.com" }))
    .toMatchObject({ status: 200, body: { ok: true, url: "https://app.crossline.lol", email: "owner@example.com" } });
  expect(restarts).toBe(1);
  expect((await service.handle("GET", "/v1/device/link", ws, undefined))!.body).toMatchObject({ linked: true, email: "owner@example.com" });
  expect(readFileSync(linkFile(dir), "utf8")).not.toContain(token);
  expect(await secrets.read(DEVICE_SECRET_SLOT, DEVICE_SECRET_NAME)).toBe(token);
  expect(await readDeviceLink(dir, secrets)).toMatchObject({ url: "https://app.crossline.lol", token });
  expect(await service.handle("DELETE", "/v1/device/link", ws, undefined)).toMatchObject({ status: 200, body: { linked: false } });
  expect(await readDeviceLink(dir, secrets)).toBeUndefined();
  expect(restarts).toBe(2);
});

test("a token of another account links only on the person's confirmation, after this computer's ledger was copied", async () => {
  const secrets = createMemorySecretStore();
  let restarts = 0;
  let siteSays: Record<string, unknown> = { ok: true, email: "other@example.com" };
  const ledger = path.join(dir, "crossline.db");
  const local = new CrosslineStore(ledger);
  const backups: string[] = [];
  const service = createDeviceLinkService({ dataDir: dir, secrets, onChanged: () => { restarts += 1; },
    fetch: (async () => Response.json(siteSays)) as unknown as typeof fetch,
    backup: { folder: dir, run: async () => { const file = await backupBeforeLink(local, ledger, new Date("2026-11-29T08:00:00.000Z")); backups.push(file); return file; } } });
  const token = "t".repeat(32);
  try {
    // Another account than this computer's: refused (with both names and where the copy goes), nothing kept, nothing copied.
    const asked = await service.handle("POST", "/v1/device/link", ws, { url: "https://app.crossline.lol", token, localEmail: "me@example.com" });
    expect(asked).toMatchObject({ status: 200, body: { ok: false, code: "DEVICE_LINK_OTHER_ACCOUNT", email: "other@example.com", localEmail: "me@example.com", backupFolder: dir } });
    expect((asked!.body as { message: string }).message).toContain("other@example.com");
    expect(existsSync(linkFile(dir))).toBe(false);
    expect(backups).toEqual([]);
    expect(restarts).toBe(0);
    // A site that does not name the account, or a computer without an account of its own, asks the same.
    siteSays = { ok: true };
    expect(await service.handle("POST", "/v1/device/link", ws, { url: "https://app.crossline.lol", token, localEmail: "me@example.com" })).toMatchObject({ body: { code: "DEVICE_LINK_OTHER_ACCOUNT", email: null } });
    siteSays = { ok: true, email: "other@example.com" };
    expect(await service.handle("POST", "/v1/device/link", ws, { url: "https://app.crossline.lol", token })).toMatchObject({ body: { code: "DEVICE_LINK_OTHER_ACCOUNT", localEmail: null } });
    // Confirmed: the copy is made first, its path answered, then the link kept and the worker restarted.
    const linked = await service.handle("POST", "/v1/device/link", ws, { url: "https://app.crossline.lol", token, localEmail: "me@example.com", confirm: true });
    expect(backups).toEqual([`${ledger}.link-2026-11-29T08-00-00-000Z.bak`]);
    expect(existsSync(backups[0]!)).toBe(true);
    expect(linked).toMatchObject({ status: 200, body: { ok: true, email: "other@example.com", backup: backups[0] } });
    expect(restarts).toBe(1);
  } finally { local.close(); }
});

test("a link to another account is not made when the copy of this ledger fails", async () => {
  const secrets = createMemorySecretStore();
  const service = createDeviceLinkService({ dataDir: dir, secrets, onChanged: () => {},
    fetch: (async () => Response.json({ ok: true, email: "other@example.com" })) as unknown as typeof fetch,
    backup: { folder: dir, run: async () => { throw new Error("disk full"); } } });
  expect(await service.handle("POST", "/v1/device/link", ws, { url: "https://app.crossline.lol", token: "t".repeat(32), localEmail: "me@example.com", confirm: true }))
    .toMatchObject({ body: { ok: false, code: "DEVICE_LINK_BACKUP_FAILED" } });
  expect(existsSync(linkFile(dir))).toBe(false);
});

test("a link made before the site named its account learns the account on the next look, without touching the token", async () => {
  const secrets = createMemorySecretStore();
  const token = "t".repeat(32);
  await secrets.write(DEVICE_SECRET_SLOT, DEVICE_SECRET_NAME, token);
  mkdirSync(path.dirname(linkFile(dir)), { recursive: true });
  writeFileSync(linkFile(dir), JSON.stringify({ url: "https://app.crossline.lol", label: "PC", linkedAt: "2026-11-29T08:38:57.546Z" }));
  const asked: string[] = [];
  const service = createDeviceLinkService({ dataDir: dir, secrets, onChanged: () => undefined,
    fetch: (async (url: URL, init?: RequestInit) => { asked.push(`${String(url)} ${new Headers(init?.headers).get("authorization")}`);
      return new Response(JSON.stringify({ ok: true, email: "Owner@Example.com" }), { status: 200 }); }) as unknown as typeof fetch });
  expect((await service.handle("GET", "/v1/device/link", ws, undefined))!.body).toMatchObject({ linked: true, email: "owner@example.com" });
  expect(asked).toEqual([`https://app.crossline.lol/api/device/hello Bearer ${token}`]);
  expect(JSON.parse(readFileSync(linkFile(dir), "utf8"))).toEqual({ url: "https://app.crossline.lol", label: "PC", linkedAt: "2026-11-29T08:38:57.546Z", email: "owner@example.com" });
  // Known now: no second question.
  await service.handle("GET", "/v1/device/link", ws, undefined);
  expect(asked.length).toBe(1);
});
