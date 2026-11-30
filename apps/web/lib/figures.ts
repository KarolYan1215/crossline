import "server-only";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FIGURE_FILE, figureVersionOf, nextUploadedFigureFile, PORTRAIT_FIGURE_SETTING, UPLOAD_SURFACES, type AccessContext } from "@crossline/core";
import { dataDirectory, getStore } from "./crossline";
import { withUndo } from "./undo";
import { isLocalInstall } from "./install-mode";
import { replicaLinked } from "./replica-files";
import { tOf } from "./locale";

/**
 * The person's figure (2026-10-21): the one they picked from the figures drawn before or added themselves (`portrait.figure`), else the
 * latest drawing (`portrait.images`). The 小帮手, the portrait page and the portrait preview on 待决事项 all show this one.
 */
export type Figure = { file: string; at: string };
export type FigureEntry = Figure & { kind: "drawn" | "uploaded"; version: number; latest: boolean; current: boolean };

/** Figures larger than this are not taken (a drawn one is about 1.3 MB); the page checks the same before it sends (`UPLOAD_SURFACES`). */
export const FIGURE_MAX_BYTES = UPLOAD_SURFACES.figure.fileBytes;

export function figureFolder(workspaceId: string): string {
  return path.join(dataDirectory(), "portrait", workspaceId.replace(/[^a-zA-Z0-9_-]/g, "_"));
}

function readJson<T>(raw: string | undefined): T | undefined {
  try { return raw ? JSON.parse(raw) as T : undefined; } catch { return undefined; }
}

/** The latest drawing, whatever report version drew it — an older figure is still the person. */
export function latestFigure(ctx: AccessContext): Figure | null {
  const drawn = readJson<{ images?: Record<string, { file?: string; at?: string }> }>(getStore().getSetting(ctx.workspaceId, "portrait.images"));
  const character = drawn?.images?.character;
  return character?.file ? { file: character.file, at: character.at ?? character.file } : null;
}

/**
 * The figure the person picked, while its file is still there. On a linked computer the file is on the site until the image route fetches
 * it (`replicaFile`), so there the choice holds whether or not it has arrived yet.
 */
export function chosenFigure(ctx: AccessContext): Figure | null {
  const chosen = readJson<Partial<Figure>>(getStore().getSetting(ctx.workspaceId, PORTRAIT_FIGURE_SETTING));
  if (!chosen?.file || !FIGURE_FILE.test(chosen.file)) return null;
  if (!replicaLinked() && !existsSync(path.join(figureFolder(ctx.workspaceId), chosen.file))) return null;
  return { file: chosen.file, at: chosen.at ?? chosen.file };
}

export function currentFigure(ctx: AccessContext): Figure | null {
  return chosenFigure(ctx) ?? latestFigure(ctx);
}

/** The file beside the figures that names the current one for the installed copy's tray (docs/plans/desktop-window-1123.md). */
export const DESKTOP_FACE_FILE = "desktop-face.txt";

/**
 * The installed copy's 小帮手 window takes the person's figure as its icon (2026-11-23). The tray cannot read the ledger, so the current
 * figure's file name is written beside the figures whenever the 小帮手 reads it and it changed; an empty file means no figure (the tray then
 * keeps the app's own icon). Only in the installed copy: nothing else reads it.
 */
export function noteDesktopFace(ctx: AccessContext, figure: Figure | null): void {
  if (!isLocalInstall()) return;
  const folder = figureFolder(ctx.workspaceId);
  const target = path.join(folder, DESKTOP_FACE_FILE);
  const value = figure?.file ?? "";
  // On a linked computer the figure may still be on the site (`replicaFile`): the tray reads the picture when this file changes and not
  // again, so the name is written only once the picture is here — the next read after it arrives writes it.
  if (value && !existsSync(path.join(folder, value))) return;
  try {
    if (existsSync(target) && readFileSync(target, "utf8") === value) return;
    if (!value && !existsSync(folder)) return;
    mkdirSync(folder, { recursive: true });
    writeFileSync(target, value);
  } catch { /* the icon is a nicety: a full disk or a locked file leaves the old one */ }
}

/** Addressed by file and time, so a new choice is fetched once and an old one stays cached. */
export function figureUrl(figure: Figure): string {
  return `/api/portrait/image/character?file=${encodeURIComponent(figure.file)}&v=${encodeURIComponent(figure.at)}`;
}

/** Every figure in the workspace's folder, newest first. */
export function listFigures(ctx: AccessContext): FigureEntry[] {
  const folder = figureFolder(ctx.workspaceId);
  let files: string[] = [];
  try { files = readdirSync(folder).filter((file) => FIGURE_FILE.test(file)); } catch { /* no folder yet */ }
  const latest = latestFigure(ctx), current = currentFigure(ctx);
  return files.map((file) => {
    const parsed = figureVersionOf(file)!;
    let at = "";
    try { at = statSync(path.join(folder, file)).mtime.toISOString(); } catch { /* gone */ }
    return { file, at, kind: parsed.kind, version: parsed.number, latest: latest?.file === file, current: current?.file === file };
  }).sort((a, b) => b.at.localeCompare(a.at) || b.file.localeCompare(a.file));
}

/** Picks the figure the 小帮手 shows (`null`: back to the latest drawing). Undoable. */
export async function chooseFigure(ctx: AccessContext, file: string | null): Promise<{ ok: boolean; code?: string; op?: { id: string; label: string } }> {
  if (file !== null && (!FIGURE_FILE.test(file) || !existsSync(path.join(figureFolder(ctx.workspaceId), file)))) return { ok: false, code: "FIGURE_NOT_FOUND" };
  return withUndo(ctx, tOf(ctx)(file ? "更换小帮手形象" : "小帮手改用最新形象"), () => {
    if (file) getStore().setSetting(ctx.workspaceId, PORTRAIT_FIGURE_SETTING, JSON.stringify({ file, at: new Date().toISOString() }));
    else getStore().deleteSetting(ctx.workspaceId, PORTRAIT_FIGURE_SETTING);
    return { ok: true };
  });
}

/** What kind of picture the bytes are, by their opening; null for anything else. */
export function imageKind(bytes: Uint8Array): "png" | "jpeg" | "webp" | null {
  const head = Buffer.from(bytes.subarray(0, 12));
  if (head.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "png";
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpeg";
  if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") return "webp";
  return null;
}

/**
 * A figure the person adds themselves (a picture of an earlier figure, say), kept beside the drawn ones as `u<n>-character.png` and picked
 * at once. The image route sends it with its real type, whatever the name says, as it already does for Ark's JPEGs.
 */
export async function addFigure(ctx: AccessContext, bytes: Uint8Array): Promise<{ ok: boolean; code?: string; file?: string; op?: { id: string; label: string } }> {
  if (bytes.byteLength > FIGURE_MAX_BYTES) return { ok: false, code: "FIGURE_TOO_LARGE" };
  if (!imageKind(bytes)) return { ok: false, code: "FIGURE_NOT_AN_IMAGE" };
  const folder = figureFolder(ctx.workspaceId);
  mkdirSync(folder, { recursive: true });
  const file = nextUploadedFigureFile(readdirSync(folder));
  writeFileSync(path.join(folder, file), bytes);
  const chosen = await chooseFigure(ctx, file);
  return { ...chosen, file };
}
