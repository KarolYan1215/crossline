"use client";

import { useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import type { UploadSurface } from "@crossline/core";
import { useUploadCheck } from "./upload-limits";

/**
 * The drag/paste/hidden-input attachment pattern `OfflineCaptureForm` introduced, pulled out so the
 * floating assistant widget (`assistant-widget.tsx`) can reuse it rather than re-implementing the same
 * `DataTransfer`-merging logic. The native `<input type="file">` stays the single source of truth for
 * what is actually selected; drag and paste just add to its `FileList` through a `DataTransfer`.
 */
export function useAttachmentDrop(acceptedTypes: string[], surface: UploadSurface) {
  const [fileNames, setFileNames] = useState<string[]>([]);
  const [dragOver, setDragOver] = useState(false);
  // Why a file was not attached (over its size, too many or too large together), said at once, before anything is sent.
  const [refusal, setRefusal] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const check = useUploadCheck(surface);
  /** Keeps what passes the upload limits in the input; a batch that fails them together leaves what was attached before. */
  const keep = (input: HTMLInputElement, files: File[], before: File[]) => {
    const screened = check(files);
    const kept = screened.files.length || !screened.refusal ? screened.files : before;
    if (kept.length !== files.length) {
      const list = new DataTransfer();
      for (const file of kept) list.items.add(file);
      input.files = list.files;
    }
    setRefusal(screened.refusal);
    setFileNames(kept.map((file) => file.name));
  };

  const addFiles = (incoming: FileList | File[]) => {
    const input = fileInputRef.current;
    if (!input) return;
    const existing = [...(input.files ?? [])];
    const merged = new DataTransfer();
    const seen = new Set(existing.map((file) => `${file.name}:${file.size}:${file.lastModified}`));
    for (const file of [...existing, ...incoming]) {
      // A type, or an extension (".md"): Windows often gives Markdown and some Word files no type at all.
      if (!acceptedTypes.includes(file.type) && !acceptedTypes.some((type) => type.startsWith(".") && file.name.toLowerCase().endsWith(type))) continue;
      const key = `${file.name}:${file.size}:${file.lastModified}`;
      if (seen.has(key) && !existing.includes(file)) continue;
      seen.add(key);
      merged.items.add(file);
    }
    input.files = merged.files;
    keep(input, [...merged.files], existing);
  };
  const onDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    setDragOver(false);
    if (event.dataTransfer.files.length) addFiles(event.dataTransfer.files);
  };
  const onPaste = (event: ClipboardEvent<HTMLElement>) => {
    const pasted = [...event.clipboardData.files,
      ...[...event.clipboardData.items].flatMap((item) => { const file = item.kind === "file" ? item.getAsFile() : null; return file ? [file] : []; })];
    if (pasted.length) addFiles(pasted);
  };
  const reset = () => {
    const input = fileInputRef.current;
    if (input) input.value = "";
    setFileNames([]);
    setRefusal("");
  };
  // Picking via the native file dialog bypasses `addFiles` (the browser already wrote `input.files`
  // itself) — this checks what it picked and keeps the displayed name list in sync with what the input now holds.
  const onInputChange = () => { const input = fileInputRef.current; if (input) keep(input, [...(input.files ?? [])], []); };
  return { fileInputRef, fileNames, dragOver, setDragOver, addFiles, onDrop, onPaste, onInputChange, reset, refusal };
}
