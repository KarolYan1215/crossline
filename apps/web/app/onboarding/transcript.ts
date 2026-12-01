import { cardWordsHead, readAnswerLine, type ProfileCard } from "@crossline/core";
import type { AssistantTurn, Message } from "./onboarding-types";

/**
 * The interview as a chat transcript (2026-12-01, the owner's complaint 10: it should read like Codex or Claude Code). Every round stays
 * on the page as a scrolling conversation — the person's words as they typed them, the interviewer's reply as prose, and the round's cards
 * inline under the reply that asked them — until the interview is truly finished, when the whole conversation folds into one line. Only one
 * card waiting for the person is open at a time; an answered card shrinks to a one-line record of the answer. These helpers decide all of
 * that; the component only draws it.
 */

/** A round's observation cards, first to last (2026-11-14: cards ready together come in one round). */
export const cardsOf = (turn: AssistantTurn | undefined) => [turn?.insight, ...(turn?.moreInsights ?? [])]
  .filter((card): card is NonNullable<AssistantTurn["insight"]> => Boolean(card?.text));

/**
 * What folds once the interview is finished: everything up to `finishedThrough` (the last message before the person ended it, kept by the
 * worker), or the whole conversation for an interview ended before that was kept. What was added after the end stays open below the fold.
 * Nothing folds while the interview runs.
 */
export function wholeFold(messages: readonly Message[], complete: boolean, finishedThrough?: number): { folded: Message[]; rest: Message[] } {
  if (!complete || !messages.length) return { folded: [], rest: [...messages] };
  const through = finishedThrough ?? messages.at(-1)!.seq;
  return { folded: messages.filter((message) => message.seq <= through), rest: messages.filter((message) => message.seq > through) };
}

/** A card waiting for the person, by key: `questions:<seq>`, `profile:<seq>`, `insight:<seq>:<n>` or `dates:<batch>`. */
export type PendingInput = {
  /** Every observation card of the conversation still shown, with whether it is rated. */
  insights: ReadonlyArray<{ seq: number; index: number; rated: boolean }>;
  /** The open round's question card, when it has questions. */
  questionsSeq?: number | undefined;
  /** The open round's profile cards (rounds written before 2026-11-22). */
  profileSeq?: number | undefined;
  /** A batch of dates read from files that waits for the person. */
  dateBatchId?: string | undefined;
};

export const insightKey = (seq: number, index: number) => `insight:${seq}:${index}`;

/** The cards waiting for the person, in transcript order (the date batch last: it is not tied to one reply). */
export function pendingCards(input: PendingInput): string[] {
  const keys = input.insights.filter((card) => !card.rated).map((card) => ({ seq: card.seq, key: insightKey(card.seq, card.index) }));
  if (input.questionsSeq !== undefined) keys.push({ seq: input.questionsSeq, key: `questions:${input.questionsSeq}` });
  if (input.profileSeq !== undefined) keys.push({ seq: input.profileSeq, key: `profile:${input.profileSeq}` });
  // Stable: an observation of the same round comes before its questions, as on the page.
  const ordered = keys.map((entry, at) => ({ ...entry, at })).sort((a, b) => a.seq - b.seq || a.at - b.at).map((entry) => entry.key);
  return input.dateBatchId ? [...ordered, `dates:${input.dateBatchId}`] : ordered;
}

/**
 * The one pending card that is open: the one the person opened, while it still waits; otherwise the open round's questions (what the box
 * below answers), then its profile cards, then the first other card. The rest show as one line each that opens on a click.
 */
export function openCard(pending: readonly string[], chosen: string | undefined): string | undefined {
  if (chosen && pending.includes(chosen)) return chosen;
  return pending.find((key) => key.startsWith("questions:")) ?? pending.find((key) => key.startsWith("profile:")) ?? pending[0];
}

/** The person's messages that answered a round: the ones after it, up to the next reply. */
export function repliesAfter(messages: readonly Message[], seq: number): Message[] {
  const at = messages.findIndex((message) => message.seq === seq);
  if (at < 0) return [];
  const replies: Message[] = [];
  for (let index = at + 1; index < messages.length && messages[index]!.role === "user"; index++) replies.push(messages[index]!);
  return replies;
}

const textOf = (message: Message) => String((message.content as { text?: string } | null)?.text ?? "");

/** One answer as a line: the picked labels, then the person's own words. */
const answerText = (rest: string) => { const { picked, other } = readAnswerLine(rest); return [...picked, other].filter(Boolean).join("；"); };

/**
 * A reply split into what the person typed and what the cards put in it. A card's answer line (`answerLine`: 「【question】选择：…」 or
 * "[question] Chose: …"; a profile card's 「【item】点选：…」 and its box under the card's head) is the card's record, shown on the card; the
 * rest is the person's own words, shown as they wrote them. `questions` are the round's question texts, `cardPrefixes` the profile cards'
 * line beginnings (`cardPrefixes`).
 */
export function splitReply(text: string, questions: readonly string[], cardPrefixes: readonly string[] = []): { typed: string; answers: Record<string, string>; cardAnswered: boolean } {
  const answers: Record<string, string> = {};
  let cardAnswered = false;
  const typed: string[] = [];
  for (const line of text.split("\n")) {
    const question = questions.find((item) => line.startsWith(`【${item}】`) || line.startsWith(`[${item}] `));
    if (question) { answers[question] = answerText(line.slice(question.length + 2)); continue; }
    if (cardPrefixes.some((prefix) => line.startsWith(prefix))) { cardAnswered = true; continue; }
    typed.push(line);
  }
  return { typed: typed.join("\n").trim(), answers, cardAnswered };
}

/** Where a profile card's lines begin in a reply: each item's tap (`scaleAnswerLine`) and the card's box (`cardWordsHead`). */
export function cardPrefixes(cards: readonly ProfileCard[]): string[] {
  return cards.flatMap((card) => [...card.items.map((item) => `【${item.text}】点选：`), cardWordsHead(card)]); // i18n-ignore: the wire format `scaleAnswerLine` writes
}

/** A line of an observation for its one-line record. */
export function oneLine(text: string, max = 48): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}
