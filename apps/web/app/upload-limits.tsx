"use client";

import { createContext, useContext, type ReactNode } from "react";
import { checkUpload, uploadProblemText, type UploadSurface } from "@crossline/core";
import { useT } from "./locale-context";

/** Which set of upload limits applies on this page: the layout's own `isHostedBeta()`, the same the upload routes read. */
const Hosted = createContext(false);
export function UploadLimitsProvider({ hosted, children }: { hosted: boolean; children: ReactNode }) {
  return <Hosted.Provider value={hosted}>{children}</Hosted.Provider>;
}

/**
 * The check every upload surface runs on a pick or a drop, before anything is sent (2026-11-30, like ChatGPT's and Gemini's web apps):
 * a file over its limit is left out, and too many files or too many bytes together send nothing; `refusal` names the file and the limit
 * (on the hosted site, where a large file goes instead). The limits are `@crossline/core`'s `UPLOAD_LIMITS`, the ones the routes enforce.
 * `each`: files sent one a request (a folder's), held only to their own size.
 */
export function useUploadCheck(surface: UploadSurface):
  <F extends File>(files: Iterable<F> | ArrayLike<F>, each?: readonly F[]) => { files: F[]; refusal: string } {
  const hosted = useContext(Hosted);
  const t = useT();
  return (files, each = []) => {
    const { accepted, problems } = checkUpload(Array.from(files), surface, hosted, each);
    return { files: accepted, refusal: problems.length ? uploadProblemText(problems, t) : "" };
  };
}
