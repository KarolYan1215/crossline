import { randomUUID } from "node:crypto";
import { interviewWithdrawFloor, LESSON_QUESTION, ONBOARDING_LAST_FAILURE, tFor, type DateExtraction, type InterviewRoundTurn, type ProfilePoint,
  type StoredVerdict } from "@crossline/core";
import { revertThread, type CodexRpcBoundary } from "@crossline/codex";
import { EXTRACT_STATE_SETTING, interviewLocale, readExtractState, writeExtractState, type CrosslineStore } from "@crossline/db";
import { localeOf } from "./locale";
import { extractionRunning, extractionSettled } from "./onboarding-extract";
import { readProfileModel } from "./onboarding-persist";
import { forgetSentSnapshot } from "./onboarding-session";

/**
 * The person's 「撤回」 of their last interview message (2026-11-29), and since 2026-11-30 their 「回退到这里」 on any earlier one the thread
 * can go back before (`interviewWithdrawFloor`). The rounds from that message on — the person's words (with any put into a round while it
 * ran) and the replies to them — are taken back from the ledger, and from the dialogue's thread (`thread/revert` back to the first round's
 * first turn, or, for the round that started the thread or when that cannot be done, a thread rebuilt from the ledger by the next round). Taken back with it: the
 * sentences, the questions it answered (open again) and asked (dropped), the facts it alone gave (an earlier value it overwrote is not
 * restored), the points resting only on its words (retracted, with a log entry), the cards it showed that are not rated yet, the dates
 * still waiting for the person, and the extraction's watermarks. What the person already accepted (a rated card, dates added to the
 * calendar, a file filed, a goal adopted) and what left the app (a portrait written or mailed) stay.
 */
export type WithdrawOutcome =
  | { state: "withdrawn"; sessionId: string; fromSeq: number; toSeq: number; text: string; facts: number; points: number; thread: "reverted" | "rebuild" | "none" }
  | { state: "blocked"; sessionId: string; code: string; message: string };

/** The extraction's watermarks of a conversation: a single run and the ledger lane, the portrait's lane, and the two portrait lanes before 2026-11-28. */
const LANE_KEYS = (sessionId: string) => [sessionId, `${sessionId}#portrait`, `${sessionId}#sections`, `${sessionId}#insights`];

type Turn = { stage?: string; progress?: unknown; coverage?: unknown; nextAction?: string; questions?: Array<{ id?: string }>; codexTurn?: InterviewRoundTurn };
type Held = { announcedSources?: string[]; pendingTurn?: { seq: number; threadId: string; turnId: string } };

export async function withdrawRound(store: CrosslineStore, workspaceId: string, sessionId: string, fromSeq: number,
  client: CodexRpcBoundary | undefined, now = new Date()): Promise<WithdrawOutcome> {
  const t = tFor(interviewLocale(store, workspaceId) ?? localeOf(store, workspaceId));
  const blocked = (code: string, message: string): WithdrawOutcome => ({ state: "blocked", sessionId, code, message });
  const opened = store.getOnboardingSession(workspaceId, sessionId);
  if (!opened) return blocked("ONBOARDING_SESSION_UNKNOWN", t("找不到这次访谈。"));
  const before = store.listOnboardingMessages(workspaceId, sessionId);
  const chosen = before.find((message) => message.seq === fromSeq && message.role === "user");
  if (!chosen) return blocked("WITHDRAW_NOT_FOUND", t("找不到这条回答。"));
  const floor = interviewWithdrawFloor(before, opened.codexThreadId);
  if (floor === undefined || fromSeq < floor) return blocked("WITHDRAW_TOO_EARLY", t("这条之前的对话已经重新整理过，只能回退到更近的回答。"));
  // A message put into the running round (「插入本轮」) belongs to the round it went into: the round is taken back from its first message.
  let start = before.indexOf(chosen);
  while (start > 0 && before[start - 1]!.role === "user") start -= 1;
  const from = before[start]!.seq;

  // An extraction reading the withdrawn words now would write them after the cleanup: it is let finish first, then undone with the rest.
  while (extractionRunning(workspaceId)) await extractionSettled(workspaceId);

  const at = now.toISOString();
  const ownerId = store.getWorkspaceOwnerId(workspaceId) ?? "";
  const counted = store.atomically(() => {
    const session = store.getOnboardingSession(workspaceId, sessionId)!;
    const tail = store.listOnboardingMessages(workspaceId, sessionId).filter((message) => message.seq >= from);
    const replies = tail.filter((message) => message.role === "user");
    const rounds = tail.filter((message) => message.role === "assistant");
    const replyIds = new Set(replies.map((message) => `reply-${message.seq}`));
    const said = replies.map((message) => String((message.content as { text?: string }).text ?? "")).join("\n");
    /** A quote of the withdrawn words: the reply id alone could be another conversation's (`reply-N` is per conversation). */
    const fromWithdrawn = (ref: string, quote: string) => replyIds.has(ref) && (!quote.trim() || said.includes(quote.trim()));
    const sentences = new Set(replies.flatMap((message) => store.sentencesOf(workspaceId, "reply", `${sessionId}#${message.seq}`).map((sentence) => sentence.id)));
    const repliedAt = new Set(replies.map((message) => message.createdAt));

    // Facts the withdrawn words gave (read before their sentences are retired).
    const facts = store.listProfileFacts(workspaceId).filter((fact) => replyIds.has(fact.sourceRef)
      && (fact.sourceSentences?.length ? fact.sourceSentences.some((id) => sentences.has(id)) : fromWithdrawn(fact.sourceRef, fact.sourceQuote)));
    // The questions they answered, and the ones the withdrawn rounds asked.
    const interview = store.listQuestions(workspaceId, { kind: "interview" }).filter((question) => question.key.startsWith("gap:") || question.key.startsWith(`iq:${sessionId}:`));
    const answered = interview.filter((question) => (question.status === "answered" || question.status === "assumed")
      && (question.answerSentences.some((id) => sentences.has(id)) || repliedAt.has(question.answeredAt ?? "")));
    const asked = interview.filter((question) => rounds.some((round) => question.key.startsWith(`iq:${sessionId}:${round.seq}:`)));

    store.withdrawOnboardingMessages(workspaceId, sessionId, from, at);
    for (const fact of facts) store.deleteProfileFact(workspaceId, fact.identityId, fact.projectId, fact.slot);
    store.reopenQuestions(workspaceId, answered.map((question) => question.id), at);
    for (const question of asked) store.dropQuestion(workspaceId, question.id, at);

    // The portrait's points and cards (the points rules).
    const profile = readProfileModel(store, workspaceId);
    let points = 0;
    const nextPoints = profile.points.map((point): ProfilePoint => {
      if (point.retracted) return point;
      const kept = point.quotes.filter((quote) => !fromWithdrawn(quote.ref, quote.text));
      if (kept.length === point.quotes.length) return point;
      if (kept.length || point.external.length || point.literature?.length) return { ...point, quotes: kept };
      points += 1;
      return { ...point, retracted: true, log: [...point.log, { at, op: "retract" as const, before: point.text, why: `本人撤回了 ${[...replyIds].join("、")}` }] }; // i18n-ignore: the log is the model's
    });
    // A card a withdrawn round showed and the person has not rated is no longer asked; one made in that round goes with it.
    const cardRounds = new Set(rounds.map((round) => `${sessionId}#${round.seq}`));
    const madeIn = new Set(replies.map((message) => message.seq));
    const shownThen = (key: string | undefined) => Boolean(key && cardRounds.has(key.replace(/\.\d+$/u, "")));
    const hypotheses = profile.hypotheses
      .filter((item) => !(shownThen(item.cardKey) && !item.rated && madeIn.has(Number(/^c(\d+)(?:-\d+)?$/u.exec(item.id)?.[1]))))
      .map((item) => shownThen(item.cardKey) && !item.rated ? (({ cardKey: _gone, ...rest }) => rest)(item) : item);
    if (points || nextPoints.some((point, index) => point !== profile.points[index]) || hypotheses.length !== profile.hypotheses.length
      || hypotheses.some((item, index) => item !== profile.hypotheses[index]))
      store.setSetting(workspaceId, "profile.model", JSON.stringify({ ...profile, points: nextPoints, hypotheses }));

    // Dates read from the withdrawn words that still wait for the person: the batch is replaced by one without them.
    const decided = new Set(store.listEvents(workspaceId, { type: "dates.decided" }).map((event) => event.entityId));
    for (const event of store.listEvents(workspaceId, { type: "dates.extracted" }).filter((item) => !decided.has(item.entityId))) {
      const batch = event.payload as DateExtraction & Record<string, unknown>;
      const keep = <T extends { sourceRef: string; quote: string }>(items: T[] | undefined) => (items ?? []).filter((item) => !fromWithdrawn(item.sourceRef, item.quote));
      const next = { ...batch, dates: keep(batch.dates), recurring: keep(batch.recurring), undated: keep(batch.undated) };
      if (next.dates.length === batch.dates.length && next.recurring.length === batch.recurring.length && next.undated.length === (batch.undated ?? []).length) continue;
      const batchId = randomUUID();
      store.appendEvent({ ownerId, workspaceId, idempotencyKey: `dates:superseded:${event.entityId}`, type: "dates.decided", entityId: event.entityId,
        payload: { superseded: true, by: batchId, merged: false, included: [], excluded: [], blocks: 0 } });
      if (next.dates.length || next.recurring.length || next.undated.length || (batch.questions ?? []).length)
        store.appendEvent({ ownerId, workspaceId, idempotencyKey: `dates:extracted:${batchId}`, type: "dates.extracted", entityId: batchId, payload: next });
    }

    // The extraction's watermarks, below the withdrawn messages: the next reply is read whatever number it gets.
    for (const key of LANE_KEYS(sessionId)) {
      if (store.getSetting(workspaceId, `${EXTRACT_STATE_SETTING}:${key}`) === undefined) continue;
      const state = readExtractState(store, workspaceId, key);
      if (state.upTo >= from) writeExtractState(store, workspaceId, key, { ...state, upTo: from - 1 });
    }
    store.deleteSetting(workspaceId, `${ONBOARDING_LAST_FAILURE}${sessionId}`);

    // The session as the last round left standing left it: its part, progress, verdicts and the lesson question.
    const coverage = { ...(session.coverage as Record<string, unknown>) };
    const remaining = store.listOnboardingMessages(workspaceId, sessionId).filter((message) => message.role === "assistant");
    const previous = remaining.at(-1)?.content as Turn | undefined;
    for (const key of ["stage", "progress", "coverage"] as const) {
      if (previous?.[key] !== undefined) coverage[key] = previous[key]; else delete coverage[key];
    }
    delete coverage.lastRound;
    if (typeof coverage.startMetRound === "number" && coverage.startMetRound > remaining.length) delete coverage.startMetRound;
    const roundSeqs = new Set(rounds.map((round) => round.seq));
    if (coverage.checklist) coverage.checklist = Object.fromEntries(Object.entries(coverage.checklist as Record<string, StoredVerdict & { round?: number }>)
      .filter(([, verdict]) => !roundSeqs.has(Number(verdict.round))));
    if (coverage.gists) coverage.gists = Object.fromEntries(Object.entries(coverage.gists as Record<string, string>)
      .filter(([id]) => !asked.some((question) => String(question.id) === id)));
    if (previous?.questions?.some((question) => question.id === LESSON_QUESTION.id)) coverage.lesson = "asked";
    else if (coverage.lesson === "asked") delete coverage.lesson;
    // What the reverted thread no longer holds: the files the withdrawn rounds showed it are shown again, and the part's checklist and the
    // calendar week are sent again (a thread rebuilt instead resets all three itself).
    const shown = new Set(rounds.flatMap((round) => (round.content as Turn).codexTurn?.shown ?? []));
    if (Array.isArray(coverage.announcedSources)) coverage.announcedSources = (coverage.announcedSources as string[]).filter((ref) => !shown.has(ref));
    delete coverage.guide;
    delete coverage.calendarSent;
    // A round that failed (no reply) began where its first attempt did.
    const pending = (coverage as Held).pendingTurn;
    delete coverage.pendingTurn;
    const ended = rounds.some((round) => (round.content as Turn).nextAction === "ready_for_milestones");
    store.saveOnboardingSession({ ...session, ...(ended ? { state: "active" as const } : {}), coverage, updatedAt: at });

    store.appendEvent({ ownerId, workspaceId, idempotencyKey: `onboarding:withdrawn:${sessionId}:${from}:${at}`, type: "onboarding.changed", entityId: sessionId,
      payload: { change: "withdrawn", fromSeq: from, toSeq: tail.at(-1)!.seq, facts: facts.length, points } });
    // The words of the message chosen (with any put into its round) go back into the box; later answers are gone with their rounds.
    const firstReply = tail.findIndex((message) => message.role === "assistant");
    const own = firstReply < 0 ? replies : tail.slice(0, firstReply);
    const turn: InterviewRoundTurn | undefined = rounds.length ? (rounds[0]!.content as Turn).codexTurn
      : pending && pending.seq >= from ? { threadId: pending.threadId, turnId: pending.turnId } : undefined;
    return { toSeq: tail.at(-1)!.seq, text: own.map((message) => String((message.content as { text?: string }).text ?? "")).filter(Boolean).join("\n\n"),
      facts: facts.length, points, turn };
  });

  // The thread: back to before the first withdrawn round's first turn, or rebuilt from the ledger by the next round. A round that started
  // the thread has nothing before it to go back to (the Skill's first input would be gone with it): the thread is rebuilt.
  const session = store.getOnboardingSession(workspaceId, sessionId)!;
  const threadId = session.codexThreadId;
  let thread: "reverted" | "rebuild" | "none" = "none";
  if (threadId) {
    const turn = counted.turn;
    const reverted = Boolean(client && turn?.turnId && turn.threadId === threadId && !turn.first && await revertThread(client, threadId, turn.turnId));
    if (reverted) { forgetSentSnapshot(threadId); thread = "reverted"; }
    else {
      const current = store.getOnboardingSession(workspaceId, sessionId)!;
      store.saveOnboardingSession({ ...current, coverage: { ...current.coverage, rebuildFrom: threadId }, updatedAt: new Date().toISOString() });
      thread = "rebuild";
    }
  }
  return { state: "withdrawn", sessionId, fromSeq: from, toSeq: counted.toSeq, text: counted.text, facts: counted.facts, points: counted.points, thread };
}
