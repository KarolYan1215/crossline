import { documentsByRef, ledgerLines, pointLines, PROFILE_INSTRUMENTS_SETTING, PROFILE_SCALE_ANALYSIS_SETTING, PROFILE_SCALE_SETTING, readInstrumentAnswers, readScaleAnalysis, readScaleSession,
  scaleLedgerLines, sensitiveReplies, withoutDisclosures, type OnboardingTurnContext } from "@crossline/core";
import type { SkillTools } from "@crossline/codex";
import type { CrosslineStore, StoredOnboardingMessage } from "@crossline/db";
import { readProfileModel } from "./onboarding-persist";
import { readResearch } from "./onboarding-research";
import { interviewLedger } from "./question-ledger";
import { folderReaderFor, listFolderEntries, readFolderFile } from "./source-folders";

/**
 * The interview's read tools (P3, docs/onboarding-agent-session.md §4 「读工具」): what each turn's context shows only in part — the
 * question ledger's latest entries, a file clipped to the turn's reading budget, the facts recorded since the last turn — read in full,
 * page by page, when the dialogue needs it. Read-only: nothing here writes, and nothing is put in front of the person.
 */

/** Characters of a file one `read_file` call returns. */
export const FILE_PAGE = 14_000;
/** Lines of a ledger section one `read_ledger` call returns. */
export const LEDGER_PAGE = 60;
export const LEDGER_SECTIONS = ["questions", "conversation", "facts","hypotheses", "research", "scale", "notes"] as const;

/* i18n-ignore-start: tool answers for the model */
export const READ_TOOLS_INSTRUCTIONS = "上下文里的问题记录、对话、文件和事实只是一部分：要看全，用 `read_ledger`（section 取 questions、conversation、facts、hypotheses、research、scale、notes，"
  + "按 page 翻页）和 `read_file`（文件 id，从 offset 字起读）。只在这一轮的判断需要时读，不必每轮都读。"
  + "本人在这台电脑上授权的文件夹没有整体导入：有 `list_folder` 和 `read_folder_file` 时，按需浏览目录、打开与当前话题有关的文件，不要逐个通读。"
  + "标着「旧版摘要」的文件是另一份文件的较早版本，摘要与差异已写在里面；需要逐字核对时再用 read_file 读原件。";

const page = (lines: string[], at: number, what: string): string => {
  const pages = Math.max(1, Math.ceil(lines.length / LEDGER_PAGE));
  const index = Math.min(Math.max(0, at), pages - 1);
  const shown = lines.slice(index * LEDGER_PAGE, (index + 1) * LEDGER_PAGE);
  return shown.length ? `${what}，第 ${index + 1}/${pages} 页（page 从 0 起）：\n${shown.join("\n")}` : `${what}：没有记录。`;
};

/**
 * `opened`: the files this turn's model read through `read_file` or `read_folder_file`. The session marks them shown, so the next turn
 * does not announce a file the model already opened as new (a folder file read on demand becomes a stored document, which the next turn
 * used to list as 「新文件」).
 */
export function interviewReadTools(store: CrosslineStore, workspaceId: string, sessionId: string): SkillTools & { opened: Set<string> } {
  const opened = new Set<string>();
  const specs: SkillTools["specs"] = [
    { name: "read_ledger", description: "读访谈账本的一部分：questions（问过的每道题和本人的回答）、conversation（整段对话的原话，最早的在前）、facts（记下的事实，全文）、hypotheses（假设日志）、research（调研线程和结论）、scale（量表分数、本人补充、自述的其他测试、量表分析和待验证的假设）、notes（整理层按维度写下的笔记，含【自报】与矛盾）。按页返回。",
      inputSchema: { type: "object", properties: { section: { type: "string", enum: [...LEDGER_SECTIONS] }, page: { type: "integer", minimum: 0 } },
        required: ["section"], additionalProperties: false } },
    { name: "read_file", description: "读本人上传的一个文件的正文，从 offset 字起，每次最多 14000 字。",
      inputSchema: { type: "object", properties: { id: { type: "string" }, offset: { type: "integer", minimum: 0 } }, required: ["id"], additionalProperties: false } }
  ];
  // This computer's authorized folders, browsed and opened on demand (D3, 2026-11-22); never on the hosted server or for a guest.
  const folders = folderReaderFor(workspaceId);
  if (folders) specs.push(
    { name: "list_folder", description: "列出本人授权文件夹里的一个目录（只读）：不给 folder 时列出所有授权文件夹；给 folder（文件夹 id）和 path（相对路径，空为根目录）时列出子目录和可读文件。"
      + "密钥、私人证件单据和本人排除的不会列出。",
      inputSchema: { type: "object", properties: { folder: { type: "string" }, path: { type: "string" }, page: { type: "integer", minimum: 0 } }, additionalProperties: false } },
    { name: "read_folder_file", description: "打开授权文件夹里的一个文件（folder 为文件夹 id，path 为相对路径），从 offset 字起读，每次最多 14000 字。读过的文件会存入材料，之后也可用 read_file 按 id 读。",
      inputSchema: { type: "object", properties: { folder: { type: "string" }, path: { type: "string" }, offset: { type: "integer", minimum: 0 } }, required: ["folder", "path"], additionalProperties: false } });
  const pageOf = (doc: { id: string; fileName: string; extractedText: string }, rawOffset: unknown, withId = false) => {
    const offset = Math.max(0, Number(rawOffset ?? 0) || 0);
    const text = doc.extractedText.slice(offset, offset + FILE_PAGE);
    const end = offset + text.length;
    return `《${doc.fileName}》${withId ? `（id ${doc.id}）` : ""}第 ${offset}–${end} 字，共 ${doc.extractedText.length} 字${end < doc.extractedText.length ? `；接着读用 offset ${end}` : "；已读完"}：\n${text}`;
  };
  const call = async (name: string, args: unknown): Promise<string> => {
    const value = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
    if (name === "list_folder" && folders) {
      const listing = await listFolderEntries(store, workspaceId, value.folder ? String(value.folder) : undefined, String(value.path ?? ""), Number(value.page ?? 0) || 0);
      if (!listing.ok) throw new Error(listing.message);
      return listing.text;
    }
    if (name === "read_folder_file" && folders) {
      const found = await readFolderFile(store, workspaceId, folders, String(value.folder ?? ""), String(value.path ?? ""));
      if (!found.ok) throw new Error(found.message);
      if (found.doc.extractionStatus !== "done") throw new Error(`《${found.doc.fileName}》没有可读的文字${found.doc.extractionNote ? `：${found.doc.extractionNote}` : ""}。`);
      opened.add(found.doc.id);
      return pageOf(found.doc, value.offset, true);
    }
    if (name === "read_file") {
      const id = String(value.id ?? "").trim();
      // A file by its row id, or by the `src-N` the interview's inputs name it with.
      const docs = store.listSourceDocuments(workspaceId);
      const doc = [docs.find((item) => item.id === id), documentsByRef(docs).get(id)].find((item) => item?.extractionStatus === "done");
      if (!doc) throw new Error(`没有 id 为「${id}」的已读取文件。`);
      opened.add(doc.id);
      return pageOf(doc, value.offset);
    }
    if (name !== "read_ledger") throw new Error(`没有名为 ${name} 的工具`);
    const at = Math.max(0, Number(value.page ?? 0) || 0);
    switch (String(value.section ?? "")) {
      case "questions": return page(ledgerLines(interviewLedger(store, workspaceId, sessionId)), at, "问过的题");
      case "conversation": return conversationPage(store.listOnboardingMessages(workspaceId, sessionId), at);
      // Each fact whole: the inputs carry them as an index of short lines (`factIndex`), and this is where the rest is read.
      case "facts": return page(store.listProfileFacts(workspaceId).map((fact) => `${fact.identityId}${fact.projectId ? `/${fact.projectId}` : ""} · ${fact.slot} = `
        + `${fact.value}（${fact.status === "confirmed" ? "确认" : "推断"}）`), at, "记下的事实");
      case "hypotheses": return page((readProfileModel(store, workspaceId).hypotheses ?? []).map((item) =>
        `${item.id} [${item.status}${item.cardKey ? "，出过卡" : ""}] ${item.dimension ?? ""} ${item.statement}`), at, "假设日志");
      case "research": return page(readResearch(store, workspaceId, sessionId).map((thread) =>
        `[${thread.status}] ${thread.question}${thread.conclusion ? ` → ${thread.conclusion.slice(0, 300)}` : ""}`), at, "调研线程");
      // The scale before the first round and its analysis (2026-11-22), and the organizing layer's notes by dimension (D9).
      case "scale": return page(scaleLedgerLines(readInstrumentAnswers(store.getSetting(workspaceId, PROFILE_INSTRUMENTS_SETTING)),
        readScaleSession(store.getSetting(workspaceId, PROFILE_SCALE_SETTING)), readScaleAnalysis(store.getSetting(workspaceId, PROFILE_SCALE_ANALYSIS_SETTING))), at, "量表");
      case "notes": return page(pointLines(readProfileModel(store, workspaceId).points ?? []), at, "整理层笔记");
      default: throw new Error(`section 只能是 ${LEDGER_SECTIONS.join("、")}。`);
    }
  };
  return { specs, call, opened };
}

/**
 * The conversation word for word, oldest first, in pages of about `FILE_PAGE` characters (a page holds whole messages; one longer than a
 * page is a page of its own), so a thread that starts with only the latest rounds (2026-11-29) can read any earlier one. A disclosure's
 * reply and the safety round's answer read as their placeholders (`withoutDisclosures`), as in a rebuilt thread.
 */
function conversationPage(messages: StoredOnboardingMessage[], at: number): string {
  const lines = conversationSoFar(withoutDisclosures(messages, sensitiveReplies(messages)))
    .map((message) => `[${message.id}] ${message.role === "user" ? `本人：${withoutTaps(message.text)}` : `访谈者：${message.text}`}`);
  const pages: string[][] = [];
  let size = 0;
  for (const line of lines) {
    if (!pages.length || size + line.length > FILE_PAGE) { pages.push([]); size = 0; }
    pages.at(-1)!.push(line);
    size += line.length;
  }
  if (!pages.length) return "对话：没有记录。";
  const index = Math.min(Math.max(0, at), pages.length - 1);
  return `对话原话，第 ${index + 1}/${pages.length} 页（page 从 0 起，最早的在前）：\n${pages[index]!.join("\n\n")}`;
}

/**
 * The conversation as plain lines, for a thread that has to be rebuilt and for `read_ledger`'s conversation section. Questions are kept
 * with their options. The whole conversation, uncut (2026-11-12: it was the last 24 messages of at most 4,000 characters each).
 */
export function conversationSoFar(messages: StoredOnboardingMessage[]): NonNullable<OnboardingTurnContext["history"]> {
  return messages.map((message) => {
    if (message.role === "user") return { id: `reply-${message.seq}`, role: "user" as const,
      text: String((message.content as { text?: string }).text ?? "") };
    // Each round as the person saw it (P3, docs/onboarding-agent-session.md 「重建」): the questions with their options, and the observation
    // cards with the hypothesis each asked, so a rebuilt thread neither asks a card again nor loses what the person was choosing between.
    const turn = message.content as { reply?: string; questions?: Array<{ id?: string; text?: string; options?: Array<{ label?: string }> }>;
      insight?: { text?: string; hypothesisId?: string }; moreInsights?: Array<{ text?: string; hypothesisId?: string }> };
    const cards = [turn.insight, ...(turn.moreInsights ?? [])].filter((card): card is { text: string; hypothesisId?: string } => Boolean(card?.text));
    return { id: `assistant-${message.seq}`, role: "assistant" as const,
      text: [turn.reply ?? "",
        ...(turn.questions ?? []).map((question) => {
          const labels = (question.options ?? []).map((option) => option.label ?? "").filter(Boolean);
          return `【问${question.id ? ` ${question.id}` : ""}】${question.text ?? ""}${labels.length ? `（选项：${labels.join(" / ")}）` : ""}`;
        }),
        ...cards.map((card) => `【观察卡${card.hypothesisId ? ` ${card.hypothesisId}` : ""}】${card.text}`)].filter(Boolean).join("\n") };
  });
}

/** A card's tap line (`scaleAnswerLine`, 「【题】点选：5/5（…）」) as the dialogue reads it: the score is the readings' to say (2026-11-15). */
const TAP_LINE = /^(\s*【[^】\n]+】)点选：[1-5]\/5(?:（[^）\n]*）)?/gmu; // i18n-ignore: the tap line's own form
export const withoutTaps = (text: string): string => text.replace(TAP_LINE, "$1已点选（读数见 scaleReadings）"); // i18n-ignore: model-facing
/* i18n-ignore-end */

/** Characters of each file's opening an index carries; the rest is read through `read_file` (and, where offered, `search_evidence`). */
export const DOCUMENT_OPENING = 1_500;

/**
 * The person's files as a run sees them up front (2026-11-29): an index — id, name, length and how each opens — and the whole text on
 * demand, as Codex reads a repository (`read_file`), never pasted in whole. Sixty unfiled papers, notes and a CSV pasted whole made the
 * portrait's input 4.4 million characters and both runs failed (`input_too_large`, the runtime's limit is 1,048,576 per input) before the
 * model read a word; a cap would have dropped what the person handed over. Nothing is left out: every file is listed and every page can be read.
 */
export function documentIndex(documents: Array<{ id: string; fileName: string; text: string }>) {
  return documents.map((doc) => ({ id: doc.id, fileName: doc.fileName, chars: doc.text.length,
    ...(doc.text.length <= DOCUMENT_OPENING ? { text: doc.text } : { opening: doc.text.slice(0, DOCUMENT_OPENING) }) }));
}
