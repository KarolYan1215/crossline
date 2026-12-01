import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CrosslineStore } from "@crossline/db";
import { documentToolsFor, folderToolsFor, globToRegExp, grepPattern } from "./folder-tools";
import { localLookupsFor } from "./local-lookups";
import { addFolder, configureFolderReading, syncFolder } from "./source-folders";

let store: CrosslineStore;
let workspaceId: string;
let root: string;
const deps = () => ({ dataDir: path.join(root, "data"), home: path.join(root, "home"),
  readText: async (bytes: Uint8Array) => ({ status: "done" as const, text: Buffer.from(bytes).toString("utf8") }) });
const put = (relative: string, content: string, at?: Date) => {
  const full = path.join(root, "thesis", relative);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
  if (at) utimesSync(full, at, at);
  return full;
};
const unlimited = (text: string) => text;

beforeEach(async () => {
  store = new CrosslineStore(":memory:");
  workspaceId = store.createPrincipalWithWorkspace("user-1", "个人 workspace").workspace.id;
  root = mkdtempSync(path.join(tmpdir(), "crossline-folder-tools-"));
  put("chapters/intro.md", "# Introduction\nSpiking networks on memristor crossbars.\nSecond paragraph.", new Date(Date.UTC(2026, 0, 2)));
  put("chapters/method.md", "Method\nWe train with surrogate gradients.\nMemristor drift is modelled.", new Date(Date.UTC(2026, 0, 3)));
  put("notes.txt", "todo: email advisor", new Date(Date.UTC(2026, 0, 1)));
  put(".env", "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwx");
  put("pdk/tech-notes.md", "foundry memristor parameters");
  put("drafts/old.md", "memristor draft", new Date(Date.UTC(2025, 0, 1)));
  configureFolderReading({ deps: deps(), allowed: (ws) => ws === workspaceId });
});
afterEach(() => { configureFolderReading(undefined); store.close(); rmSync(root, { recursive: true, force: true }); });

const authorize = async (rules?: { exclude?: string[] }) => {
  const added = await addFolder(store, workspaceId, path.join(root, "thesis"), deps(), rules);
  if (added.state !== "added") throw new Error("not added");
  await syncFolder(store, workspaceId, added.folder, deps());
  return added.folder;
};

describe("globs and patterns", () => {
  it("matches like a coding agent's glob", () => {
    expect(globToRegExp("*.md").test("chapters/intro.md")).toBe(true);
    expect(globToRegExp("chapters/*.md").test("chapters/intro.md")).toBe(true);
    expect(globToRegExp("chapters/*.md").test("chapters/sub/intro.md")).toBe(false);
    expect(globToRegExp("**/*.{md,txt}").test("notes.txt")).toBe(true);
    expect(globToRegExp("*intro*").test("chapters/Intro.md")).toBe(true);
    expect(globToRegExp("a.b").test("aXb")).toBe(false);
  });

  it("refuses an invalid, empty or runaway regular expression", () => {
    expect(grepPattern("(a+)+$", true)).toMatch(/nested/);
    expect(grepPattern("([a-z]*)*", true)).toMatch(/nested/);
    expect(grepPattern("[", true)).toMatch(/invalid/);
    expect(grepPattern(" ", true)).toMatch(/empty/);
    expect(grepPattern("x".repeat(201), true)).toMatch(/longer/);
    expect(grepPattern("memristor\\s+\\w+", true)).toBeInstanceOf(RegExp);
  });
});

describe("glob_my_files / grep_my_files / read_my_folder_file (2026-12-01)", () => {
  it("lists indexed files newest first, never a credential or a 仅本地 file", async () => {
    const folder = await authorize();
    const tools = folderToolsFor(store, workspaceId, unlimited)!;
    const listed = await tools.call("glob_my_files", { pattern: "**/*" });
    const paths = listed.split("\n").map((line) => line.split(" · ")[0]);
    expect(paths.slice(0, 3)).toEqual([`${folder.id}:chapters/method.md`, `${folder.id}:chapters/intro.md`, `${folder.id}:notes.txt`]);
    expect(listed).not.toContain(".env");
    expect(listed).not.toContain("pdk");
    expect(await tools.call("glob_my_files", { pattern: "*.pdf" })).toContain("没有匹配");
  });

  it("greps every line with path:line, refuses a bad pattern, and never searches a 仅本地 file", async () => {
    const folder = await authorize();
    const tools = folderToolsFor(store, workspaceId, unlimited)!;
    const found = await tools.call("grep_my_files", { pattern: "memristor" });
    expect(found).toContain(`${folder.id}:chapters/intro.md:2: Spiking networks on memristor crossbars.`);
    expect(found).toContain(`${folder.id}:chapters/method.md:3: Memristor drift is modelled.`);
    expect(found).not.toContain("foundry");
    expect(await tools.call("grep_my_files", { pattern: "memristor", ignore_case: false, glob: "chapters/*" })).not.toContain("method.md");
    expect(await tools.call("grep_my_files", { pattern: "(a+)+" })).toContain("搜索没有运行");
  });

  it("reads by lines, by its printed path or an absolute path inside the folder", async () => {
    const folder = await authorize();
    const tools = folderToolsFor(store, workspaceId, unlimited)!;
    const read = await tools.call("read_my_folder_file", { path: `${folder.id}:chapters/intro.md`, offset: 2, limit: 1 });
    expect(read).toContain("2\tSpiking networks on memristor crossbars.");
    expect(read).not.toContain("Introduction");
    expect(read).toContain("offset=3");
    expect(await tools.call("read_my_folder_file", { path: path.join(root, "thesis", "chapters", "method.md") })).toContain("2\tWe train with surrogate gradients.");
    // Written after the last pass: read in on the spot, with the pass's checks.
    put("chapters/late.md", "late addition");
    expect(await tools.call("read_my_folder_file", { path: `${folder.id}:chapters/late.md` })).toContain("1\tlate addition");
  });

  it("refuses anything outside the authorized folders, credentials, 仅本地 and excluded paths", async () => {
    const folder = await authorize({ exclude: ["drafts"] });
    writeFileSync(path.join(root, "outside.md"), "outside");
    const tools = folderToolsFor(store, workspaceId, unlimited)!;
    for (const refused of [`${folder.id}:../outside.md`, path.join(root, "outside.md"), "C:\\Windows\\win.ini", "nope:notes.txt", "notes.txt"]) {
      expect(await tools.call("read_my_folder_file", { path: refused })).toContain("不在授权的文件夹里");
    }
    expect(await tools.call("read_my_folder_file", { path: `${folder.id}:.env` })).toContain("密钥");
    expect(await tools.call("read_my_folder_file", { path: `${folder.id}:pdk/tech-notes.md` })).toContain("仅本地");
    expect(await tools.call("read_my_folder_file", { path: `${folder.id}:drafts/old.md` })).toContain("排除");
    expect(await tools.call("grep_my_files", { pattern: "draft" })).not.toContain("drafts/old.md");
  });

  it("is offered only on the person's own computer, beside search_my_files and under its budget", async () => {
    await authorize();
    const names = localLookupsFor(store, workspaceId)!.specs.map((spec) => spec.name);
    expect(names).toEqual(expect.arrayContaining(["glob_my_files", "grep_my_files", "read_my_folder_file", "search_my_files"]));
    configureFolderReading({ deps: deps(), allowed: () => false });
    expect(folderToolsFor(store, workspaceId, unlimited)).toBeUndefined();
    // Off that computer (hosted) the same names work over the documents the ledger holds, never over a disk.
    expect(localLookupsFor(store, workspaceId)!.specs.find((spec) => spec.name === "grep_my_files")?.description).toContain("src-<n>");
    // The budget is shared: past it, the folder tools answer with the limit too.
    configureFolderReading({ deps: deps(), allowed: () => true });
    let spent = 0;
    const tools = folderToolsFor(store, workspaceId, (text) => (spent += text.length) > 10 ? "LIMIT" : text)!;
    await tools.call("glob_my_files", { pattern: "**/*" });
    expect(await tools.call("grep_my_files", { pattern: "memristor" })).toBe("LIMIT");
  });
});

describe("documentToolsFor (hosted: no folders on this computer)", () => {
  it("globs, greps and reads the documents the ledger holds, by src-<n>/<file>", async () => {
    const save = (fileName: string, text: string, createdAt: string) => store.saveSourceDocument({ id: `doc-${fileName}`, ownerId: "user-1", workspaceId, kind: "text",
      fileName, mediaType: "text/plain", sha256: fileName.padEnd(64, "0"), uri: `file:///${fileName}`, extractedText: text, extractionStatus: "done", createdAt });
    save("paper.md", "Title\nMemristor crossbar results\nEnd", "2026-01-02T00:00:00.000Z");
    save("plan.txt", "week plan\nemail advisor", "2026-01-03T00:00:00.000Z");
    const tools = documentToolsFor(store, workspaceId, unlimited)!;
    const listed = String(await tools.call("glob_my_files", { pattern: "*.md" }));
    expect(listed).toMatch(/^src-[^/]+\/paper\.md · 2026-01-02$/);
    const found = String(await tools.call("grep_my_files", { pattern: "memristor" }));
    expect(found).toMatch(/paper\.md:2: Memristor crossbar results/);
    const path = listed.split(" · ")[0]!;
    expect(String(await tools.call("read_my_folder_file", { path, offset: 2, limit: 1 }))).toContain("2\tMemristor crossbar results");
    expect(String(await tools.call("read_my_folder_file", { path: "src-999/none.md" }))).toContain("没有");
  });
});
