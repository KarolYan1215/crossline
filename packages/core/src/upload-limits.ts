import type { Translate } from "@crossline/i18n";
import { CHAT_EXPORT_SIZE_LIMIT, sourceKindFor, sourceSizeLimit } from "./source-kinds";

/**
 * What one send of files may carry (2026-11-30, the owner: like ChatGPT's and Gemini's web apps). The page checks a pick or a drop before
 * anything is uploaded and names the file and the limit; the upload routes refuse the same limits, an over-total body by its
 * `Content-Length` before `request.formData()` buffers it (`uploadTooLarge`). One table, read by both, so they cannot disagree.
 *
 * Two sets, by where the app runs: the hosted site (`isHostedBeta()`; its web container is capped at 550 MB and `formData()` holds the
 * whole body in memory), and everywhere else — the installed app and a development copy — where today's per-kind limits are the
 * ceiling for a file and a send is generous.
 */
const MB = 1024 * 1024;
export type UploadLimits = { maxFiles: number; fileBytes: number; sendBytes: number };
export const UPLOAD_LIMITS: Record<"hosted" | "installed", UploadLimits> = {
  hosted: { maxFiles: 10, fileBytes: 50 * MB, sendBytes: 100 * MB },
  installed: { maxFiles: 20, fileBytes: CHAT_EXPORT_SIZE_LIMIT, sendBytes: 500 * MB }
};

/** A file kept as completion evidence: images, PDF and text, never a recording. */
export const ATTACHMENT_SIZE_LIMIT = 10 * MB;

/**
 * Each upload surface's own narrower rules. `kinds`: the file becomes a source (`sourceKindFor`), so its kind's limit applies too.
 * - `sources`: the interview's and the materials' files (`/api/onboarding/sources`, one file a request, several picked at once).
 * - `conversation`: the one input box's files (`/api/conversation/files`).
 * - `provide`: a provide step's material (`steps/provide`).
 * - `evidence`: task-completion evidence (`evidence-attachments`) and the confirm page's files (`/api/confirm/[id]`).
 * - `capture`: a capture's attachments (`/api/captures/[id]/attachments`): the one input box's files when it keeps a line as a capture
 *   (`captureLine`), so the same per-kind limits as `conversation` (2026-11-30) — a file the box let through is never refused here.
 * - `import`: a list to import, one CSV, text file or screenshot (`/api/import/upload`).
 * - `figure`: the helper's own picture (`/api/portrait/figures/upload`).
 * - `voiceprint`: the recording a voiceprint is made from (`/api/recordings/voiceprint`).
 */
export const UPLOAD_SURFACES = {
  sources: { maxFiles: 12, kinds: true },
  conversation: { maxFiles: 6, kinds: true },
  provide: { maxFiles: 10, kinds: true },
  evidence: { maxFiles: 5, fileBytes: ATTACHMENT_SIZE_LIMIT },
  capture: { maxFiles: 10, kinds: true },
  import: { maxFiles: 1, fileBytes: 8 * MB },
  figure: { maxFiles: 1, fileBytes: 8 * MB },
  voiceprint: { maxFiles: 1, fileBytes: 50 * MB }
} satisfies Record<string, { maxFiles: number; fileBytes?: number; kinds?: true }>;
export type UploadSurface = keyof typeof UPLOAD_SURFACES;

type SurfaceRule = { maxFiles: number; fileBytes?: number; kinds?: true };
const surfaceRule = (surface: UploadSurface): SurfaceRule => UPLOAD_SURFACES[surface];
const readOnComputer = (surface: UploadSurface, hosted: boolean) => hosted && Boolean(surfaceRule(surface).kinds);

/** How many files one send of `surface` may carry, and how many bytes all of them together (never more than that many of its largest file). */
export function uploadRules(surface: UploadSurface, hosted: boolean): { maxFiles: number; sendBytes: number } {
  const set = UPLOAD_LIMITS[hosted ? "hosted" : "installed"];
  const rule = surfaceRule(surface);
  const maxFiles = Math.min(set.maxFiles, rule.maxFiles);
  return { maxFiles, sendBytes: Math.min(set.sendBytes, maxFiles * Math.min(set.fileBytes, rule.fileBytes ?? Infinity)) };
}

/** The size one file may have on `surface`: the set's ceiling, the surface's own, and for a source its kind's. */
export function uploadFileLimit(surface: UploadSurface, hosted: boolean, fileName: string, mediaType = ""): number {
  const rule = surfaceRule(surface);
  const kind = rule.kinds ? sourceKindFor(fileName, mediaType) : undefined;
  return Math.min(UPLOAD_LIMITS[hosted ? "hosted" : "installed"].fileBytes, rule.fileBytes ?? Infinity, kind ? sourceSizeLimit(fileName, kind) : Infinity);
}

export type UploadFile = { name: string; size: number; type?: string };
/**
 * `onComputer`: refused on the hosted site for a file that becomes a source, which the Crossline on the person's computer reads there
 * (a folder, the device link) and uploads only as text — so the refusal says where it can go instead.
 */
export type UploadProblem =
  | { kind: "count"; max: number }
  | { kind: "file"; name: string; limitBytes: number; onComputer: boolean }
  | { kind: "send"; limitBytes: number; single: boolean; onComputer: boolean };

/**
 * Screens one send. A file over its own limit is left out and named; the rest go on, unless together they are too many or too large,
 * when none of them goes. `each`: files sent one a request (a folder's, chosen by the interview's screen), held only to their own size
 * and returned after the send's. Pure, so the page and the routes run the same check.
 */
export function checkUpload<F extends UploadFile>(files: readonly F[], surface: UploadSurface, hosted: boolean, each: readonly F[] = []):
  { accepted: F[]; problems: UploadProblem[] } {
  const problems: UploadProblem[] = [];
  const fits = (file: F) => {
    const limitBytes = uploadFileLimit(surface, hosted, file.name, file.type);
    if (file.size <= limitBytes) return true;
    problems.push({ kind: "file", name: file.name, limitBytes, onComputer: readOnComputer(surface, hosted) });
    return false;
  };
  let accepted = files.filter(fits);
  const single = each.filter(fits);
  const rules = uploadRules(surface, hosted);
  if (accepted.length > rules.maxFiles) { accepted = []; problems.push({ kind: "count", max: rules.maxFiles }); }
  if (accepted.reduce((sum, file) => sum + file.size, 0) > rules.sendBytes) { accepted = []; problems.push(sendProblem(surface, hosted)); }
  return { accepted: [...accepted, ...single], problems };
}

/** A send over its total (on the server, a request whose `Content-Length` is). */
export function sendProblem(surface: UploadSurface, hosted: boolean): UploadProblem {
  const rules = uploadRules(surface, hosted);
  return { kind: "send", limitBytes: rules.sendBytes, single: rules.maxFiles === 1, onComputer: readOnComputer(surface, hosted) };
}

const megabytes = (bytes: number) => Math.round(bytes / MB);

/**
 * The refusal in the page's language, one sentence a problem. On the hosted site a file the installed app would take adds where it can go
 * instead — said in this refusal only, nowhere else (no push, no brief, no ask).
 */
export function uploadProblemText(problems: readonly UploadProblem[], t: Translate): string {
  const lines = problems.map((problem) => problem.kind === "count" ? t("一次最多 {{count}} 个文件，请分几次上传。", { count: problem.max })
    : problem.kind === "file" ? t("{{name}} 超过大小上限（{{mb}}MB）。", { name: problem.name, mb: megabytes(problem.limitBytes) })
    : problem.single ? t("文件超过大小上限（{{mb}}MB）。", { mb: megabytes(problem.limitBytes) })
    : t("一次上传的文件合计超过 {{mb}}MB，请分几次上传。", { mb: megabytes(problem.limitBytes) }));
  if (problems.some((problem) => problem.kind !== "count" && problem.onComputer)) lines.push(t("大文件请在电脑上的 Crossline 里加：转写和读取在电脑上做，只上传文字。"));
  return lines.join(" ");
}
