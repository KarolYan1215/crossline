import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  DIGEST_CAPTURES_PER_RECORDING, DIGEST_MIN_CHARS, DIGEST_TEXT_LIMIT, DIGEST_WAIT_DEFAULT_DAYS, DIGEST_WAITS_PER_RECORDING, DISCARDED_KINDS, RECORDING_CAPTURE_PREFIX, RECORDING_DIGEST_SCHEMA, digestDocument, digestOmitted, digestText, spokenText, validateRecordingDigest,
  type RecordingDigestAnswer, type RecordingTranscribed
} from "@crossline/core";
import { runCodexSkill, type CodexRpcBoundary } from "@crossline/codex";
import type { CrosslineStore, StoredSourceDocument } from "@crossline/db";
import { identityLines } from "./lines";
import { ownerOf } from "./owner";
import { supersededDocumentIds } from "./source-versions";
import { chatDigestedIds } from "./chat-digest";
import { sayToPerson } from "./workflow-smith";
import { tOfWorkspace } from "./locale";
import { evidenceTools, READ_MAX } from "./onboarding-extract";

export const RECORDING_DIGESTER = "crossline:crossline-capture-digest:recording";
/** Recordings one run reads at most, and the text of them together; a pass makes at most `RUNS_PER_PASS` runs. */
const PER_RUN = 4;
const TEXT_PER_RUN = 60_000;
const RUNS_PER_PASS = 3;

/**
 * After transcription (docs/phone-recording.md 「录音之后」): each recording's transcript is read once by `crossline-capture-digest:recording`,
 * which sorts out small talk, videos and noise and, for what is kept, writes a summary document and pulls out commitments, facts and days.
 * The ledger gets: a `recording.digested` event per recording (what it was, what came of it); a 「… 摘要.md」 document that the interview
 * and planning read instead of the transcript; an inferred profile fact per fact or day, citing the recording, which the interview can
 * confirm (a day with a time is also offered as a calendar event the person decides on, `heardEvents`); a capture per commitment of the
 * person's, analysed like anything typed in, whose proposal waits for the person (`RECORDING_CAPTURE_PREFIX`); and a waiting item per
 * promise someone else made to the person (`wait-recording-…`, asked about on its day, closed only by the person's answer). A transcript
 * with almost no words is noise by rule and costs no model run.
 */
export type DigestOutcome = { digested: number; kept: number; captures: number; facts: number; waits: number } | { blocked: string };
const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** Transcripts with no digest yet, oldest first. */
export function transcriptsAwaitingDigest(store: CrosslineStore, workspaceId: string): Array<{ doc: StoredSourceDocument; recording: RecordingTranscribed }> {
  const done = new Set(store.listEvents(workspaceId, { type: "recording.changed", change: "digested" }).map((event) => event.entityId));
  const docs = new Map(store.listSourceDocuments(workspaceId).map((doc) => [doc.id, doc]));
  return store.listEvents(workspaceId, { type: "recording.changed", change: "transcribed" }).map((event) => event.payload as RecordingTranscribed)
    .filter((recording) => !done.has(recording.documentId) && docs.has(recording.documentId))
    .map((recording) => ({ doc: docs.get(recording.documentId)!, recording }));
}

/**
 * The documents the interview reads through a note instead of in full: raw recording transcripts (their digests), older versions of a
 * document (their 「旧版摘要」, source-versions.ts) and AI conversation exports once summarized (their 「对话摘要」, chat-digest.ts). The
 * originals stay stored and readable by id.
 */
export function transcriptDocumentIds(store: CrosslineStore, workspaceId: string): Set<string> {
  return new Set([...store.listEvents(workspaceId, { type: "recording.changed", change: "transcribed" }).map((event) => String((event.payload as RecordingTranscribed).documentId ?? "")),
    ...supersededDocumentIds(store, workspaceId), ...chatDigestedIds(store, workspaceId)]);
}

const SEGMENT_INSTRUCTIONS = "A recording with `segments` instead of `text` is longer than one input: each segment gives the sentence numbers it "
  + "spans (`from`–`to`), the time it starts at (`at`) and how it opens. Read the segments you need with read_sentences (their numbers, around 0; "
  + "up to 40 a call) and find what was said about something with search_evidence. Read enough of it to judge what kind of recording it is, and "
  + "read every segment of one you keep, so that no commitment, day or fact in the middle is missed; every quote must be the transcript's own words.";

/**
 * A long transcript as an index (2026-11-29): its sentences in runs of `READ_MAX` (one `read_sentences` call each), with the line time the
 * run starts at and its opening words. Every sentence is in some segment; none is left out.
 */
export function transcriptSegments(text: string, sentences: Array<{ id: number; start: number; text: string }>, size = READ_MAX) {
  const stamps = [...text.matchAll(/\[(\d{1,2}(?::\d{2}){1,2})\]/g)].map((match) => ({ at: match.index, time: match[1]! }));
  let seen = 0;
  let time = "";
  const segments: Array<{ from: number; to: number; at: string; opens: string }> = [];
  for (let index = 0; index < sentences.length; index += size) {
    const part = sentences.slice(index, index + size);
    const first = part[0]!;
    // The latest line time at or before the segment's first sentence (a sentence may start just after its line's stamp).
    while (seen < stamps.length && stamps[seen]!.at <= first.start + 1) time = stamps[seen++]!.time;
    segments.push({ from: first.id, to: part.at(-1)!.id, at: time, opens: first.text.replace(/^\s*\[[\d:]+\]\s*/, "").trim().slice(0, 80) });
  }
  return segments;
}

const startedAtOf = (doc: StoredSourceDocument) => /约 (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) 开始/.exec(doc.extractedText)?.[1] ?? doc.createdAt.slice(0, 16).replace("T", " ");

export function createRecordingDigester(store: CrosslineStore, workspaceId: string, cwd: string, getClient: () => CodexRpcBoundary | undefined,
  options: { dataDir: string; timeZone: string; now?: () => Date }) {
  const now = options.now ?? (() => new Date());
  const owner = () => ownerOf(store, workspaceId);
  const record = (docId: string, payload: Record<string, unknown>) => store.appendEvent({ ownerId: owner(), workspaceId, idempotencyKey: `recording.digested:${docId}`,
    type: "recording.changed", entityId: docId, payload: { ...payload, change: "digested" } });

  return async function digest(): Promise<DigestOutcome> {
    const outcome = { digested: 0, kept: 0, captures: 0, facts: 0, waits: 0 };
    let pending = transcriptsAwaitingDigest(store, workspaceId);
    // Almost no words: noise, decided here without a model.
    for (const item of pending) if (spokenText(item.doc.extractedText).replace(/\s/g, "").length < DIGEST_MIN_CHARS) {
      record(item.doc.id, { kind: "noise", by: "rule", fileName: item.recording.fileName });
      outcome.digested += 1;
    }
    pending = transcriptsAwaitingDigest(store, workspaceId);
    if (!pending.length) return outcome;
    const client = getClient();
    if (!client) return { blocked: "CODEX_SUPERVISOR_UNAVAILABLE" };
    let profiles: Record<string, { description?: string }> = {};
    try { profiles = JSON.parse(store.getSetting(workspaceId, "lines.profiles") ?? "{}") ?? {}; } catch { /* none yet */ }
    const lines = identityLines(store, workspaceId).map((line) => ({ id: line.id, label: line.label, description: profiles[line.id]?.description ?? "" }));
    const projects = store.listProjects(workspaceId).map((project) => ({ id: project.id, name: project.name, lineId: project.identityId }));
    const facts = store.listProfileFacts(workspaceId).filter((fact) => !fact.value.startsWith("假设")).slice(-80) // i18n-ignore: the stored assumption marker
      .map((fact) => `${fact.identityId}/${fact.projectId || "-"}：${fact.slot} = ${fact.value.slice(0, 120)}`);
    const madeCaptures: string[] = [];
    const madeWaits: string[] = [];

    for (let run = 0; run < RUNS_PER_PASS && pending.length; run += 1) {
      const batch: typeof pending = [];
      let size = 0;
      for (const item of pending) {
        const text = digestText(item.doc.extractedText);
        if (batch.length >= PER_RUN || (batch.length && size + text.length > TEXT_PER_RUN)) break;
        batch.push(item); size += text.length;
      }
      pending = pending.slice(batch.length);
      const transcripts = new Map(batch.map((item) => [item.doc.id, item.doc.extractedText]));
      const head = (item: typeof batch[number]) => ({ id: item.doc.id, fileName: item.recording.fileName, startedAt: startedAtOf(item.doc),
        minutes: Math.max(1, Math.round(item.recording.seconds / 60)) });
      const context = { version: "crossline.recording-digest.v1", today: now().toISOString().slice(0, 10), timeZone: options.timeZone, lines, projects, facts,
        recordings: batch.map((item) => ({ ...head(item), text: digestText(item.doc.extractedText) })) };
      // A route with tools reads a long transcript as Codex reads a repository (2026-11-29, the owner): a segment index — where each stretch
      // starts and how it opens — and every sentence through `search_evidence` / `read_sentences`, so nothing is cut out of the middle.
      // A route that calls no functions keeps the cut text, and its digest says how many minutes it did not read.
      const sentencesOf = (item: typeof batch[number]) => store.ensureEvidence(workspaceId, "document", item.doc.id, item.doc.extractedText);
      const indexed = { ...context, recordings: batch.map((item) => item.doc.extractedText.length <= DIGEST_TEXT_LIMIT ? { ...head(item), text: item.doc.extractedText }
        : { ...head(item), chars: item.doc.extractedText.length, segments: transcriptSegments(item.doc.extractedText, sentencesOf(item)) }) };
      const corpus = () => batch.flatMap((item) => sentencesOf(item).map((sentence) => ({ ...sentence, ref: item.doc.id, label: item.recording.fileName })));
      let mode: "tools" | "fallback" = "fallback";
      const result = await runCodexSkill<RecordingDigestAnswer>(client, indexed, { skillName: RECORDING_DIGESTER, cwd,
        developerInstructions: "Digest the person's recordings as the Skill describes. Return raw JSON only.", outputSchema: RECORDING_DIGEST_SCHEMA,
        prepareInput: (input) => input,
        optionalTools: { tools: evidenceTools(corpus, () => {}), instructions: SEGMENT_INSTRUCTIONS, withoutTools: () => context, onMode: (chosen) => { mode = chosen; } },
        validateOutput: (output) => validateRecordingDigest(output, { transcripts, lineIds: lines.map((line) => line.id), projectIds: projects.map((project) => project.id) }),
        onAudit: () => {}, timeoutMs: 60 * 60_000 });
      if (!result.ok) return outcome.digested ? outcome : { blocked: result.blocker.code };

      for (const item of result.output.recordings) {
        const source = batch.find((entry) => entry.doc.id === item.id)!;
        const at = now().toISOString();
        if (DISCARDED_KINDS.includes(item.kind)) {
          record(item.id, { kind: item.kind, title: item.title, fileName: source.recording.fileName });
          outcome.digested += 1;
          continue;
        }
        // The summary as a document beside the transcript, filed under the same project.
        const minutes = Math.max(1, Math.round(source.recording.seconds / 60));
        // Only the route without tools was shown a cut transcript; the other could read every sentence.
        const omitted = mode === "fallback" ? digestOmitted(source.doc.extractedText) : 0;
        const omittedMinutes = omitted ? Math.max(1, Math.round(minutes * omitted / source.doc.extractedText.length)) : 0;
        const body = digestDocument(item, { fileName: source.recording.fileName, startedAt: startedAtOf(source.doc), minutes, omittedMinutes });
        const bytes = Buffer.from(body, "utf8");
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const root = path.resolve(options.dataDir, "sources");
        mkdirSync(root, { recursive: true });
        const target = path.join(root, `${sha256}.md`);
        writeFileSync(target, bytes);
        const digestDoc = store.saveSourceDocument({ id: `digest-${item.id}`, ownerId: owner(), workspaceId, kind: "text",
          // i18n-ignore: the file-name convention the transcript's own name (「… 转写.txt」) is matched by
          fileName: source.doc.fileName.replace(/ 转写\.txt$/, " 摘要.md"), mediaType: "text/markdown", sha256, uri: pathToFileURL(target).href,
          extractedText: body, extractionStatus: "done", extractionNote: tOfWorkspace(store, workspaceId)("由录音转写整理（录音整理）"), createdAt: at });
        if (item.projectId) for (const id of [item.id, digestDoc.id]) store.assignSourceDocumentProject(workspaceId, id, item.projectId);

        for (const fact of item.facts) {
          store.upsertProfileFact({ workspaceId, identityId: fact.identityId, projectId: fact.projectId, slot: fact.slot, value: fact.value,
            status: "inferred", sourceRef: `recording:${item.id}`, sourceQuote: fact.quote, updatedAt: at });
          outcome.facts += 1;
        }
        // A day heard is a fact to confirm, never written to the calendar by itself: a wrong one there misleads, an unconfirmed fact only
        // waits. One with a time is read back by `heardEvents` and offered as an event the person creates or declines.
        for (const day of item.dates) {
          const slot = `date_heard_${createHash("sha256").update(`${day.date}${day.title}`).digest("hex").slice(0, 8)}`;
          store.upsertProfileFact({ workspaceId, identityId: item.lineIds[0] ?? "person", projectId: item.projectId, slot, value: `${day.date}${day.time ? ` ${day.time}` : ""} ${day.title}`,
            status: "inferred", sourceRef: `recording:${item.id}`, sourceQuote: day.quote, updatedAt: at });
          outcome.facts += 1;
        }
        const captures: string[] = [];
        for (const [index, commitment] of item.commitments.filter((c) => c.by === "person").slice(0, DIGEST_CAPTURES_PER_RECORDING).entries()) {
          const id = `${RECORDING_CAPTURE_PREFIX}${item.id}-${index}`;
          store.capture({ id, ownerId: owner(), workspaceId, title: commitment.text,
            context: commitment.due
              ? tOfWorkspace(store, workspaceId)("本人在录音「{{title}}」（{{at}}）里说：「{{quote}}」；提到的期限：{{due}}。来源：{{file}}", { title: item.title, at: startedAtOf(source.doc), quote: commitment.quote, due: commitment.due, file: digestDoc.fileName })
              : tOfWorkspace(store, workspaceId)("本人在录音「{{title}}」（{{at}}）里说：「{{quote}}」。来源：{{file}}", { title: item.title, at: startedAtOf(source.doc), quote: commitment.quote, file: digestDoc.fileName }) },
            `recording.capture:${item.id}:${index}`);
          captures.push(id);
        }
        madeCaptures.push(...captures);
        // What someone else promised the person: a wait on its day (a week out when no day was named), closed only by the person's answer.
        const waits: string[] = [];
        const heardDay = startedAtOf(source.doc).slice(0, 10);
        for (const [index, promise] of item.commitments.filter((c) => c.by === "other").slice(0, DIGEST_WAITS_PER_RECORDING).entries()) {
          const id = `wait-recording-${item.id}-${index}`;
          const expectedAt = promise.due || addDays(heardDay, DIGEST_WAIT_DEFAULT_DAYS);
          if (store.saveWaitingItem({ id, ownerId: owner(), workspaceId, title: promise.text, who: promise.who, expectedAt, approximate: !promise.due,
            followUpAt: expectedAt, state: "open", blocks: [], source: "recording", createdAt: at }).inserted) waits.push(id);
        }
        madeWaits.push(...waits);
        // What did not become a capture, a wait or a fact, counted, so the card can say it (W-228); the digest document lists each one.
        const mine = item.commitments.filter((c) => c.by === "person").length, theirs = item.commitments.filter((c) => c.by === "other").length;
        const notRecorded = { commitments: Math.max(0, mine - DIGEST_CAPTURES_PER_RECORDING) + Math.max(0, theirs - DIGEST_WAITS_PER_RECORDING),
          unclear: item.commitments.filter((c) => c.by === "unclear").length, unverified: item.unverified ?? 0, omittedMinutes };
        record(item.id, { kind: item.kind, title: item.title, fileName: source.recording.fileName, lineIds: item.lineIds, projectId: item.projectId,
          digestDocumentId: digestDoc.id, captures, waits, facts: item.facts.length + item.dates.length, notRecorded });
        outcome.digested += 1; outcome.kept += 1; outcome.captures += captures.length; outcome.waits += waits.length;
      }
    }
    if (madeCaptures.length || madeWaits.length) {
      const t = tOfWorkspace(store, workspaceId);
      const values = { captures: madeCaptures.length, waits: madeWaits.length };
      const text = madeCaptures.length && madeWaits.length
        ? t("从录音里听到本人答应要做的 {{captures}} 件事，已记为收集；分析成提议后，需本人在待确认里确认；别人答应给本人的 {{waits}} 件，已记为「在等」，到日子再问。", values)
        : madeCaptures.length ? t("从录音里听到本人答应要做的 {{captures}} 件事，已记为收集；分析成提议后，需本人在待确认里确认。", values)
        : t("从录音里听到别人答应给本人的 {{waits}} 件，已记为「在等」，到日子再问。", values);
      sayToPerson(store, workspaceId, text, "recording_captures", `recording-captures:${[...madeCaptures, ...madeWaits].join(",")}`,
        [{ label: t("去看看"), href: "/approvals" }], now());
    }
    return outcome;
  };
}
