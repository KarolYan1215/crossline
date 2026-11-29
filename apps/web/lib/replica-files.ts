import "server-only";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { deviceFileFolder, deviceFilePath, type AccessContext, type DeviceFileKind } from "@crossline/core";
import { CodexSupervisorRequestError, requestCodexSupervisor } from "./codex-runtime";
import { dataDirectory, getStore } from "./crossline";
import { devicePrimaryUrl } from "./device-mode";
import { isHostedBeta } from "./hosting";

/**
 * Files follow the replica on demand (docs/device-mode.md 「文件」): on a linked computer the ledger is the site's copy, but a figure, a
 * document or a task's material is on the site's disk until a page here asks for it. Then this computer's worker (which holds the device
 * token) fetches it once, into the same place under this data directory (`POST /v1/device/file`, `apps/worker/src/device/files.ts`).
 */

/** Whether this install is a linked computer whose files may still be on the site. */
export const replicaLinked = () => !isHostedBeta() && Boolean(devicePrimaryUrl());

/** A file the site did not have is not asked for again for a while: a tutorial step without an analysis has none on either side. */
const MISSING_MS = 5 * 60_000;
const missing = new Map<string, number>();

const modifiedAt = (file: string) => { try { return statSync(file).mtimeMs; } catch { return undefined; } };

/**
 * Where a file of this workspace is on this computer: at once when it is here, else, on a linked computer, after its worker fetched it
 * from the site. `since` (ms) is for files the site writes again (a rebuilt tutorial): a copy here older than it is fetched again, and
 * kept when the site cannot be reached. Undefined when the file is neither here nor there, or the path is not one `deviceFilePath` allows.
 */
export async function replicaFile(ctx: AccessContext, kind: DeviceFileKind, relative: string, since?: number): Promise<string | undefined> {
  const asked = deviceFilePath(kind, relative);
  if (!asked) return undefined;
  const root = path.resolve(dataDirectory(), ...deviceFileFolder(kind, ctx.workspaceId));
  const file = path.resolve(root, ...asked.segments);
  if (!file.startsWith(root + path.sep)) return undefined;
  const here = modifiedAt(file);
  const held = here === undefined ? undefined : file;
  if (held && (since === undefined || here! >= since)) return file;
  if (!replicaLinked()) return held;
  const key = `${ctx.workspaceId}\n${kind}\n${relative}`;
  if ((missing.get(key) ?? 0) > Date.now()) return held;
  try {
    await requestCodexSupervisor(ctx, "/v1/device/file", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind, path: relative, ...(since === undefined ? {} : { since }) }), signal: AbortSignal.timeout(130_000) });
  } catch (error) {
    // Not on the site: not asked again for five minutes. The site or the worker out of reach: half a minute.
    missing.set(key, Date.now() + (error instanceof CodexSupervisorRequestError && error.status === 404 ? MISSING_MS : 30_000));
    return held;
  }
  missing.delete(key);
  return existsSync(file) ? file : undefined;
}

/** When the site last built this task's tutorial (its whole folder is written again then), for `replicaFile`'s `since`. */
export function materialsBuiltAt(ctx: AccessContext, workOrderId: string): number | undefined {
  const built = getStore().listEvents(ctx.workspaceId, { type: "materials.changed", change: "manualbook_built", entityId: workOrderId }).at(-1);
  const at = built ? Date.parse(built.createdAt) : NaN;
  return Number.isFinite(at) ? at : undefined;
}

/** Forgets the files the site did not have (tests). */
export function forgetMissingFiles(): void { missing.clear(); }
