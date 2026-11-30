import { RELATION_KINDS } from "./flywheel-schema";
import { DATE_EXTRACTION_SCHEMA, type DateExtraction } from "./date-schema";
import { SCHWARTZ_VALUES } from "./portrait";
import type { ProfileCard } from "./profile-instruments";
import { INTERVIEW_SETTING_KEYS } from "./interview-settings";
import { DIMENSION_FIELD, DIMENSION_IDS, DIMENSION_NOTE_FIELD, HYPOTHESIS_ITEM_FIELD, URL_FIELD, careerItemSchema, cleanCareers, cleanDimensionNotes, cleanHypotheses, isWebUrl, oneOf,
  type CareerOption, type DimensionId, type DimensionNote, type Hypothesis } from "./profile-hypotheses";
import { POINT_CHANGE_FIELD, POINT_OPS, POINT_SECTIONS, POINT_TEXT_MAX, type PointChange, type ProfilePoint } from "./profile-points";
import {
  ATTRIBUTE_CANDIDATES_MAX, ATTRIBUTE_CANDIDATES_MIN, ATTRIBUTE_KIND_FIELD, ATTRIBUTE_KINDS, ATTRIBUTE_MAX_LENGTH, attributeShapeProblem, cleanAttribute, duplicateAttributes,
  guessKind, notAtomic, type AttributeCandidate, type AttributeKind
} from "./line-attributes";

/**
 * One turn of the profile interview.
 *
 * The interview used to be three fill-in boxes plus a chat that proposed milestones straight away. What
 * the person asked for is the opposite order: *learn the person first* — what they are doing, for whom,
 * by when, what is stuck, which files they already have — through a conversation that offers a lot of
 * options to pick from (it is far easier to recognise your own situation in a list than to recall it
 * cold), and only then design milestones from what was learned.
 *
 * So a turn does not return milestones. It returns:
 *   - `questions`: several at once, each with generously many candidate answers;
 *   - `slotUpdates`: facts it learned, each tied, unless it is an explicit inference, to the numbered
 *     sentences of the reply or file it came from (`refs`; the system fills the quote in) — the same
 *     grounding rule the rest of this app already uses, because a profile built on invented facts is
 *     worse than an empty one;
 *   - `projectsDetected`: the separate things the person works on inside a line;
 *   - `flywheelCandidates`: connections between lines, always `inferred` here — only the person can
 *     confirm one.
 */
export type TurnQuestion = {
  id: string; text: string; kind: "single" | "multi" | "free";
  options: Array<{ id: string; label: string; detail: string }>;
  allowOther: boolean; identityId: string; projectId: string;
  /**
   * The question ledger's number of the question this one asks again (`questionLedger`, 「#12」), 0 for a new one (2026-10-19). An answered
   * question asked again is dropped from the round; one of the app's own waiting questions asked in the model's words is not added again.
   */
  repeats?: number;
  /**
   * The question asks for a day (2026-11-14 audit): answered in words or a day off the calendar beside the box. Said by whoever wrote the
   * question, never guessed from its wording, which turned 「你一周里哪天状态最好？」 into a date box and dropped its options.
   */
  date?: boolean;
  /**
   * The question builds on an answer already given (2026-11-14 audit): the app's likeness check against answered questions is a hint, and a
   * follow-up worded like the question it follows is not a repeat. Said by the model, never guessed.
   */
  followUp?: boolean;
  /**
   * What a date question asks the day of, in a few words the model keeps the same each time (2026-11-15, replay 15 asked one resume date
   * six times in different words): a subject the person answered 「还没定」 is not asked again (`checkQuestions`). "" for other questions.
   */
  about?: string;
  /**
   * What the question asks, in a few words that name its meaning rather than its wording (2026-11-25, the interview ledger): kept in the
   * ledger beside the question and shown in every round's snapshot, so a later question that means the same thing in other words is
   * recognised by the model, not by the likeness of characters. "" on a question from before.
   */
  gist?: string;
};
/**
 * The model's judgement of one checklist item this round (2026-11-25, the owner: the checklist is confirmed by the model against the
 * ledger, not read off slot names by patterns). `basis` cites the person's replies or files (`reply-N` / `src-N` with a verbatim span),
 * checked in code (`checkChecklistVerdicts`); `not_applicable` says why in `note`.
 */
export const CHECKLIST_STATUSES = ["answered", "partial", "missing", "not_applicable"] as const;
export type ChecklistStatus = (typeof CHECKLIST_STATUSES)[number];
export type ChecklistVerdict = { id: string; status: ChecklistStatus; basis: Array<{ ref: string; quote: string }>; note: string };
/**
 * A question the round asks in its reply text (the main question, 2026-11-22), as the model reports it so the ledger holds it: the
 * sentence as written (`text`, found in the reply in code), its meaning in a few words (`gist`), and the model's own judgement against the
 * ledger's earlier questions — `repeats` the number of one that means the same (0: none does), `followUp` when it builds on that answer.
 */
export type AskedInReply = { text: string; gist: string; repeats: number; followUp: boolean };
/**
 * A fact as the rest of the app reads it. The model does not write `sourceRef` or `sourceQuote` any more (2026-10-19): it cites numbered
 * sentences (`refs` in `ONBOARDING_TURN_SCHEMA`) and `resolveOnboardingRefs` fills both in from the ledger, with the ids in `sentences`.
 */
export type SlotUpdate = {
  identityId: string; projectId: string; slot: string; value: string;
  status: "confirmed" | "inferred"; sourceRef: string; sourceQuote: string; sentences?: number[];
};
export type DetectedProject = { id: string; identityId: string; name: string; summary: string };
export type FlywheelCandidate = {
  fromIdentityId: string; toIdentityId: string; kind: (typeof RELATION_KINDS)[number];
  explanation: string; evidenceRefs: string[]; status: "inferred"; sentences?: number[];
};
export type TurnCoverage = { identityId: string; filled: string[]; missing: string[] };

/**
 * Where the interview is (decided 2026-10-08, reordered 2026-10-12): the person sets their lines first on a structured screen (identity
 * nouns, order, hard constraints); the interview then goes, a batch of independent questions at a time, in two parts. The front part —
 * `orientation` (read every file first, then the hard lines' rules and the weekly hours) and `lines` (a personal description and 3–12
 * attribute candidates for the long-term goal of each, and each line's current project with its deadline) — gathers the start standard
 * (`readyToStart`); the back part — where they stand, their compass, their energy, and each line's specifics — writes the portrait, in the
 * same interview. A line's own interview (`focusLine`) runs only `details` for that line. The portrait report is written afterwards by its own Skill.
 */
export const ONBOARDING_STAGES = ["narrative", "orientation", "lines", "situation", "compass", "energy", "details"] as const;
export type OnboardingStage = (typeof ONBOARDING_STAGES)[number];
/**
 * The ledger's partitions of an interview, listed per flow (2026-11-22: the order the interview goes in is the Skill's, not the code's —
 * crossline-onboarding/SKILL.md; the dialogue names the part a round is in with `mark_round`). The lists say which portrait sections a
 * flow has and which one an interview is filed under before its first round; nothing walks them in order. A session started before
 * 2026-10-31 keeps `v1`, so a section it never had is not closed as over. The flow is kept in the session's coverage (`coverage.flow`).
 */
export type InterviewFlow = "v1" | "v2";
export const INTERVIEW_FLOW_STAGES: Record<InterviewFlow, readonly OnboardingStage[]> = {
  v1: ["orientation", "lines", "situation", "compass", "energy", "details"],
  v2: ["narrative", "compass", "energy", "situation", "orientation", "lines", "details"]
};
export const flowOf = (coverage: unknown): InterviewFlow => (coverage as { flow?: unknown } | null | undefined)?.flow === "v2" ? "v2" : "v1";

export * from "./profile-hypotheses";
export * from "./profile-points";
/** A question the dialogue hands to a research thread (contract C): it needs the web, and the dialogue leaves it alone until it is done. */
export type ResearchRequest = { question: string; why: string; dimension: DimensionId };
export const RESEARCH_STATUSES = ["running", "asking", "done", "failed"] as const;
/** One research thread (contract C), kept in the setting `onboarding.research:<sessionId>`. */
export type ResearchThread = {
  id: string; question: string; why: string; dimension: DimensionId;
  status: (typeof RESEARCH_STATUSES)[number];
  threadId?: string;
  messages: Array<{ role: "agent" | "person"; text: string; at: string; sources?: Array<{ title: string; url: string }> }>;
  /**
   * How many of `messages` the Codex thread `threadId` has been sent (2026-11-29): a continued run sends only the person's messages after
   * these, since the thread already holds the rest; a new thread is sent them all.
   */
  sent?: number;
  ask?: string;
  conclusion?: string;
  sources?: Array<{ title: string; url: string }>;
  createdAt: string; updatedAt: string;
};
/** The facts that are about the person rather than one line (their compass, their energy) are filed under this id. */
export const PERSON_LINE = "person";

/**
 * The working portrait, rewritten in full every turn from everything said so far — the interviewer's synthesis, shown as such; facts with
 * quotes stay in `slotUpdates`. It is what the portrait report is built from.
 */
export type ProfileModel = {
  /** One sentence that sums the person up now, and the contradiction that matters most. */
  portrait: string; coreConflict: string;
  problem: string; gravity: string[]; designable: string[];
  /** A false premise they are stuck on, and the problem reframed. */
  reframes: Array<{ fallacy: string; reframe: string }>;
  workView: string; lifeView: string; consistency: string; trueNorth: string;
  /** Activities placed by skill and liking, and whether they charge or drain. */
  energyMap: Array<{ activity: string; skill: "high" | "low"; love: "high" | "low"; charge: "charge" | "drain" }>;
  flow: string[];
  /** What they say they want, and what their behaviour shows they protect. */
  says: string; does: string;
  /** An idea held long after it stopped working, and what they really want behind it. */
  anchor: string; realWant: string;
  allocation: string;
  /** Schwartz's ten values scored 0–100 from what was said (any subset so far), drawn as a radar while the compass stage runs. */
  values: Array<{ value: string; score: number }>;
  /**
   * The life story (`narrative`, flow v2; Savickas's Career Construction Interview and McAdams's life story): the theme their story keeps
   * returning to, who they admired growing up and for what, a saying they live by, the turns that changed their direction, and the next
   * chapter as they tell it. Empty on a portrait written before.
   */
  careerTheme: string; roleModels: string[]; motto: string; turningPoints: string[]; futureScript: string;
  /**
   * The hypothesis log, the career directions and a note per dimension (contract B, 2026-11-12): rewritten whole by every extraction run,
   * the interview's external memory and the side panel's data. Empty on a portrait written before.
   */
  hypotheses: Hypothesis[]; careers: CareerOption[]; dimensions: DimensionNote[];
  /** The points ledger (`profile-points.ts`, 2026-11-12): what is settled about the person; empty outside the points rules. */
  points: ProfilePoint[];
};
export const EMPTY_PROFILE_MODEL: ProfileModel = { portrait: "", coreConflict: "", problem: "", gravity: [], designable: [], reframes: [], workView: "",
  lifeView: "", consistency: "", trueNorth: "", energyMap: [], flow: [], says: "", does: "", anchor: "", realWant: "", allocation: "", values: [],
  careerTheme: "", roleModels: [], motto: "", turningPoints: [], futureScript: "", hypotheses: [], careers: [], dimensions: [], points: [] };
/**
 * For each line: a personal description from what was said, and 3–12 mutually independent attributes (`attributeCandidates`) the person
 * builds a long-term goal 「成为 A 的、B 的<身份>」 from — each cited to the reply or file it came from, labelled with its kind, and an
 * adjective or a short field qualifier rather than an action or an achievement (decided 2026-10-10; it replaced whole-sentence
 * `goalCandidates`, which the model filled by permuting the same few attributes; the wording rule is the owner's of 2026-10-19). An empty
 * list keeps the candidates already on record. `goalCandidates` is only ever on turns stored before.
 */
export type LineProfile = { lineId: string; description: string; attributeCandidates: AttributeCandidate[]; goalCandidates?: string[] };
/**
 * A change to a line's long-term goal the person asked for in so many words (「把目标改成…」), cited to that reply. Never applied by the
 * interview: it waits as a card the person adopts or dismisses.
 */
export type GoalEdit = { lineId: string; parts: Array<{ text: string; kind: AttributeKind }>; sourceRef: string };
/** A weekly pattern of available hours proposed from a hard-constraint line's rules; the person confirms it on the plan page. */
export type AvailabilityProposal = { windows: Array<{ days: number[]; start: string; end: string; energy: "low" | "medium" | "high" }>; why: string };

export type OnboardingTurn = {
  reply: string;
  questions: TurnQuestion[];
  slotUpdates: SlotUpdate[];
  projectsDetected: DetectedProject[];
  flywheelCandidates: FlywheelCandidate[];
  coverage: TurnCoverage[];
  /**
   * Every date a file that arrived in this turn states: class meetings, quizzes, homework, exams, deadlines. Read by the
   * same model that reads the file, in the same turn, and checked in code afterwards (`sanitizeDateExtraction`):
   * each date needs a verbatim quote that really contains the day, and the ones that do not are dropped.
   */
  fileDates?: DateExtraction;
  nextAction: "ask" | "ready_for_milestones";
  stage?: OnboardingStage;
  lineProfiles?: LineProfile[];
  goalEdits?: GoalEdit[];
  /** Filled once a hard-constraint line's rules are known (empty `windows` otherwise). */
  availability?: AvailabilityProposal;
  /** How the person said the system should work (`INTERVIEW_SETTING_KEYS`), each resting on one of their replies (`interview-settings.ts`). */
  settings?: Array<{ key: string; target: string; value: string; sourceRef: string; sourceQuote: string }>;
  profile?: ProfileModel;
  /**
   * The dialogue's observations of the round, as it writes them (2026-11-14, the owner: when several cards are ready in one round they
   * are answered one after another, not spread one a round): at most `INSIGHTS_PER_ROUND`, each dropped in code when its quotes do not
   * check out. Stored as `insight` (the first) and `moreInsights` (the rest), which is what the page and the ratings read.
   */
  insights?: TurnInsight[];
  /** The round's first observation as stored (and every round stored before 2026-11-14). */
  insight?: TurnInsight;
  /** The round's other observations as stored, rated under `<session>#<seq>.<n>` (n = 1, 2). */
  moreInsights?: TurnInsight[];
  /** The dialogue's own record of where the interview stands, handed back next round. */
  progress?: TurnProgress;
  /** The model marks the round that answers a disclosure of self-harm (the Skill's 安全); the app also reads the reply itself (`mentionsSelfHarm`). */
  safety?: boolean;
  /** A round stored between 2026-11-15 and 2026-11-22 proposed its next step here; no round writes it now (the reply asks its one question). */
  next?: string;
  /** The dialogue asks the app to put `LESSON_QUESTION` this round (2026-11-15): whether the person will talk about what a hard time taught them. */
  askLesson?: boolean;
  /** Questions the dialogue hands to research threads this round (contract C); the worker opens one thread per question. */
  research?: ResearchRequest[];
  /**
   * The app's own waiting questions (`openItems` in the round's input, by id) the dialogue puts to the person this round: shown as the
   * app wrote them, so a tap is read as the fact it settles (2026-11-14 audit: the app no longer adds them to a round by itself).
   */
  openItems?: string[];
  /**
   * The extraction's hypothesis log, career directions and dimension notes (contract B): only the items new or changed this run, merged
   * into the ones on record by id (`mergeProfileInsights`, 2026-11-12); a direction that no longer holds is named in `dropCareers`.
   */
  hypotheses?: Hypothesis[];
  careers?: CareerOption[];
  dimensions?: DimensionNote[];
  dropCareers?: string[];
  /** The points ledger's changes (the points rules): added, revised and retracted points, each resting on the person's words. */
  pointChanges?: PointChange[];
  /**
   * The instrument cards the app put beside the round's questions (`cardsFor`; flow v2, profile stages): never written by the model, so
   * their wording and keys stay the published items'.
   */
  cards?: ProfileCard[];
  /** The extraction's reading of card items the person answered in words instead of a tap (`ItemScore`). */
  itemScores?: ItemScore[];
  /** The dialogue's judgement of the checklist items this round (`ChecklistVerdict`), written to the ledger when the round ends. */
  checklist?: ChecklistVerdict[];
  /** The questions the round asks in its reply text, with their meaning and the model's same-or-new judgement (`AskedInReply`). */
  asked?: AskedInReply[];
};
/** One card item the extraction read off the person's words: 1–5 on the item's own scale (before reverse keying), how sure, and why. */
export type ItemScore = { itemId: string; score: number; confidence: number; sentences?: number[] };

/**
 * An observation (观察卡, contract A, 2026-11-12): an inference about the person that may judge, resting on at least one verbatim span of
 * their replies (`refs`, `reply-N` and the span), with outside data or literature when there is any (`external`, each with its URL), and
 * what would show it wrong (`falsifier`, shown under the card as 「如果……，这条就不准」). `checkInsight` keeps the card only when it
 * has a falsifier and every span is in its reply.
 */
/** Observation cards one round may carry: the ones ready together are answered one after another (2026-11-14). */
export const INSIGHTS_PER_ROUND = 3;
export type TurnInsight = {
  /**
   * The hypothesis it asks about (2026-11-12): one on record by id, or, written "" by the dialogue, a new one the app adds to the log
   * under the round's own id (`c<seq>`). Absent on a card from before.
   */
  hypothesisId?: string;
  dimension?: DimensionId;
  text: string;
  refs: Array<{ replyId: string; quote: string }>;
  external?: Array<{ text: string; url: string }>;
  falsifier: string;
  /** What the card adds that the stage's earlier cards did not, written once the stage has `STAGE_CARDS` (2026-11-15); "" otherwise. */
  why?: string;
};
/**
 * The interview's progress record (2026-10-19, the owner's decision): which part it is in, what of that part is clear and what is not,
 * whether this round's answers finished the part, and what to ask next. Written by the dialogue every round, kept by the app and handed
 * back at the start of the next round, so the stage is steered by the interview's own judgement and not re-derived from a long ledger.
 */
/** A domain line's checklist as the interview is given it (built by `domainGuides` in @crossline/identity-packs). */
export type DomainGuideContext = { lineId: string; label: string; domain: string; ask: string[]; slots: string[]; attributeHints: string[] };

export type TurnProgress = { part: OnboardingStage; covered: string[]; open: string[]; partDone: boolean; next: string;
  /** The tensions and patterns already said to the person, a few words each (2026-11-15: replay 15 said one tension nine times). */
  said?: string[] };

/**
 * What the dialogue is shown at the start of the interview (later turns only carry the new reply). The dialogue cites nothing, so it reads
 * the person's words and the files as they are; numbered sentences go only to the extraction (`OnboardingExtractContext`).
 */
export type OnboardingTurnContext = {
  /** The progress header, put first (apps/worker/src/onboarding-standing.ts): where the round stands in the whole interview. */
  standing?: string[];
  /** The checklist of the stage the round starts in (`stages/<stage>.md` beside the Skill), when the thread does not hold it yet. */
  stageGuide?: string;
  version: "crossline.onboarding.turn.v1";
  /** `YYYY-MM-DD` in the person's zone, so a date written without a year lands in the right one. */
  today?: string; timeZone?: string;
  /** The lower bound: `met` once every start item stands, else the start items still open (a line's own interview has none). */
  startStandard?: { met: boolean; missing: string[] };
  identities: Array<{ id: string; label: string }>;
  projects: Array<{ id: string; identityId: string; name: string; summary: string }>;
  facts: Array<{ identityId: string; projectId: string; slot: string; value: string; status: string }>;
  /** Each file's text, cut to the turn's reading budget. */
  sources: Array<{ id: string; fileName: string; kind: string; projectId: string; text: string }>;
  /** A line's own interview: only this line is asked about. Absent for the full interview. */
  focusLine?: { id: string; label: string; goal: string } | null;
  /** The person's lines as set on the opening screen: identity noun, order (null = parallel), hard constraint, chosen goals. */
  lines?: Array<{ id: string; label: string; rank: number | null; hard: boolean; goals: string[]; goalParts?: string[]; domain?: string }>;
  /** The domain lines' fixed checklists (健康 / 财富, docs/domain-lines.md): asked instead of improvised, recorded under fixed slots. */
  domainGuides?: DomainGuideContext[];
  /** The portrait so far and the stage reached, so a rebuilt thread carries on rather than starting over. */
  profile?: ProfileModel; stage?: OnboardingStage;
  /** The order this interview's stages run in (`INTERVIEW_FLOW_STAGES`); absent in a line's own interview, which runs `details` only. */
  stageOrder?: OnboardingStage[];
  /** The completion list's items still open (`interviewChecklist`): what the interview owes before it may say it is ready, and what waits on the person. */
  checklist?: Array<{ label: string; detail: string; owner: "interview" | "person"; start?: boolean }>;
  /**
   * The app's own questions still waiting (2026-11-14 audit): put to the person only when the dialogue names them in its `openItems`, as
   * the app wrote them. `start` marks one the start standard waits on.
   */
  openItems?: Array<{ id: string; text: string; start?: boolean }>;
  /** Hours spent in Codex and Claude Code per folder and when in the day (`agentHistoryLines`), when the person allowed it: habits, not a plan. */
  workHistory?: string[];
  /** The connected calendars' events in the next seven days (`calendarWeek`), when any calendar is connected: what the week already holds. */
  calendar?: Array<{ title: string; weekday: number; start: string; end: string; source: string }>;
  /**
   * No calendar is connected (the owner's request of 2026-11-28: the interview opens with the calendar, skippable, and mentions it again
   * where it would save questions): what to say once when the timetable or fixed commitments come up. Read by the dialogue alone.
   */
  noCalendar?: string;
  /**
   * The public quick test's result the person chose to bring in (`ASSESS_RESULT_SETTING`): their own 32-statement answer, corroboration only.
   * The portrait's four axes are still scored from the interview's own evidence and never copied from it.
   */
  publicAssessment?: { code: string; typeName: string; axes: Record<string, number>; takenAt: string; note: string };
  /** New files that did not fit this turn's reading budget; they come with the next turns. */
  sourcesWaiting?: number;
  /** Only when the conversation had to be rebuilt in a fresh thread: what was said before, oldest first. */
  history?: Array<{ id: string; role: "user" | "assistant"; text: string }>;
  /**
   * The ledger snapshot (`renderInterviewSnapshot`, 2026-11-25): the checklist with the model's last verdicts, every question asked so far
   * with its meaning and answer, and the days the person gave — rendered from the ledger each round, so it holds after a compaction.
   */
  snapshot?: string;
  /**
   * How the app changed the dialogue's previous round before the person saw it: the questions it took out and why, and the ones it put
   * beside them. The person answered what was shown, not what the thread holds.
   */
  lastRound?: { removed: Array<{ text: string; why: string }>; added: string[] };
  /** Earlier replies the background extraction has not recorded yet: `abstract` does not hold what they said; the thread does. */
  unrecorded?: string[];
  /** What the extraction read in earlier replies and could not record, each with why (「组会（周四）— no end time」): ask for it again. */
  notRecorded?: string[];
  /**
   * A hard time the person told of (2026-11-15): which reply, that its words are replaced, and whether the person was asked, and agreed,
   * to talk about what it taught them (`LessonConsent`). Absent when there was none.
   */
  disclosure?: string;
  /** The person's reply, as they wrote it. */
  reply: { id: string; text: string };
  /**
   * Facts the background extraction recorded since the dialogue last heard (「research/ece555 · deadline = 12 月中（确认）」): what the
   * ledger now holds, so the dialogue neither asks it again nor contradicts it. Later turns only; the first turn has `facts`.
   */
  recorded?: string[];
  /**
   * The short ledger (2026-10-19): the interview's own progress record from the last round (`progressLines`), what the ledger holds in at
   * most fifteen lines (`interviewAbstract`), and how the person rated the latest observations.
   */
  progress?: string[];
  abstract?: string[];
  observations?: string[];
  /**
   * Each line with no long-term goal yet, and whether the picker beside the conversation offers attribute candidates for it (「创作者：还没有
   * 候选定语」): the dialogue asks what the person wants to become on a line only while it offers none.
   */
  goalPicker?: string[];
  /**
   * Every weekly fixed arrangement on record, one line per weekday with its own time (`fixedScheduleLines`: 「周二 14:00–16:30 ECE 548」).
   * W-183: the abstract carried only how many there were, and the dialogue twice told the person their Tuesday 14:00 class was a morning one.
   */
  fixedSchedule?: string[];
  /**
   * The research threads of this interview (contract C): a topic whose thread is not `done` is left alone; a `done` one's conclusion is
   * used from this round on.
   */
  research?: Array<{ id: string; question: string; status: ResearchThread["status"]; conclusion?: string }>;
  /**
   * The points rules (2026-11-12): the hypothesis log as cards may ask about it (`hypothesisLogLines`: the open ones by id, and how the
   * person rated the others), and the points ledger (`pointLines`): what is settled, not to be asked again or contradicted.
   */
  hypothesisLog?: string[];
  /** The hypotheses the next card asks about, with the replies they rest on (`cardCandidates`); empty when none is ready. */
  cardFrom?: string[];
  points?: string[];
};

/**
 * What one extraction run is shown (2026-10-19): a fresh thread each time, so everything it needs is here — the replies and files not
 * yet extracted as numbered sentences, a short index of what the ledger already holds, and tools to read any earlier sentence
 * (`search_evidence`, `read_sentences`) instead of the whole conversation.
 */
export type OnboardingExtractContext = {
  version: "crossline.onboarding.extract.v1";
  /** Which fields this run writes (`EXTRACT_LANE_KEYS`); absent, all of them. */
  lane?: ExtractLaneName;
  /**
   * The points rules (2026-11-12): the portrait's sections are written only when their stage is over; until then what the replies settle
   * goes into the points ledger (`pointChanges`). `points` is the ledger as it stands, one line each. `split` asks for the sections on
   * record (written as paragraphs before the rules) to be split into points, each resting on the person's words.
   */
  rules?: "points";
  points?: string[];
  split?: ProfileSection[];
  today: string; timeZone: string;
  /**
   * The weekly hours on record (the last proposal), in minutes, so a run that sends `availability` again keeps what the new replies do
   * not change (2026-10-30: a run reading only the sleep-and-running reply rebuilt the hours from it and lost the weekend).
   */
  hours?: Array<{ days: number[]; startMinute: number; endMinute: number; energy: "low" | "medium" | "high" }>;
  lines: Array<{ id: string; label: string; hard: boolean; goals: string[]; domain?: string }>;
  /** The domain lines' fixed slots and goal adjectives, so their facts are recorded under the same names every time. */
  domainGuides?: DomainGuideContext[];
  projects: Array<{ id: string; identityId: string; name: string; summary: string }>;
  /** The ledger's facts, one line each (`identity/project · slot = value（确认|推断）`): what is already known, to update rather than repeat. */
  facts: string[];
  /** Each line's description and attribute candidates on record. */
  lineProfiles: Array<{ lineId: string; description: string; attributes: string[] }>;
  /**
   * Lines that have a description and no goal adopted but no attribute candidates yet: this run owes them candidates, drawn from everything
   * said about the line (looked up), or the person has nothing to compose a goal from and cannot start (2026-10-19 walkthrough).
   */
  candidatesWanted?: string[];
  /** The portrait so far; null for a line's own interview, which does not touch it. */
  profile: ProfileModel | null;
  /**
   * What this run owes the portrait besides keeping a section current when the new material bears on it: the deep sections whose stage
   * is over, to rewrite whole from everything said (looked up), and the synthesis, once all three are over. Null for a line's interview.
   */
  profileTask: { finalize: ProfileSection[]; synthesize: boolean } | null;
  stage: OnboardingStage;
  focusLine: { id: string; label: string } | null;
  /** The person's replies not yet extracted, oldest first, each with the questions it answers and its numbered sentences. */
  replies: Array<{ id: string; asked: string[]; sentences: string;
    /**
     * What the dialogue wrote just before this reply, which the person was answering (2026-11-28): a 「确认」 to an inference the reply put
     * in words settled nothing while the extraction saw only the cards' questions. Absent for a note and after a safety round.
     */
    said?: string }>;
  /** Files not yet extracted, as numbered sentences within the run's reading budget. */
  sources: Array<{ id: string; fileName: string; kind: string; projectId: string; sentences: string }>;
  /** Files that did not fit this run; the next run takes them. */
  sourcesWaiting?: number;
  /** Every file is being read again: dates it states replace the batch nobody answered. */
  reread: boolean;
  /** The person's ratings of the interview's observations (「准：…」/「不准：…」): what they said fits them, and what they said does not. */
  observations?: string[];
  /**
   * Card items the person answered in words instead of a tap: what each says and what its five points mean. The run scores each from the
   * replies (`itemScores`), or leaves it out when the words do not say.
   */
  scaleItems?: Array<{ id: string; text: string; anchors: readonly [string, string, string]; card: string }>;
  /** Conclusions of the interview's finished research threads (contract C), with their sources: outside data the hypotheses may rest on. */
  research?: Array<{ question: string; conclusion: string; sources: Array<{ title: string; url: string }> }>;
};

/** What the validator may check a citation against. Never sent to the model. */
export type KnownSources = {
  identities: string[];
  projectIds: string[];
  /** Every user reply so far, by id (`reply-N`), with the full text the quote must appear in. */
  replies: Record<string, string>;
  /** Every extracted document, by id (`src-N`). */
  sources: Record<string, string>;
  /** The numbered sentences the model was shown, by id: which reply or file each is in and where (`resolveOnboardingRefs`). */
  sentences?: Map<number, EvidenceSentence>;
  /**
   * How many attribute candidates each line already has on record (the extraction knows; absent counts as none). A list pruned below
   * `ATTRIBUTE_CANDIDATES_MIN` replaces the ones on record only when it is at least as long, so dropping bad items never empties a line
   * that had nothing and never shrinks one that had more (`keepCandidates`).
   */
  attributesOnRecord?: Record<string, number>;
  /** Each line's name, so a candidate that only repeats it is refused (`attributeShapeProblem`). */
  lineLabels?: Record<string, string>;
  /** The hypothesis ids on record: a career changed this run may rest on hypotheses the run did not rewrite. */
  hypothesesOnRecord?: string[];
  /** The research threads' source URLs: the only outside data a point may cite. Absent, any web URL. */
  researchUrls?: string[];
};
/** One citable sentence: the reply (`reply-N`) or file (`src-N`) it is in, and its offsets in that text. */
export type EvidenceSentence = { ref: string; start: number; end: number; text: string };

const text = (max: number, min = 1) => ({ type: "string", minLength: min, maxLength: max }) as const;
const slug = { type: "string", minLength: 1, maxLength: 80 } as const;
const object =(properties: Record<string, unknown>) =>
  ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
/** Sentence numbers (2026-10-19): the model points at what it was shown instead of copying it, and the system fills the words in. */
export const REFS = { type: "array", maxItems: 8, items: { type: "integer", minimum: 1 } } as const;
const pick = <K extends string>(fields: Record<string, unknown>, keys: readonly K[]) => Object.fromEntries(keys.map((key) => [key, fields[key]]));

/** Each field of the working portrait, as the schema of the whole portrait and of its sections both write it. */
const PROFILE_FIELD_SCHEMAS: Record<string, unknown> = {
  portrait: { type: "string", maxLength: 300 }, coreConflict: { type: "string", maxLength: 400 }, problem: { type: "string", maxLength: 600 },
  gravity: { type: "array", maxItems: 8, items: text(200) }, designable: { type: "array", maxItems: 8, items: text(200) },
  reframes: { type: "array", maxItems: 4, items: object({ fallacy: text(200), reframe: text(300) }) },
  workView: { type: "string", maxLength: 600 }, lifeView: { type: "string", maxLength: 600 }, consistency: { type: "string", maxLength: 600 }, trueNorth: { type: "string", maxLength: 300 },
  energyMap: { type: "array", maxItems: 12, items: object({ activity: text(80), skill: { type: "string", enum: ["high", "low"] }, love: { type: "string", enum: ["high", "low"] },
    charge: { type: "string", enum: ["charge", "drain"] } }) },
  flow: { type: "array", maxItems: 8, items: text(200) }, says: { type: "string", maxLength: 400 }, does: { type: "string", maxLength: 400 },
  anchor: { type: "string", maxLength: 400 }, realWant: { type: "string", maxLength: 400 }, allocation: { type: "string", maxLength: 600 },
  values: { type: "array", maxItems: 10, items: object({ value: { type: "string", enum: SCHWARTZ_VALUES.map((value) => value.name) }, score: { type: "integer", minimum: 0, maximum: 100 } }) },
  careerTheme: { type: "string", maxLength: 300 }, roleModels: { type: "array", maxItems: 4, items: text(200) }, motto: { type: "string", maxLength: 120 },
  turningPoints: { type: "array", maxItems: 6, items: text(200) }, futureScript: { type: "string", maxLength: 400 }
};

/**
 * The portrait in four sections (2026-10-19, P3 of the interview redesign). It used to be rewritten whole every round, so each round
 * re-worded what the person had already confirmed and spent output on fields nothing new bore on. Now the extraction writes a section only
 * when new material bears on it, rewrites a deep stage's section whole once that stage is over (`finalize`), and writes the synthesis only
 * once all three deep stages are over — it sums up what they found, so it waits for them.
 */
export const PROFILE_SECTIONS = ["narrative", "situation", "compass", "energy", "synthesis"] as const;
export type ProfileSection = (typeof PROFILE_SECTIONS)[number];
export const DEEP_SECTIONS = ["narrative", "situation", "compass", "energy"] as const;
/** The deep sections a flow writes: `v1` never ran `narrative`, so its synthesis does not wait for it. */
export const deepSectionsOf = (flow: InterviewFlow): Array<(typeof DEEP_SECTIONS)[number]> =>
  flow === "v2" ? [...DEEP_SECTIONS] : DEEP_SECTIONS.filter((section) => section !== "narrative");
export const SECTION_FIELDS: Record<ProfileSection, Array<keyof ProfileModel>> = {
  narrative: ["careerTheme", "roleModels", "motto", "turningPoints", "futureScript"],
  situation: ["problem", "gravity", "designable", "reframes"],
  compass: ["workView", "lifeView", "consistency", "trueNorth", "values"],
  energy: ["energyMap", "flow", "says", "does", "anchor", "realWant"],
  synthesis: ["portrait", "coreConflict", "allocation"]
};
/** One section as the extraction writes it: its fields whole, and the sentences it rests on (`refs` on the wire). */
export type SectionUpdate = Partial<ProfileModel> & { sentences?: number[] };
export type ProfileSections = Partial<Record<ProfileSection, SectionUpdate | null>>;
/** What the ledger keeps about each section (`PROFILE_SECTIONS_SETTING`): the sentences it rests on, whether its stage is over, when written. */
export const PROFILE_SECTIONS_SETTING = "profile.sections";
/** `emptyRuns`: runs asked to finalize this section that wrote nothing for it; it is final with nothing only after `SECTION_EMPTY_RUNS_MAX`. */
export type SectionRecord = { sentences: number[]; final: boolean; at: string; emptyRuns?: number };
/** Runs a section may come back empty when asked to finalize before it is closed as it stands (2026-10-19: one empty answer closed it for good). */
export const SECTION_EMPTY_RUNS_MAX = 2;
/** Whether a section is done: final with something it rests on, or closed after its empty runs. A record the old rule closed empty is open again. */
export const sectionClosed = (record: Pick<SectionRecord, "final" | "sentences" | "emptyRuns"> | undefined): boolean =>
  Boolean(record?.final && (record.sentences?.length || (record.emptyRuns ?? 0) >= SECTION_EMPTY_RUNS_MAX));

/** The portrait with the sections a run was allowed to write put in; every other field stays as it was. */
export function mergeProfileSections(profile: ProfileModel, sections: ProfileSections | undefined, allowed: ReadonlySet<ProfileSection>): ProfileModel {
  const next = { ...profile } as Record<string, unknown>;
  for (const section of PROFILE_SECTIONS) {
    const update = sections?.[section];
    if (!update || !allowed.has(section)) continue;
    for (const field of SECTION_FIELDS[section]) if (update[field] !== undefined) next[field] = update[field];
  }
  return withValues({ ...EMPTY_PROFILE_MODEL, ...(next as Partial<ProfileModel>) });
}

/**
 * The ids a turn may name, as enums made for that turn (2026-10-19): a line or project the model names is then one the schema itself
 * offers, instead of a string the validator refuses after the fact. Without them (`undefined`) a field is a plain slug, which is what
 * the exported schemas below carry for the conformance check and the strict-mode rules.
 */
export type TurnIds = { lines: string[]; projects?: string[] };
const enumOf = (values: string[], fallback: object) => values.length ? { type: "string", enum: [...new Set(values)] } : fallback;

/** Every field either layer of a turn may write, made once so the two schemas below never drift apart. */
function turnFields(ids?: TurnIds) {
  // A line the answer names (never "person"); a line or the person; what a question is about ("" for the person in general or across lines).
  const line = ids ? enumOf(ids.lines.filter((id) => id !== PERSON_LINE), slug) : slug;
  const lineOrPerson = ids ? enumOf([...ids.lines, PERSON_LINE], slug) : slug;
  const about = ids ? enumOf(["", PERSON_LINE, ...ids.lines], { type: "string", maxLength: 80 }) : { type: "string", maxLength: 80 };
  // A question may only be about a project on record; a fact may also name one the same answer detects.
  const askedProject = ids?.projects ? enumOf(["", ...ids.projects], { type: "string", maxLength: 80 }) : { type: "string", maxLength: 80 };
  return {
    reply: text(1500),
    questions: {
      // A batch of questions that do not depend on each other (decided 2026-10-08): answered one by one on screen and sent together. A question
      // whose answer depends on another's waits for the next turn.
      type: "array", maxItems: 5,
      items: object({
        id: slug, text: text(400), kind: { type: "string", enum: ["single", "multi", "free"] },
        options: {
          type: "array", maxItems: 14,
          // A short label; `detail` only when the label does not explain itself (2026-10-19: long option notes were half of what made a round tiring).
          items: object({ id: slug, label: text(120), detail: { type: "string", maxLength: 80 } })
        },
        allowOther: { type: "boolean" },
        // True when the question asks for a day: shown with words and a day picker, no options (the Skill's 日期 rules).
        date: { type: "boolean" },
        identityId: about, projectId: askedProject,
        // The ledger number of the question this one repeats (`questionLedger`), 0 when it is new.
        repeats: { type: "integer", minimum: 0 },
        // True when it builds on an answer already given: worded like that question, it is still not a repeat.
        followUp: { type: "boolean" },
        // A date question's subject in a few words, the same each time it is asked; "" for every other question.
        about: { type: "string", maxLength: 40 },
        // The question's meaning in a few words, kept in the ledger and compared by the model with the questions asked before.
        gist: { type: "string", maxLength: 80 }
      })
    },
    // The checklist items the round judged against the ledger snapshot: status and the verbatim spans it rests on (`ChecklistVerdict`).
    checklist: { type: "array", maxItems: 40, items: object({ id: { type: "string", maxLength: 120 }, status: { type: "string", enum: [...CHECKLIST_STATUSES] },
      basis: { type: "array", maxItems: 4, items: object({ ref: { type: "string", maxLength: 20 }, quote: { type: "string", maxLength: 80 } }) },
      note: { type: "string", maxLength: 160 } }) },
    // The questions the reply text asks, each with its meaning and the ledger number of an earlier one meaning the same (0: none).
    asked: { type: "array", maxItems: 3, items: object({ text: text(400), gist: text(80), repeats: { type: "integer", minimum: 0 }, followUp: { type: "boolean" } }) },
    slotUpdates: {
      type: "array", maxItems: 40,
      items: object({
        identityId: lineOrPerson, projectId: { type: "string", maxLength: 80 }, slot: slug, value: text(600),
        status: { type: "string", enum: ["confirmed", "inferred"] },
        // The numbered sentences the fact rests on; empty for an inference.
        refs: REFS
      })
    },
    projectsDetected: {
      type: "array", maxItems: 8,
      items: object({ id: slug, identityId: lineOrPerson, name: text(120), summary: { type: "string", maxLength: 500 } })
    },
    flywheelCandidates: {
      type: "array", maxItems: 12,
      items: object({
        fromIdentityId: lineOrPerson, toIdentityId: lineOrPerson, kind: { type: "string", enum: [...RELATION_KINDS] },
        explanation: text(500), refs: REFS,
        status: { type: "string", enum: ["inferred"] }
      })
    },
    coverage: {
      type: "array", maxItems: 8,
      items: object({
        identityId: lineOrPerson,
        filled: { type: "array", maxItems: 30, items: slug }, missing: { type: "array", maxItems: 30, items: slug }
      })
    },
    fileDates: DATE_EXTRACTION_SCHEMA,
    nextAction: { type: "string", enum: ["ask", "ready_for_milestones"] },
    // True for the round that answers a disclosure of self-harm (the Skill's 安全): no cards beside it, its reply ends at the help lines.
    safety: { type: "boolean" },
    // Whether the app should ask the lesson question this round.
    askLesson: { type: "boolean" },
    stage: { type: "string", enum: [...ONBOARDING_STAGES] },
    // The round's observation (contract A, 2026-11-12): an inference that may judge, resting on the person's verbatim words, with outside
    // data when there is any and what would show it wrong. `text` empty for none. Checked in code (`checkInsight`): a falsifier, and each
    // quote in the reply it names.
    insights: { type: "array", maxItems: INSIGHTS_PER_ROUND, items: object({ hypothesisId: { type: "string", maxLength: 12 }, dimension: DIMENSION_FIELD,
      text: { type: "string", maxLength: 400 },
      refs: { type: "array", maxItems: 4, items: object({ replyId: { type: "string", maxLength: 20 }, quote: { type: "string", maxLength: 40 } }) },
      external: { type: "array", maxItems: 3, items: object({ text: text(300), url: URL_FIELD }) },
      falsifier: { type: "string", maxLength: 200 },
      // What it adds that this stage's earlier cards did not: written once the stage has three cards, "" before.
      why: { type: "string", maxLength: 120 } }) },
    // Questions for research threads (contract C): what needs the web to answer, why it matters, the dimension it bears on.
    research: { type: "array", maxItems: 3, items: object({ question: text(300), why: text(300), dimension: DIMENSION_FIELD }) },
    // The app's own waiting questions put to the person this round, by the ids the round's `openItems` lists.
    openItems: { type: "array", maxItems: 5, items: { type: "string", maxLength: 80 } },
    // The hypothesis log, career directions and dimension notes (contract B): only what is new or changed this run, merged by id.
    hypotheses: { type: "array", maxItems: 40, items: HYPOTHESIS_ITEM_FIELD },
    careers: { type: "array", maxItems: 6, items: careerItemSchema(line) },
    dimensions: { type: "array", maxItems: 10, items: DIMENSION_NOTE_FIELD },
    // Career directions on record that no longer hold, by their `id` (or `role`).
    dropCareers: { type: "array", maxItems: 6, items: text(120) },
    // The points ledger's changes (the points rules): what the replies settle, each resting on sentence numbers.
    pointChanges: { type: "array", maxItems: 20, items: POINT_CHANGE_FIELD },
    // The interview's own progress record, rewritten every round and handed back at the start of the next (`TurnProgress`).
    progress: object({ part: { type: "string", enum: [...ONBOARDING_STAGES] }, covered: { type: "array", maxItems: 8, items: text(60) },
      open: { type: "array", maxItems: 8, items: text(60) }, partDone: { type: "boolean" }, next: text(160),
      said: { type: "array", maxItems: 8, items: text(40) } }),
    lineProfiles: { type: "array", maxItems: 8, items: object({ lineId: line, description: { type: "string", maxLength: 800 },
      attributeCandidates: { type: "array", maxItems: ATTRIBUTE_CANDIDATES_MAX,
        items: object({ text: text(ATTRIBUTE_MAX_LENGTH), kind: ATTRIBUTE_KIND_FIELD, refs: REFS }) } }) },
    goalEdits: { type: "array", maxItems: 8, items: object({ lineId: line,
      parts: { type: "array", maxItems: 12, items: object({ text: text(ATTRIBUTE_MAX_LENGTH), kind: ATTRIBUTE_KIND_FIELD }) }, refs: REFS }) },
    availability: object({ windows: { type: "array", maxItems: 14, items: object({ days: { type: "array", maxItems: 7, items: { type: "integer", minimum: 0, maximum: 6 } },
      startMinute: { type: "integer", minimum: 0, maximum: 1440 }, endMinute: { type: "integer", minimum: 0, maximum: 1440 },
      energy: { type: "string", enum: ["low", "medium", "high"] } }) }, why: { type: "string", maxLength: 400 } }),
    // Settings the person stated (2026-10-30): a catalog key, its target (an assistant category, else ""), the value as the catalog writes it.
    settings: { type: "array", maxItems: 12, items: object({ key: { type: "string", enum: [...INTERVIEW_SETTING_KEYS] }, target: { type: "string", maxLength: 40 },
      value: { type: "string", maxLength: 40 }, refs: REFS }) },
    // Card items answered in words (`scaleItems`): 1–5 on the item's own scale, confidence 0–1, the sentences it rests on.
    itemScores: { type: "array", maxItems: 20, items: object({ itemId: slug, score: { type: "integer", minimum: 1, maximum: 5 },
      confidence: { type: "number", minimum: 0, maximum: 1 }, refs: REFS }) },
    profile: object(PROFILE_FIELD_SCHEMAS),
    // The portrait by section (2026-10-19, P3): null leaves a section as it is; a section written is written whole, with the sentences it rests on.
    profileSections: object(Object.fromEntries(PROFILE_SECTIONS.map((section) => [section,
      { anyOf: [object({ ...pick(PROFILE_FIELD_SCHEMAS, SECTION_FIELDS[section]), refs: REFS }), { type: "null" }] }])))
  };
}

/**
 * The two layers of an interview turn (2026-10-19, P2 of the redesign). The person waits only for the **dialogue**: what was taken in,
 * and the next questions. The **extraction** — facts with their sentence numbers, projects, dates, line attributes, hours, the
 * portrait — is written by its own run in the background, so its repairs never hold the conversation up.
 */
export const DIALOGUE_KEYS = ["reply", "questions", "coverage", "nextAction", "stage", "insights", "progress", "research", "safety", "openItems", "askLesson",
  "checklist", "asked"] as const;
export const EXTRACT_KEYS = ["slotUpdates", "projectsDetected", "flywheelCandidates", "fileDates", "lineProfiles", "goalEdits", "availability", "settings", "profileSections", "itemScores",
  "hypotheses", "careers", "dimensions", "dropCareers", "pointChanges"] as const;
export const onboardingDialogueSchema = (ids?: TurnIds) => object(pick(turnFields(ids), DIALOGUE_KEYS));
/** The extraction's schema; `keys` narrows it to one lane's fields (`EXTRACT_LANE_KEYS`). */
export const onboardingExtractSchema = (ids?: TurnIds, keys: readonly (typeof EXTRACT_KEYS)[number][] = EXTRACT_KEYS) => object(pick(turnFields(ids), keys));
/**
 * The extraction's two lanes: fields that rest on each other go together, the rest run beside them. The ledger (facts, projects, dates,
 * line descriptions, hours, settings, card answers in words) is what the start standard and the next round wait for; the portrait (its
 * sections, the points, the links between lines, and the inference log: hypotheses, the careers that cite them, the dimensions) is
 * written by a run of its own. From 2026-11-12 the portrait was two lanes, sections and inferences, each rereading the same 60k-character
 * portrait for every reply; the owner merged them on 2026-11-28 (docs/token-economy.md §6), a third fewer extraction runs.
 */
export const EXTRACT_LANE_KEYS = {
  ledger: ["slotUpdates", "projectsDetected", "fileDates", "lineProfiles", "goalEdits", "availability", "settings", "itemScores"],
  portrait: ["profileSections", "flywheelCandidates", "pointChanges", "hypotheses", "careers", "dimensions", "dropCareers"]
} as const satisfies Record<string, readonly (typeof EXTRACT_KEYS)[number][]>;
export type ExtractLaneName = keyof typeof EXTRACT_LANE_KEYS;
export const ONBOARDING_DIALOGUE_SCHEMA = onboardingDialogueSchema();
export const ONBOARDING_EXTRACT_SCHEMA = onboardingExtractSchema();

/**
 * The lists of an extraction whose length is a real limit on what one reading records (the others are bounded by the lines or the
 * question): a model at the cap stops without a word, so what came after may be missing.
 */
export const LIMITED_LISTS: Record<string, string> = {
  slotUpdates: "事实", projectsDetected: "项目", flywheelCandidates: "主线之间的关系", settings: "设置", itemScores: "量表回答", // i18n-ignore: labels, translated where shown
  "availability.windows": "可用时段", "fileDates.dates": "日期", "fileDates.recurring": "每周安排", "fileDates.undated": "没写日期的项", // i18n-ignore
  "fileDates.questions": "关于日期的问题" // i18n-ignore
};
/**
 * Which `LIMITED_LISTS` an answer filled to the cap of its schema (W-228, 2026-11-05), with the cap: recorded as not recorded, so the
 * person and the next round are told that more may have been said than was kept, instead of the cap cutting it off silently.
 */
export function listsAtLimit(output: unknown, schema: unknown = ONBOARDING_EXTRACT_SCHEMA, prefix = ""): Array<{ path: string; max: number }> {
  const value = output as Record<string, unknown> | null | undefined;
  const properties = (schema as { properties?: Record<string, { type?: string; maxItems?: number }> }).properties;
  if (!value || typeof value !== "object" || !properties) return [];
  return Object.entries(properties).flatMap(([key, spec]) => {
    const path = `${prefix}${key}`, item = value[key];
    if (spec.type === "array") return LIMITED_LISTS[path] && Array.isArray(item) && spec.maxItems && item.length >= spec.maxItems ? [{ path, max: spec.maxItems }] : [];
    return spec.type === "object" ? listsAtLimit(item, spec, `${path}.`) : [];
  });
}
/** What the person waits for, and what is stored as the round. */
export type OnboardingDialogue = Pick<OnboardingTurn, "reply" | "questions" | "coverage" | "nextAction" | "stage" | "insights" | "progress" | "research" | "safety" | "openItems" | "askLesson"
  | "checklist" | "asked">;
/** What the background run writes to the ledger. */
export type OnboardingExtraction = Pick<OnboardingTurn, "slotUpdates" | "projectsDetected" | "flywheelCandidates" | "lineProfiles" | "goalEdits"
  | "availability" | "settings" | "hypotheses" | "careers" | "dimensions" | "dropCareers" | "pointChanges"> & { fileDates?: DateExtraction; profileSections?: ProfileSections; itemScores?: ItemScore[] };

const SLOT = /^[a-z][a-z0-9_]{1,39}$/;
const ID = /^[a-zA-Z0-9_-]{1,80}$/;
/** Collapses runs of whitespace so a quote survives a PDF line break or Word's paragraph spacing. */
const squash = (value: string) => value.replace(/\s+/g, " ").trim();
/** Letters and digits only, for comparing a quote with its source. */
const loose = (value: string) => value.replace(/[^\p{L}\p{N}]+/gu, "");

function reject(code: string, detail: string): never {
  const error = new Error(code);
  (error as Error & { detail?: string }).detail = detail.slice(0, 400);
  throw error;
}

// The refusals below are repair messages to the interview model, not interface text.
/* i18n-ignore-start */
export function validateOnboardingTurn(value: unknown, known: KnownSources): OnboardingTurn {
  return checkTurn(value, known, ATTRIBUTE_CANDIDATES_MIN);
}

/**
 * The turn's rules. `minimumCandidates` is how many attribute candidates a non-empty list must hold when the line has more on record:
 * three for a model's answer, one for a turn `keepOnboardingTurn` already pruned, whose short lists `keepCandidates` let through on purpose.
 */
function checkTurn(value: unknown, known: KnownSources, minimumCandidates: number): OnboardingTurn {
  const turn = value as OnboardingTurn | undefined;
  if (!turn || typeof turn.reply !== "string" || !Array.isArray(turn.questions) || !Array.isArray(turn.slotUpdates)
    || !Array.isArray(turn.projectsDetected) || !Array.isArray(turn.flywheelCandidates) || !Array.isArray(turn.coverage)
    || (turn.nextAction !== "ask" && turn.nextAction !== "ready_for_milestones")) {
    // Which part is wrong, so a repair has something to act on (a bare 「输出结构不符合要求」 was sent back three times in a row).
    const missing = !turn ? ["整个回答"] : [typeof turn.reply !== "string" ? "reply" : "", ...(["questions", "slotUpdates", "projectsDetected", "flywheelCandidates", "coverage"] as const)
      .filter((key) => !Array.isArray((turn as Record<string, unknown>)[key])), turn.nextAction !== "ask" && turn.nextAction !== "ready_for_milestones" ? "nextAction" : ""].filter(Boolean);
    reject("ONBOARDING_TURN_SCHEMA_INVALID", `输出结构不符合要求：${missing.join("、")} 缺失或类型不对（列表字段没有内容时写 []）。`);
  }
  const identities = new Set([...known.identities, PERSON_LINE]);
  const projectIds = new Set(known.projectIds);
  for (const project of turn.projectsDetected) {
    if (!ID.test(project.id)) reject("ONBOARDING_PROJECT_ID_INVALID", `项目 id「${project.id}」只能含字母、数字、下划线和连字符。`);
    if (!identities.has(project.identityId)) reject("ONBOARDING_IDENTITY_UNKNOWN", `项目「${project.name}」的主线「${project.identityId}」不存在。`);
    projectIds.add(project.id);
  }

  const citable = (ref: string) => ref in known.replies || ref in known.sources;
  const sourceText = (ref: string) => known.replies[ref] ?? known.sources[ref] ?? "";

  for (const update of turn.slotUpdates) {
    if (!identities.has(update.identityId)) reject("ONBOARDING_IDENTITY_UNKNOWN", `事实里的主线「${update.identityId}」不存在。`);
    if (update.projectId && !projectIds.has(update.projectId)) reject("ONBOARDING_PROJECT_UNKNOWN", `事实引用了不存在的项目「${update.projectId}」。`);
    if (!SLOT.test(update.slot)) reject("ONBOARDING_SLOT_INVALID", `槽位名「${update.slot}」只能是小写字母、数字和下划线。`);
    if (update.sourceRef === "inference") {
      // An inference is allowed to be exactly that, but it may not pass for something the person said.
      if (update.status !== "inferred") reject("ONBOARDING_INFERENCE_NOT_CONFIRMED", `「${update.slot}」是推断，不能标成 confirmed。`);
      continue;
    }
    if (!citable(update.sourceRef)) reject("ONBOARDING_UNKNOWN_SOURCE_REF", `事实「${update.slot}」引用了不存在的来源「${update.sourceRef}」。`);
    if (!update.sourceQuote.trim()) reject("ONBOARDING_QUOTE_REQUIRED", `事实「${update.slot}」需要一条来自 ${update.sourceRef} 的原文引用。`);
    // Words and numbers in order, not punctuation or markup: a model copying a bulleted line as 「阶段：只有用户自己在用。」 from
    // 「- 阶段：**只有用户自己在用**」 quoted the right words (a real run failed twice over exactly this, on a profile written in Markdown).
    if (!loose(sourceText(update.sourceRef)).includes(loose(update.sourceQuote)) || !loose(update.sourceQuote)) {
      reject("ONBOARDING_QUOTE_NOT_VERBATIM", `事实「${update.slot}」的引用不是 ${update.sourceRef} 的原文逐字内容：「${update.sourceQuote.slice(0, 60)}」`);
    }
  }

  for (const candidate of turn.flywheelCandidates) {
    if (!identities.has(candidate.fromIdentityId) || !identities.has(candidate.toIdentityId)) reject("ONBOARDING_IDENTITY_UNKNOWN", "飞轮候选里有不存在的主线。");
    if (candidate.fromIdentityId === candidate.toIdentityId) reject("ONBOARDING_RELATION_SELF_LOOP", "飞轮候选的两端不能是同一条主线。");
    for (const ref of candidate.evidenceRefs) {
      if (ref !== "inference" && !citable(ref)) reject("ONBOARDING_UNKNOWN_SOURCE_REF", `飞轮候选引用了不存在的来源「${ref}」。`);
    }
  }

  const questionIds = new Set<string>();
  for (const question of turn.questions) {
    if (questionIds.has(question.id)) reject("ONBOARDING_QUESTION_DUPLICATE", `问题 id「${question.id}」重复。`);
    questionIds.add(question.id);
    if (question.identityId && !identities.has(question.identityId)) reject("ONBOARDING_IDENTITY_UNKNOWN", `问题「${question.id}」的主线不存在。`);
    if (question.projectId && !projectIds.has(question.projectId)) reject("ONBOARDING_PROJECT_UNKNOWN", `问题「${question.id}」引用了不存在的项目。`);
    const optionIds = new Set(question.options.map((option) => option.id));
    if (optionIds.size !== question.options.length) reject("ONBOARDING_OPTION_DUPLICATE", `问题「${question.id}」的选项 id 有重复。`);
    if (question.kind !== "free" && question.options.length < 2) {
      reject("ONBOARDING_OPTIONS_REQUIRED", `问题「${question.id}」是选择题，至少要给 2 个候选；难以回忆的内容要多给候选。`);
    }
  }
  // A round no longer needs a question card (2026-11-22): its one main question is in the reply, in the model's own words.
  for (const line of turn.lineProfiles ?? []) {
    if (!identities.has(line.lineId) || line.lineId === PERSON_LINE) reject("ONBOARDING_IDENTITY_UNKNOWN", `主线描述里的主线「${line.lineId}」不存在。`);
    const problem = candidatesProblem(line.attributeCandidates ?? [], citable, minimumCandidates, known.lineLabels?.[line.lineId], known.attributesOnRecord?.[line.lineId] ?? 0);
    if (problem) reject(problem.code, `主线「${line.lineId}」的定语候选：${problem.detail}`);
  }
  for (const edit of turn.goalEdits ?? []) {
    if (!identities.has(edit.lineId) || edit.lineId === PERSON_LINE) reject("ONBOARDING_IDENTITY_UNKNOWN", `长期目标修改里的主线「${edit.lineId}」不存在。`);
    // Only what the person asked for in so many words: a change the interview thought of itself is not a change they asked for.
    if (!(edit.sourceRef in known.replies)) reject("ONBOARDING_GOAL_EDIT_UNASKED", `长期目标修改必须引用本人提出修改的那条回复（reply-N），「${edit.sourceRef}」不是。`);
    const texts = edit.parts.map((part) => cleanAttribute(part.text)).filter(Boolean);
    if (!texts.length) reject("ONBOARDING_GOAL_EDIT_EMPTY", `主线「${edit.lineId}」的长期目标修改没有任何定语。`);
    const duplicate = duplicateAttributes(texts)[0];
    if (duplicate) reject("ONBOARDING_ATTRIBUTE_DUPLICATE", `长期目标修改里「${duplicate[0]}」与「${duplicate[1]}」重复：去掉「的」和标点后一个包含另一个，只保留一个。`);
  }
  for (const window of turn.availability?.windows ?? []) if (!/^\d{2}:\d{2}$/.test(window.start) || !/^\d{2}:\d{2}$/.test(window.end) || window.end <= window.start)
    reject("ONBOARDING_AVAILABILITY_INVALID", `可用时段 ${window.start}–${window.end} 不合法：startMinute 和 endMinute 是从零点起的分钟数（0–1440），结束晚于开始。`);
  /* i18n-ignore-end */
  // A turn recorded before the portrait existed has none of it; every live answer carries all of it (strict schema).
  return { ...turn, stage: turn.stage ?? "details", questions: turn.questions.map((question) => ({ ...question, kind: questionKind(question) })),
    lineProfiles: (turn.lineProfiles ?? []).map((line) => ({ ...line, attributeCandidates: cleanCandidates(line.attributeCandidates ?? []) })),
    goalEdits: (turn.goalEdits ?? []).map((edit) => ({ ...edit, parts: edit.parts.map((part) => ({ text: cleanAttribute(part.text), kind: kindOf(part) })).filter((part) => part.text) })),
    availability: turn.availability ?? { windows: [], why: "" },
    profile: withValues({ ...EMPTY_PROFILE_MODEL, ...(turn.profile ?? {}) }),
    ...(Array.isArray(turn.research) ? { research: cleanResearch(turn.research) } : {}),
    ...(Array.isArray(turn.pointChanges) ? { pointChanges: cleanPointChanges(turn.pointChanges, known.researchUrls) } : {}),
    ...cleanProfileInsights(turn, known) };
}

const str = (value: unknown, max: number) => typeof value === "string" ? value.trim().slice(0, max) : "";

/**
 * The points ledger's changes as far as they are well formed: a known op and section, outside data only from the research threads
 * (`researchUrls`) when they are given. Whether each holds (a quote, a reason) is `applyPointChanges`'s to decide.
 */
function cleanPointChanges(list: unknown[], researchUrls?: string[]): PointChange[] {
  const allowed = researchUrls ? new Set(researchUrls.map((url) => url.trim())) : undefined;
  return list.flatMap((raw) => {
    const item = raw as Partial<PointChange> | null;
    if (!oneOf(POINT_OPS, item?.op) || !oneOf(POINT_SECTIONS, item?.section)) return [];
    return [{ op: item!.op!, id: str(item!.id, 12), section: item!.section!, text: str(item!.text, POINT_TEXT_MAX),
      quotes: (Array.isArray(item!.quotes) ? item!.quotes : []).filter((quote) => typeof quote?.ref === "string" && typeof quote.text === "string" && quote.text.trim()),
      external: (Array.isArray(item!.external) ? item!.external : []).filter((entry) => typeof entry?.text === "string" && isWebUrl(entry.url)
        && (!allowed || allowed.has(entry.url.trim()))).map((entry) => ({ text: entry.text.trim(), url: entry.url.trim() })),
      why: str(item!.why, 300),
      // D9 (2026-11-22): a note's dimension, 【自报】, literature and the note it contradicts; `applyPointChanges` checks them.
      ...(str(item!.dimension, 4) ? { dimension: str(item!.dimension, 4) } : {}), ...(item!.selfReported === true ? { selfReported: true } : {}),
      ...(Array.isArray(item!.literature) ? { literature: item!.literature.filter((entry): entry is string => typeof entry === "string") } : {}),
      ...(str(item!.contradicts, 12) ? { contradicts: str(item!.contradicts, 12) } : {}) }];
  });
}

/** The dialogue's research questions: each with a question and a known dimension, each question once. */
function cleanResearch(list: unknown[]): ResearchRequest[] {
  const seen = new Set<string>();
  return list.flatMap((raw) => {
    const item = raw as Partial<ResearchRequest> | null;
    const question = str(item?.question, 300);
    if (!question || !oneOf(DIMENSION_IDS, item?.dimension) || seen.has(loose(question))) return [];
    seen.add(loose(question));
    return [{ question, why: str(item?.why, 300), dimension: item!.dimension! }];
  });
}

/**
 * The extraction's hypotheses, careers and dimension notes, kept only as far as they are what they claim (contract B, 2026-11-12;
 * `cleanHypotheses`, `cleanCareers`): never a refusal, an item that does not hold is dropped and the rest kept, like the dates. A quote a
 * hypothesis rests on must be verbatim in the reply or file it names; a career's hypothesis ids are the ones this answer keeps.
 */
export function cleanProfileInsights(value: Partial<Pick<OnboardingTurn, "hypotheses" | "careers" | "dimensions" | "dropCareers">>,
  sources: Pick<KnownSources, "replies" | "sources" | "identities" | "hypothesesOnRecord">): Partial<Pick<OnboardingTurn, "hypotheses" | "careers" | "dimensions" | "dropCareers">> {
  const hypotheses = Array.isArray(value.hypotheses) ? cleanHypotheses(value.hypotheses, (ref) => sources.replies[ref] ?? sources.sources[ref]) : undefined;
  // A career may rest on hypotheses this run did not rewrite (the run writes only what changed).
  const hypothesisIds = new Set([...(hypotheses ?? []).map((item) => item.id), ...(sources.hypothesesOnRecord ?? [])]);
  const dropCareers = Array.isArray(value.dropCareers) ? [...new Set(value.dropCareers.map((role) => str(role, 120)).filter(Boolean))].slice(0, 6) : undefined;
  return {
    ...(hypotheses ? { hypotheses } : {}),
    ...(Array.isArray(value.careers) ? { careers: cleanCareers(value.careers, hypothesisIds,
      new Set(sources.identities.filter((id) => id !== PERSON_LINE))) } : {}),
    ...(Array.isArray(value.dimensions) ? { dimensions: cleanDimensionNotes(value.dimensions) } : {}),
    ...(dropCareers ? { dropCareers } : {})
  };
}

/**
 * The kind a question is shown as: what its writer said. It is no longer read off the wording (2026-11-14 audit: 「最想先推进哪一个」
 * became multi, 「哪天状态最好」 lost its options for a date box); a day question says so with `date`.
 */
export function questionKind(question: Pick<TurnQuestion, "kind">): TurnQuestion["kind"] {
  return question.kind;
}

/** Known values only, each once, scores clamped: a profile from before values existed has none. */
function withValues(profile: ProfileModel): ProfileModel {
  const names = new Set(SCHWARTZ_VALUES.map((value) => value.name as string));
  const seen = new Set<string>();
  const values = (Array.isArray(profile.values) ? profile.values : []).filter((item) => names.has(item.value) && !seen.has(item.value) && Boolean(seen.add(item.value)))
    .map((item) => ({ value: item.value, score: Math.max(0, Math.min(100, Math.round(Number(item.score) || 0))) }));
  return { ...profile, values };
}

const kindOf = (part: { text: string; kind?: string }): AttributeKind =>
  (ATTRIBUTE_KINDS as readonly string[]).includes(part.kind ?? "") ? part.kind as AttributeKind : guessKind(part.text);
const cleanCandidates = (list: AttributeCandidate[]) => list.map((item) => ({ text: cleanAttribute(item.text), kind: kindOf(item), sourceRef: item.sourceRef }))
  .filter((item) => item.text);

/** What every repair about a candidate's wording ends with: what an attribute is, and that fewer real ones beat made-up ones. */
/* i18n-ignore-start: a repair message to the model */
const ATTRIBUTE_HOW = "定语说的是本人想在这条线上成为什么样的人，按本人说过的话归纳，不必是原词：形容词或形容性短语（严谨、高产、独立、有影响力、值得信赖、受学生欢迎）或短的领域限定（器件物理方向）；"
  + "本人只说了要做什么、要拿到什么时，不要硬改成定语，去掉这一个，少给几个也可以。";
/* i18n-ignore-end */

/**
 * What is wrong with one line's attribute candidates, if anything: an empty list is allowed (it keeps the ones on record); otherwise
 * 3–12, or fewer when the line has no more than that on record (`onRecord`: a thin line gets its one or two real attributes, never
 * padding; the repair used to ask for three and invited made-up ones, docs/onboarding-agent-session.md C6), each cited to a reply or file, each one thing, none sentence-length or repeating the line's name (`attributeShapeProblem`;
 * whether it describes the person rather than an action is the Skill's, IR-187), and no two saying the same (after removing 「的」 and punctuation, one contains the other). The detail names
 * the offending attributes, all of them at once for wording, so one repair can fix them together.
 */
/* i18n-ignore-start: repair messages to the model */
function candidatesProblem(list: AttributeCandidate[], citable: (ref: string) => boolean, minimum = ATTRIBUTE_CANDIDATES_MIN, label?: string, onRecord = 0): { code: string; detail: string } | undefined {
  if (!list.length) return undefined;
  for (const item of list) {
    if (!citable(item.sourceRef)) return { code: "ONBOARDING_UNKNOWN_SOURCE_REF", detail: `「${item.text}」没有引用本轮给出的句子；每个定语在 refs 里写出它来自的句子编号。` };
    if (!cleanAttribute(item.text)) return { code: "ONBOARDING_ATTRIBUTE_EMPTY", detail: "有一个定语是空的。" };
    if (notAtomic(item.text)) return { code: "ONBOARDING_ATTRIBUTE_NOT_ATOMIC", detail: `「${item.text}」含有并列，一个定语只写一件事，拆成两个。` };
  }
  const wording = list.map((item) => attributeShapeProblem(item.text, label)).filter((problem): problem is string => Boolean(problem));
  if (wording.length) return { code: "ONBOARDING_ATTRIBUTE_NOT_DESCRIPTIVE", detail: `${wording.slice(0, 3).join("；")}。${ATTRIBUTE_HOW}` };
  const duplicate = duplicateAttributes(list.map((item) => cleanAttribute(item.text)))[0];
  if (duplicate) return { code: "ONBOARDING_ATTRIBUTE_DUPLICATE", detail: `「${duplicate[0]}」与「${duplicate[1]}」重复：去掉「的」和标点后一个包含另一个，只保留一个或改成互不重叠的两个。` };
  if ((list.length < minimum && list.length < onRecord) || list.length > ATTRIBUTE_CANDIDATES_MAX) {
    return { code: "ONBOARDING_ATTRIBUTES_COUNT", detail: list.length > ATTRIBUTE_CANDIDATES_MAX
      ? `最多 ${ATTRIBUTE_CANDIDATES_MAX} 个，现在是 ${list.length} 个，留下最有区别的 ${ATTRIBUTE_CANDIDATES_MAX} 个。`
      : `这条线已经记有 ${onRecord} 个定语，这次只写了 ${list.length} 个：写出完整的 ${ATTRIBUTE_CANDIDATES_MIN}–${ATTRIBUTE_CANDIDATES_MAX} 个，或写空数组保留已有的；不要为凑数补本人没说过的。` };
  }
  return undefined;
}
/* i18n-ignore-end */

/**
 * The candidates that pass on their own (cited, one thing, describing the person, not repeating an earlier one). Fewer than three left
 * replace the ones on record only when the line has no more than that on record (`onRecord`): a line with nothing gets the one or two
 * real attributes rather than none — an empty list there is what kept the start standard from standing (2026-10-19, W-71) — while a
 * line that already has a fuller list keeps it.
 */
function keepCandidates(list: AttributeCandidate[], citable: (ref: string) => boolean, onRecord = 0, label?: string): AttributeCandidate[] {
  const kept: AttributeCandidate[] = [];
  for (const item of list) {
    const text = cleanAttribute(item.text);
    if (!text || !citable(item.sourceRef) || notAtomic(text) || attributeShapeProblem(text, label) || duplicateAttributes([...kept.map((other) => other.text), text]).length) continue;
    kept.push({ text, kind: kindOf(item), sourceRef: item.sourceRef });
  }
  return kept.length >= ATTRIBUTE_CANDIDATES_MIN || (kept.length > 0 && kept.length >= onRecord) ? kept.slice(0, ATTRIBUTE_CANDIDATES_MAX) : [];
}

/**
 * When the repairs ran out on a turn whose trouble is one item — a fact with a malformed slot or a quote that is not verbatim, a
 * candidate or question naming a line that does not exist, a bad availability window — keeps the rest of the turn without those items
 * (a real run lost a whole turn, profile and line descriptions included, to one fact named 「指南针」). Returns undefined when what is
 * left still does not validate, so a turn that is wrong as a whole stays refused.
 */
/**
 * How many items `keepOnboardingTurn` left out of an answer: facts, questions, projects, feeds, goal edits, attribute candidates and
 * availability windows. The interview keeps a pruned turn at once when this is small (`ONBOARDING_KEEP_EARLY_MAX`) rather than asking
 * the model to rewrite the whole answer, which costs a full regeneration (2026-10-16: two repairs were two thirds of a 174 s turn).
 */
export function droppedOnboardingItems(original: unknown, kept: Partial<OnboardingTurn>): number {
  const turn = original as Partial<OnboardingTurn> | undefined;
  const count = (list: unknown) => Array.isArray(list) ? list.length : 0;
  const candidates = (lines: unknown) => Array.isArray(lines)
    ? lines.reduce((sum: number, line: { attributeCandidates?: unknown }) => sum + count(line?.attributeCandidates), 0) : 0;
  const lost = (key: "slotUpdates" | "questions" | "projectsDetected" | "flywheelCandidates" | "goalEdits") => Math.max(0, count(turn?.[key]) - count(kept[key]));
  return lost("slotUpdates") + lost("questions") + lost("projectsDetected") + lost("flywheelCandidates") + lost("goalEdits")
    + Math.max(0, candidates(turn?.lineProfiles) - candidates(kept.lineProfiles))
    + Math.max(0, count(turn?.availability?.windows) - count(kept.availability?.windows));
}
/**
 * What keeping a turn left out, one line each, for the record and for the interview's next round (W-228): a fact as 「slot：value」, a
 * project by its name, an availability window by its times. Only the ones a person said something for; questions are the dialogue's own.
 */
export function prunedOnboardingItems(original: unknown, kept: Partial<OnboardingTurn>): string[] {
  const turn = original as Partial<OnboardingTurn> | undefined;
  const list = <T>(value: T[] | undefined): T[] => Array.isArray(value) ? value : [];
  const factKey = (fact: { identityId?: string; slot?: string; value?: string }) => `${fact.identityId}|${fact.slot}|${fact.value}`;
  const keptFacts = new Set(list(kept.slotUpdates).map(factKey));
  const keptProjects = new Set(list(kept.projectsDetected).map((project) => project.id));
  const facts = list(turn?.slotUpdates).filter((fact) => fact?.status === "confirmed" && !keptFacts.has(factKey(fact)))
    .map((fact) => `${String(fact.slot)}：${String(fact.value).slice(0, 80)}`);
  const projects = list(turn?.projectsDetected).filter((project) => project && !keptProjects.has(project.id)).map((project) => String(project.name || project.id));
  const windows = Math.max(0, list(turn?.availability?.windows).length - list(kept.availability?.windows).length);
  return [...projects, ...facts, ...(windows ? [`availability × ${windows}`] : [])];
}
/** At most this many items are dropped from a turn to keep it without a repair. */
export const ONBOARDING_KEEP_EARLY_MAX = 2;

export function keepOnboardingTurn(value: unknown, known: KnownSources): OnboardingTurn | undefined {
  const turn = value as OnboardingTurn | undefined;
  if (!turn || !Array.isArray(turn.slotUpdates) || !Array.isArray(turn.questions) || !Array.isArray(turn.projectsDetected)) return undefined;
  const identities = new Set([...known.identities, PERSON_LINE]);
  const projects = turn.projectsDetected.filter((project) => ID.test(project.id) && identities.has(project.identityId));
  const projectIds = new Set([...known.projectIds, ...projects.map((project) => project.id)]);
  const sourceText = (ref: string) => known.replies[ref] ?? known.sources[ref];
  const factOk = (update: OnboardingTurn["slotUpdates"][number]) => identities.has(update.identityId) && (!update.projectId || projectIds.has(update.projectId))
    && SLOT.test(update.slot) && (update.sourceRef === "inference" ? update.status === "inferred"
      : sourceText(update.sourceRef) !== undefined && Boolean(loose(update.sourceQuote)) && loose(sourceText(update.sourceRef)!).includes(loose(update.sourceQuote)));
  const seen = new Set<string>();
  const questions = turn.questions.filter((question) => !seen.has(question.id) && Boolean(seen.add(question.id))
    && (!question.identityId || identities.has(question.identityId)) && (!question.projectId || projectIds.has(question.projectId))
    && new Set(question.options.map((option) => option.id)).size === question.options.length && (question.kind === "free" || question.options.length >= 2));
  const pruned: OnboardingTurn = { ...turn, projectsDetected: projects, slotUpdates: turn.slotUpdates.filter(factOk), questions,
    flywheelCandidates: (turn.flywheelCandidates ?? []).filter((candidate) => identities.has(candidate.fromIdentityId) && identities.has(candidate.toIdentityId)
      && candidate.fromIdentityId !== candidate.toIdentityId && candidate.evidenceRefs.every((ref) => ref === "inference" || sourceText(ref) !== undefined)),
    lineProfiles: (turn.lineProfiles ?? []).filter((line) => identities.has(line.lineId) && line.lineId !== PERSON_LINE)
      .map((line) => ({ ...line, attributeCandidates: keepCandidates(line.attributeCandidates ?? [], (ref) => sourceText(ref) !== undefined,
        known.attributesOnRecord?.[line.lineId] ?? 0, known.lineLabels?.[line.lineId]) })),
    goalEdits: (turn.goalEdits ?? []).filter((edit) => identities.has(edit.lineId) && edit.lineId !== PERSON_LINE && edit.sourceRef in known.replies
      && edit.parts.some((part) => cleanAttribute(part.text)) && !duplicateAttributes(edit.parts.map((part) => cleanAttribute(part.text)).filter(Boolean)).length),
    ...(turn.availability ? { availability: { ...turn.availability, windows: turn.availability.windows.filter((window) => /^\d{2}:\d{2}$/.test(window.start)
      && /^\d{2}:\d{2}$/.test(window.end) && window.end > window.start) } } : {}) };
  try { return checkTurn(pruned, known, 1); } catch { return undefined; }
}
