import path from "node:path";
import { SOURCE_FOLDERS_SETTING, readSourceFolders, type SourceFolder } from "@crossline/core";
import type { SkillTools } from "@crossline/codex";
import type { CrosslineStore } from "@crossline/db";
import { localeOf } from "./locale";
import { cleanRelative, folderReaderFor, inside, leftOutOf, localOnlyFile, maskedDocument, pdkTermsOf, personNames, readFolderFile, readIndex } from "./source-folders";

/**
 * The person's authorized folders as a coding agent sees a repository (the owner's decision of 2026-12-01): `glob_my_files` lists paths by
 * pattern, newest first; `grep_my_files` searches every line of what the folders hold — the raw text of text files and the extracted text
 * of PDFs, Word files and slides — and answers path:line with the line; `read_my_folder_file` reads one file by lines. All three work on
 * the pre-built index (source-folders.ts reads every file of an authorized folder in ahead of time), so they answer at once and never
 * walk the disk for a search. The same rules as the walk hold: only authorized folders, nothing outside them (no `..`, links or
 * junctions), no credential, no private paper, nothing excluded, and a 「仅本地」 folder or file is neither listed nor read.
 *
 * Offered only where `folderReaderFor` says the workspace's folders are on this computer (the machine owner's own, never the hosted
 * server, which has no folders to read).
 */
export const FOLDER_TOOL_NAMES = ["glob_my_files", "grep_my_files", "read_my_folder_file"] as const;

const GLOB_LIMIT = 100;
const GREP_LIMIT = 60;
const GREP_PER_FILE = 6;
const GREP_MS = 3_000;
const LINE_CHARS = 300;
const READ_LINES = 200;
const READ_MAX_LINES = 1_000;

/** A glob over `/`-paths: `**` any depth, `*` and `?` within a segment, `{a,b}` alternatives; a pattern with no `/` matches at any depth. */
export function globToRegExp(pattern: string): RegExp {
  const clean = pattern.replace(/\\/g, "/").replace(/^\.\/+/, "").trim();
  const whole = clean.includes("/") ? clean : `**/${clean}`;
  let out = "";
  for (let index = 0; index < whole.length; index += 1) {
    const char = whole[index]!;
    if (char === "*" && whole[index + 1] === "*") {
      index += 1;
      if (whole[index + 1] === "/") { index += 1; out += "(?:.*/)?"; } else out += ".*";
    } else if (char === "*") out += "[^/]*";
    else if (char === "?") out += "[^/]";
    else if (char === "{") out += "(?:";
    else if (char === "}") out += ")";
    else if (char === ",") out += "|";
    else out += char.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, "i");
}

/**
 * A regular expression the model gave, refused when it could run away: too long, invalid, or a quantified group that itself repeats
 * (`(a+)+`), the shape behind catastrophic backtracking. Lines are also cut before matching, so no single test is long.
 */
export function grepPattern(raw: string, ignoreCase: boolean): RegExp | string {
  const pattern = raw.slice(0, 201);
  if (!pattern.trim()) return "pattern is empty";
  if (pattern.length > 200) return "pattern is longer than 200 characters";
  if (/\([^)]*[+*}][^)]*\)\s*[+*{]/.test(pattern)) return "nested repetition like (a+)+ is not allowed; simplify the pattern";
  try { return new RegExp(pattern, ignoreCase ? "i" : ""); } catch (error) { return `invalid regular expression: ${error instanceof Error ? error.message : String(error)}`; }
}

type Indexed = { folder: SourceFolder; relative: string; size: number; mtimeMs: number; documentId: string };

/** Every indexed file the tools may show: read in, not masked, not private, not refused by the walk's rules as they stand now. */
function indexedFiles(store: CrosslineStore, workspaceId: string, folderId?: string): Indexed[] {
  const locale = localeOf(store, workspaceId);
  const terms = pdkTermsOf(store, workspaceId);
  const masked = new Set(store.listSourceDocuments(workspaceId).filter((doc) => maskedDocument(doc.fileName)).map((doc) => doc.id));
  const files: Indexed[] = [];
  for (const folder of readSourceFolders(store.getSetting(workspaceId, SOURCE_FOLDERS_SETTING))) {
    if ((folderId && folder.id !== folderId) || folder.localOnly) continue;
    const names = personNames(store, workspaceId, folder.names);
    for (const [key, entry] of Object.entries(readIndex(store, workspaceId, folder.id))) {
      const relative = key.replace(/\\/g, "/");
      if (!entry.documentId || masked.has(entry.documentId) || entry.audio || localOnlyFile(folder, relative, terms) || leftOutOf(folder, relative, names, locale, terms)) continue;
      files.push({ folder, relative, size: entry.size, mtimeMs: entry.mtimeMs, documentId: entry.documentId });
    }
  }
  return files;
}

const cut = (line: string) => line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS)}…` : line;
const shownPath = (file: { folder: SourceFolder; relative: string }) => `${file.folder.id}:${file.relative}`;

/** `<folderId>:<relative>` as the tools print it, or an absolute path inside an authorized folder; undefined when it is neither. */
function resolvePath(folders: SourceFolder[], raw: string): { folder: SourceFolder; relative: string } | undefined {
  const text = raw.trim();
  const named = /^([A-Za-z0-9_-]{1,40}):(?![\\/])(.+)$/.exec(text);
  if (named) {
    const folder = folders.find((item) => item.id === named[1]);
    const relative = folder ? cleanRelative(named[2]!) : undefined;
    return folder && relative ? { folder, relative } : undefined;
  }
  if (!path.win32.isAbsolute(text) && !path.posix.isAbsolute(text)) return undefined;
  for (const folder of folders) {
    const within = path.relative(folder.path, text);
    if (!within || within.startsWith("..") || path.isAbsolute(within)) continue;
    const relative = cleanRelative(within);
    if (relative) return { folder, relative };
  }
  return undefined;
}

/** The three tools for one run; `spend` is the run's shared reading budget (local-lookups.ts). */
export function folderToolsFor(store: CrosslineStore, workspaceId: string, spend: (text: string) => string, clock: () => number = Date.now): SkillTools | undefined {
  const deps = folderReaderFor(workspaceId);
  const folders = () => readSourceFolders(store.getSetting(workspaceId, SOURCE_FOLDERS_SETTING));
  if (!deps || !folders().length) return undefined;
  const documentText = (id: string) => store.listSourceDocuments(workspaceId).find((doc) => doc.id === id)?.extractedText ?? "";
  return {
    specs: [
      { name: "glob_my_files", description: "List files in the folders the person authorized on this computer by a glob pattern (`**/*.pdf`, `thesis/**/*.{md,docx}`, `*report*`), "
        + "newest first, up to 100. Answers `<folderId>:<path> · KB · date`; pass a path as is to read_my_folder_file. Optional `folder` limits it to one folder id.",
        inputSchema: { type: "object", additionalProperties: false, required: ["pattern"], properties: {
          pattern: { type: "string", minLength: 1, maxLength: 200 }, folder: { type: "string", maxLength: 40 } } } },
      { name: "grep_my_files", description: "Search every line of the files in the person's authorized folders with a JavaScript regular expression — text files as they are, "
        + "PDF/Word/slides by their extracted text. Answers `<folderId>:<path>:<line>: <text>`, up to 60 lines (6 per file). Optional `glob` narrows the files, "
        + "`ignore_case` defaults to true.",
        inputSchema: { type: "object", additionalProperties: false, required: ["pattern"], properties: {
          pattern: { type: "string", minLength: 1, maxLength: 200 }, glob: { type: "string", maxLength: 200 }, ignore_case: { type: "boolean" } } } },
      { name: "read_my_folder_file", description: "Read one file of the person's authorized folders by lines (numbered), by `<folderId>:<path>` from glob/grep or an absolute path inside "
        + "an authorized folder. PDF/Word give their extracted text. `offset` is the first line (1-based), `limit` the number of lines (default 200, at most 1000).",
        inputSchema: { type: "object", additionalProperties: false, required: ["path"], properties: {
          path: { type: "string", minLength: 1, maxLength: 600 }, offset: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 1, maximum: READ_MAX_LINES } } } }
    ],
    call: async (name, args) => {
      const input = (args ?? {}) as { pattern?: unknown; folder?: unknown; glob?: unknown; ignore_case?: unknown; path?: unknown; offset?: unknown; limit?: unknown };
      // i18n-ignore-start: answers to the model
      if (name === "glob_my_files") {
        const pattern = String(input.pattern ?? "").slice(0, 200);
        const matcher = globToRegExp(pattern);
        const found = indexedFiles(store, workspaceId, typeof input.folder === "string" && input.folder ? input.folder : undefined)
          .filter((file) => matcher.test(file.relative)).sort((a, b) => b.mtimeMs - a.mtimeMs);
        if (!found.length) return spend(`授权文件夹里没有匹配「${pattern}」的文件。`);
        const lines = found.slice(0, GLOB_LIMIT).map((file) => `${shownPath(file)} · ${Math.max(1, Math.round(file.size / 1024))} KB · ${new Date(file.mtimeMs).toISOString().slice(0, 10)}`);
        return spend(`${lines.join("\n")}${found.length > GLOB_LIMIT ? `\n（共 ${found.length} 个，只列出最新的 ${GLOB_LIMIT} 个；用更具体的模式缩小范围）` : ""}`);
      }
      if (name === "grep_my_files") {
        const regex = grepPattern(String(input.pattern ?? ""), input.ignore_case !== false);
        if (typeof regex === "string") return spend(`搜索没有运行：${regex}。`);
        const narrow = typeof input.glob === "string" && input.glob ? globToRegExp(input.glob) : undefined;
        const files = indexedFiles(store, workspaceId).filter((file) => !narrow || narrow.test(file.relative)).sort((a, b) => b.mtimeMs - a.mtimeMs);
        const until = clock() + GREP_MS;
        const hits: string[] = [];
        let searched = 0, stopped = false;
        for (const file of files) {
          if (hits.length >= GREP_LIMIT || clock() > until) { stopped = true; break; }
          searched += 1;
          let inFile = 0;
          const lines = documentText(file.documentId).split(/\r?\n/);
          for (let index = 0; index < lines.length && inFile < GREP_PER_FILE && hits.length < GREP_LIMIT; index += 1) {
            const line = lines[index]!.slice(0, 2_000);
            if (!regex.test(line)) continue;
            hits.push(`${shownPath(file)}:${index + 1}: ${cut(line.trim())}`);
            inFile += 1;
          }
        }
        if (!hits.length) return spend(`在 ${searched} 个文件里没有找到匹配 /${regex.source}/ 的行。${stopped ? "（时间到了，还有文件没搜。）" : ""}`);
        return spend(`${hits.join("\n")}${stopped ? `\n（只搜了最新的 ${searched}/${files.length} 个文件；用 glob 缩小范围）` : ""}`);
      }
      if (name === "read_my_folder_file") {
        const raw = String(input.path ?? "");
        const target = resolvePath(folders(), raw);
        if (!target) return spend(`「${raw.slice(0, 200)}」不在授权的文件夹里；用 glob_my_files 给出的路径。`);
        const { folder, relative } = target;
        const locale = localeOf(store, workspaceId);
        const terms = pdkTermsOf(store, workspaceId);
        const refused = leftOutOf(folder, relative, personNames(store, workspaceId, folder.names), locale, terms);
        if (refused) return spend(refused);
        if (!(await inside(folder, relative))) return spend("只能读授权文件夹以内的文件。");
        const known = Object.entries(readIndex(store, workspaceId, folder.id)).find(([key]) => key.replace(/\\/g, "/") === relative)?.[1];
        let text: string;
        if (known?.documentId && !known.sensitive) text = documentText(known.documentId);
        else {
          // Not in the index yet (written moments ago, or still waiting): read it in now, with every check the pass makes.
          const opened = await readFolderFile(store, workspaceId, deps, folder.id, relative);
          if (!opened.ok) return spend(opened.message);
          if (maskedDocument(opened.doc.fileName)) return spend("这是仅本地的文件，内容不读。");
          text = opened.doc.extractedText ?? "";
        }
        const lines = text.split(/\r?\n/);
        const offset = Math.max(1, Math.floor(Number(input.offset) || 1));
        const limit = Math.min(READ_MAX_LINES, Math.max(1, Math.floor(Number(input.limit) || READ_LINES)));
        const shown = lines.slice(offset - 1, offset - 1 + limit).map((line, index) => `${offset + index}\t${cut(line)}`);
        if (!shown.length) return spend(`${folder.id}:${relative} 只有 ${lines.length} 行。`);
        const rest = lines.length - (offset - 1 + shown.length);
        return spend(`${folder.id}:${relative}（共 ${lines.length} 行）\n${shown.join("\n")}${rest > 0 ? `\n（后面还有 ${rest} 行；offset=${offset + shown.length} 继续）` : ""}`);
      }
      // i18n-ignore-end
      throw new Error(`no tool named ${name}`);
    }
  };
}

/**
 * Where the folders are not on this computer (the hosted server, which runs the owner's models while their computer is a linked device),
 * the same three tools over the documents the ledger already holds — folder files the device sent, uploads, mail attachments — so the
 * model searches the person's files the same way wherever it runs (2026-12-01). A path is `src-<n>/<file name>`; 「仅本地」 entries are
 * masked documents and are neither listed nor read. Nothing here touches a disk.
 */
export function documentToolsFor(store: CrosslineStore, workspaceId: string, spend: (text: string) => string, clock: () => number = Date.now): SkillTools | undefined {
  const docs = () => store.listSourceDocuments(workspaceId).filter((doc) => doc.kind !== "audio" && doc.extractedText && !maskedDocument(doc.fileName));
  if (!docs().length) return undefined;
  const shown = (doc: StoredDoc) => `src-${doc.refNo ?? doc.id}/${doc.fileName}`;
  const byPath = (raw: string) => {
    const text = raw.trim().replace(/\\/g, "/");
    const ref = /^src-([^/]+)\//.exec(text)?.[1];
    return docs().find((doc) => (ref !== undefined && String(doc.refNo ?? doc.id) === ref) || doc.id === text || doc.fileName === text);
  };
  return {
    specs: [
      { name: "glob_my_files", description: "List the person's files (folder files their computer sent, uploads, attachments) by a glob pattern over `src-<n>/<file name>` "
        + "(`**/*.pdf`, `*report*`), newest first, up to 100. Pass a path as is to read_my_folder_file.",
        inputSchema: { type: "object", additionalProperties: false, required: ["pattern"], properties: { pattern: { type: "string", minLength: 1, maxLength: 200 } } } },
      { name: "grep_my_files", description: "Search every line of the person's files (extracted text of PDF/Word/slides too) with a JavaScript regular expression. "
        + "Answers `src-<n>/<file>:<line>: <text>`, up to 60 lines (6 per file). Optional `glob` narrows the files, `ignore_case` defaults to true.",
        inputSchema: { type: "object", additionalProperties: false, required: ["pattern"], properties: {
          pattern: { type: "string", minLength: 1, maxLength: 200 }, glob: { type: "string", maxLength: 200 }, ignore_case: { type: "boolean" } } } },
      { name: "read_my_folder_file", description: "Read one of the person's files by lines (numbered), by the `src-<n>/<file>` path from glob/grep. "
        + "`offset` is the first line (1-based), `limit` the number of lines (default 200, at most 1000).",
        inputSchema: { type: "object", additionalProperties: false, required: ["path"], properties: {
          path: { type: "string", minLength: 1, maxLength: 600 }, offset: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 1, maximum: READ_MAX_LINES } } } }
    ],
    call: (name, args) => {
      const input = (args ?? {}) as { pattern?: unknown; glob?: unknown; ignore_case?: unknown; path?: unknown; offset?: unknown; limit?: unknown };
      const newest = () => docs().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      // i18n-ignore-start: answers to the model
      if (name === "glob_my_files") {
        const pattern = String(input.pattern ?? "").slice(0, 200);
        const matcher = globToRegExp(pattern);
        const found = newest().filter((doc) => matcher.test(shown(doc)));
        if (!found.length) return spend(`本人的文件里没有匹配「${pattern}」的。`);
        const lines = found.slice(0, GLOB_LIMIT).map((doc) => `${shown(doc)} · ${doc.createdAt.slice(0, 10)}`);
        return spend(`${lines.join("\n")}${found.length > GLOB_LIMIT ? `\n（共 ${found.length} 个，只列出最新的 ${GLOB_LIMIT} 个）` : ""}`);
      }
      if (name === "grep_my_files") {
        const regex = grepPattern(String(input.pattern ?? ""), input.ignore_case !== false);
        if (typeof regex === "string") return spend(`搜索没有运行：${regex}。`);
        const narrow = typeof input.glob === "string" && input.glob ? globToRegExp(input.glob) : undefined;
        const files = newest().filter((doc) => !narrow || narrow.test(shown(doc)));
        const until = clock() + GREP_MS;
        const hits: string[] = [];
        let searched = 0, stopped = false;
        for (const doc of files) {
          if (hits.length >= GREP_LIMIT || clock() > until) { stopped = true; break; }
          searched += 1;
          let inFile = 0;
          const lines = doc.extractedText.split(/\r?\n/);
          for (let index = 0; index < lines.length && inFile < GREP_PER_FILE && hits.length < GREP_LIMIT; index += 1) {
            const line = lines[index]!.slice(0, 2_000);
            if (!regex.test(line)) continue;
            hits.push(`${shown(doc)}:${index + 1}: ${cut(line.trim())}`);
            inFile += 1;
          }
        }
        if (!hits.length) return spend(`在 ${searched} 个文件里没有找到匹配 /${regex.source}/ 的行。${stopped ? "（时间到了，还有文件没搜。）" : ""}`);
        return spend(`${hits.join("\n")}${stopped ? `\n（只搜了最新的 ${searched}/${files.length} 个文件；用 glob 缩小范围）` : ""}`);
      }
      if (name === "read_my_folder_file") {
        const raw = String(input.path ?? "");
        const doc = byPath(raw);
        if (!doc) return spend(`没有「${raw.slice(0, 200)}」这个文件；用 glob_my_files 给出的路径。`);
        const lines = doc.extractedText.split(/\r?\n/);
        const offset = Math.max(1, Math.floor(Number(input.offset) || 1));
        const limit = Math.min(READ_MAX_LINES, Math.max(1, Math.floor(Number(input.limit) || READ_LINES)));
        const part = lines.slice(offset - 1, offset - 1 + limit).map((line, index) => `${offset + index}\t${cut(line)}`);
        if (!part.length) return spend(`${shown(doc)} 只有 ${lines.length} 行。`);
        const rest = lines.length - (offset - 1 + part.length);
        return spend(`${shown(doc)}（共 ${lines.length} 行）\n${part.join("\n")}${rest > 0 ? `\n（后面还有 ${rest} 行；offset=${offset + part.length} 继续）` : ""}`);
      }
      // i18n-ignore-end
      throw new Error(`no tool named ${name}`);
    }
  };
}
type StoredDoc = ReturnType<CrosslineStore["listSourceDocuments"]>[number];
