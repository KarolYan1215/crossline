import { DIMENSION_IDS, isWebUrl, levelOf, oneOf, type DimensionId, type Hypothesis } from "./profile-hypotheses";

/**
 * The points ledger (要点账本, the owner's decisions of 2026-11-12): what is settled about the person, as points rather than paragraphs.
 * The portrait's sections used to be rewritten as prose every run, so each run reworded what earlier runs said and the side panel showed a
 * different summary every round. Now an interview under these rules (`POINTS_RULES`) keeps:
 *
 * - points the person stated, each resting on their own words (a reply or a file, cited by sentence) and, where there is any, outside data
 *   from the research threads (a URL). A point may be a paragraph. One without a citation is not kept.
 * - points the person confirmed: an inference they rated 「准」 on its observation card, put here by code (no model call), with the card's
 *   quotes and sources; and the correction they wrote under 「部分对」, in their own words.
 *
 * Inferences stay in the hypothesis log until the person rates them. A stage's view in prose (the section's fields) is written once, when
 * the stage is over; the report is written from the points at the end.
 */
export const POINT_SECTIONS = ["narrative", "situation", "compass", "energy"] as const;
export type PointSection = (typeof POINT_SECTIONS)[number];
export const POINT_SOURCES = ["stated", "confirmed", "corrected"] as const;
export type PointSource = (typeof POINT_SOURCES)[number];
export const POINT_OPS = ["add", "revise", "retract"] as const;
/** The longest point: a few paragraphs, far beyond what one note needs (2026-11-30: prose is not capped to fit our layout). */
export const POINT_TEXT_MAX = 3200;

/**
 * The organizing layer's free notes (D9, 2026-11-22) refer to the 24 dimensions of the owner's personal-modeling method
 * (`references/outputs-and-dimensions.md`): `M1` … `M24`, labels in Chinese. A note names at most one; there is no cap on how many notes
 * a dimension holds, and the Skill rewrites a note when new evidence comes for it rather than adding a near copy.
 */
/* i18n-ignore-start: dimension names shown in the person's portrait are translated where they are shown */
export const PERSONAL_DIMENSIONS = [
  "基本背景与时间线", "能力与资产盘点", "人格", "动机与欲望结构", "价值观与价值排序", "认知风格与思维模式", "决策模式", "工作习惯与执行",
  "学习方式", "与 AI 的协作方式", "语言风格", "社交与关系", "情绪与压力调节", "专业兴趣与品味", "职业规划与路径", "创业与产品",
  "财务与资本观", "公众表达", "身份与合规约束", "生活方式、健康、消费与兴趣", "审美", "时间观与自我叙事", "优势与盲点", "未知与待补"
] as const;
/* i18n-ignore-end */
export const PERSONAL_DIMENSION_IDS = PERSONAL_DIMENSIONS.map((_, index) => `M${index + 1}`);
export const personalDimensionLabel = (id: string | undefined): string | undefined => {
  const index = /^M(\d{1,2})$/.exec(id ?? "")?.[1];
  return index ? PERSONAL_DIMENSIONS[Number(index) - 1] : undefined;
};

export type ProfilePoint = {
  id: string;
  section: PointSection;
  text: string;
  /** The personal-modeling dimension the note is about (`M1` … `M24`, D9); absent on a point written before 2026-11-22. */
  dimension?: string;
  /** The person corrected or stated this about themselves in so many words: shown 【自报】. */
  selfReported?: true;
  /** Literature the note rests on (author, year, title), beside or instead of the person's words: never a tap. */
  literature?: string[];
  /** A note this one contradicts: both are kept, each with its time (the log's `at`). */
  contradicts?: string;
  /** The person's words it rests on: a reply or file (`reply-N`, `src-N`) and the sentence, or a card's correction (`card:<session>#<seq>`). */
  quotes: Array<{ ref: string; text: string }>;
  /** Outside data from the research threads, each with its URL. */
  external: Array<{ text: string; url: string }>;
  source: PointSource;
  /** The hypothesis a confirmed or corrected point came from. */
  hypothesisId?: string;
  retracted?: boolean;
  /** Every change, oldest first: what the point said before it and why it changed. */
  log: Array<{ at: string; op: (typeof POINT_OPS)[number]; before: string; why: string }>;
};

/** One change a run asks for, after its sentence numbers are turned into quotes (`resolveOnboardingRefs`). */
export type PointChange = {
  op: (typeof POINT_OPS)[number];
  id: string;
  section: PointSection;
  text: string;
  quotes: Array<{ ref: string; text: string }>;
  external: Array<{ text: string; url: string }>;
  why: string;
  dimension?: string;
  selfReported?: boolean;
  literature?: string[];
  contradicts?: string;
};

/**
 * Which rules an interview runs under, kept in its session's coverage (`rules`). Only interviews started after 2026-11-12 (and the
 * accounts moved over on purpose) run under the points rules; one under way before keeps its paragraphs.
 */
export const POINTS_RULES = "points";
export const pointsRules = (coverage: unknown): boolean => (coverage as { rules?: unknown } | undefined)?.rules === POINTS_RULES;

const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
/** One change on the wire: sentence numbers in `refs`, outside data only from the research threads. */
export const POINT_CHANGE_FIELD = object({
  op: { type: "string", enum: [...POINT_OPS] }, id: { type: "string", maxLength: 12 }, section: { type: "string", enum: [...POINT_SECTIONS] },
  text: { type: "string", maxLength: POINT_TEXT_MAX }, refs: { type: "array", maxItems: 8, items: { type: "integer", minimum: 1 } },
  external: { type: "array", maxItems: 3, items: object({ text: { type: "string", minLength: 1, maxLength: 1200 }, url: { type: "string", minLength: 8, maxLength: 500 } }) },
  why: { type: "string", maxLength: 1200 },
  // D9 (2026-11-22): the personal-modeling dimension ("" for none), 【自报】, literature, and the note this one contradicts ("" for none).
  dimension: { type: "string", enum: ["", ...PERSONAL_DIMENSION_IDS] },
  selfReported: { type: "boolean" },
  literature: { type: "array", maxItems: 3, items: { type: "string", minLength: 4, maxLength: 1200 } },
  contradicts: { type: "string", maxLength: 12 }
});

const loose = (value: string) => value.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
const str = (value: unknown, max: number) => typeof value === "string" ? value.trim().slice(0, max) : "";
/** Words the model or the person wrote: kept whole, never cut mid-sentence. */
const prose = (value: unknown) => typeof value === "string" ? value.trim() : "";
const unique = <T>(items: T[], key: (item: T) => string) => [...new Map(items.map((item) => [key(item), item])).values()];

/**
 * A run's changes applied to the ledger, never a refusal: a change that does not hold is left out and counted. Added: a section, words and
 * at least one quote; the same words as a point on record are not added twice. Revised: a point the person stated (theirs to confirm or
 * correct are not the run's to reword), with new words, at least one quote and a reason; the old words go to its log. Retracted: a point
 * the person stated, with a reason. Ids are given here (`p<n>`), never taken from the model for a new point.
 */
export function applyPointChanges(points: ProfilePoint[], changes: PointChange[], at: string): { points: ProfilePoint[]; dropped: number } {
  const next = points.map((point) => ({ ...point }));
  let last = Math.max(0, ...points.map((point) => Number(/^p(\d+)$/.exec(point.id)?.[1] ?? 0)));
  let dropped = 0;
  for (const change of changes) {
    const text = prose(change.text), why = prose(change.why);
    const quotes = unique(change.quotes.filter((quote) => quote.ref && quote.text.trim()), (quote) => `${quote.ref}|${quote.text}`);
    const external = unique(change.external.filter((item) => item.text.trim() && isWebUrl(item.url)).map((item) => ({ text: item.text.trim(), url: item.url.trim() })), (item) => item.url);
    const target = next.find((point) => point.id === change.id && !point.retracted);
    // A note's basis (D9): the person's words, outside data, or literature — at least one. A tap is never one (`resolveOnboardingRefs`).
    const literature = unique((change.literature ?? []).map(prose).filter((item) => item.length >= 4), (item) => item).slice(0, 3);
    const based = quotes.length > 0 || literature.length > 0;
    const dimension = PERSONAL_DIMENSION_IDS.includes(change.dimension ?? "") ? change.dimension : undefined;
    const contradicts = next.some((point) => point.id === change.contradicts) ? change.contradicts : undefined;
    const extra = { ...(dimension ? { dimension } : {}), ...(change.selfReported ? { selfReported: true as const } : {}),
      ...(literature.length ? { literature } : {}), ...(contradicts ? { contradicts } : {}) };
    if (change.op === "add") {
      if (!text || !based || !oneOf(POINT_SECTIONS, change.section) || next.some((point) => !point.retracted && loose(point.text) === loose(text))) { dropped += 1; continue; }
      next.push({ id: `p${++last}`, section: change.section, text, quotes, external, source: "stated", ...extra, log: [{ at, op: "add", before: "", why }] });
    } else if (change.op === "revise") {
      if (!target || target.source !== "stated" || !text || !based || !why || loose(text) === loose(target.text)) { dropped += 1; continue; }
      target.log = [...target.log, { at, op: "revise", before: target.text, why }];
      target.text = text;
      target.quotes = unique([...target.quotes, ...quotes], (quote) => `${quote.ref}|${quote.text}`).slice(-12);
      target.external = unique([...target.external, ...external], (item) => item.url).slice(-6);
      if (dimension) target.dimension = dimension;
      if (change.selfReported) target.selfReported = true;
      if (literature.length) target.literature = unique([...(target.literature ?? []), ...literature], (item) => item).slice(-6);
    } else {
      if (!target || target.source !== "stated" || !why) { dropped += 1; continue; }
      target.retracted = true;
      target.log = [...target.log, { at, op: "retract", before: target.text, why }];
    }
  }
  return { points: next, dropped };
}

/** The section a card's point goes to: the stage it was asked in when that is one, else the one its dimension belongs to. */
export function pointSectionFor(stage: string | undefined, dimension: DimensionId | undefined): PointSection {
  if (oneOf(POINT_SECTIONS, stage)) return stage;
  const byDimension: Partial<Record<DimensionId, PointSection>> = { D8: "narrative", D4: "compass", D5: "compass", D6: "compass", D1: "energy", D2: "energy", D3: "energy", D7: "energy" };
  return (dimension && byDimension[dimension]) || "situation";
}

/** A card as the rating needs it. */
export type RatedCard = { text: string; refs: Array<{ replyId: string; quote: string }>; external?: Array<{ text: string; url: string }> };

/**
 * The person's rating of an observation card applied to the hypothesis it asks about (2026-11-12): 「准」 confirms it — the hypothesis is
 * supported and the card becomes a point marked confirmed, with its quotes and sources; 「不准」 refutes it, and it is never a point;
 * 「部分对」 leaves it open, and the person's correction becomes a point in their own words. Returns what to undo it with.
 */
/* i18n-ignore-start: the ledger's own log and the model-facing lines below are not interface text */
export function rateHypothesis(profile: { hypotheses: Hypothesis[]; points: ProfilePoint[] }, input: {
  hypothesisId: string; cardKey: string; verdict: "fits" | "off" | "partial"; correction?: string; card: RatedCard; section: PointSection; at: string;
}): { hypotheses: Hypothesis[]; points: ProfilePoint[]; pointId?: string; prior?: Pick<Hypothesis, "status" | "rated"> } {
  const index = profile.hypotheses.findIndex((item) => item.id === input.hypothesisId);
  if (index < 0) return { hypotheses: profile.hypotheses, points: profile.points };
  const old = profile.hypotheses[index]!;
  const last = Math.max(0, ...profile.points.map((point) => Number(/^p(\d+)$/.exec(point.id)?.[1] ?? 0)));
  const correction = prose(input.correction);
  const point: ProfilePoint | undefined = input.verdict === "fits" ? {
    id: `p${last + 1}`, section: input.section, text: prose(input.card.text),
    quotes: input.card.refs.map((ref) => ({ ref: ref.replyId, text: ref.quote })), external: (input.card.external ?? []).filter((item) => isWebUrl(item.url)),
    source: "confirmed", hypothesisId: old.id, log: [{ at: input.at, op: "add", before: "", why: "本人在观察卡上点了「准」" }]
  } : input.verdict === "partial" && correction ? {
    id: `p${last + 1}`, section: input.section, text: correction, quotes: [{ ref: `card:${input.cardKey}`, text: correction }], external: [],
    source: "corrected", hypothesisId: old.id, log: [{ at: input.at, op: "add", before: "", why: `本人对观察「${str(input.card.text, 80)}」的更正` }]
  } : undefined;
  const status = input.verdict === "fits" ? "supported" as const : input.verdict === "off" ? "refuted" as const : old.status;
  const hypotheses = [...profile.hypotheses];
  hypotheses[index] = { ...old, status, rated: input.verdict, cardKey: input.cardKey, ...(point ? { pointId: point.id } : {}) };
  if (!point) delete hypotheses[index]!.pointId;
  return { hypotheses, points: point ? [...profile.points, point] : profile.points, ...(point ? { pointId: point.id } : {}),
    prior: { status: old.status, ...(old.rated ? { rated: old.rated } : {}) } };
}

/**
 * The card's second question (2026-11-22): whether the person had thought of it before. Kept on the hypothesis as the depth measure — a
 * card rated 准 that they had already thought of told them nothing — and handed to the portrait narrative, never used as a verdict.
 */
export function markNovel(hypotheses: Hypothesis[], hypothesisId: string, novel: "new" | "known" | null): Hypothesis[] {
  return hypotheses.map((item) => {
    if (item.id !== hypothesisId) return item;
    const { novel: _old, ...rest } = item;
    return novel ? { ...rest, novel } : rest;
  });
}

/** A rating taken back: the point it made goes, and the hypothesis is as it was before. */
export function unrateHypothesis(profile: { hypotheses: Hypothesis[]; points: ProfilePoint[] }, input: {
  hypothesisId: string; pointId?: string; prior?: Pick<Hypothesis, "status" | "rated">;
}): { hypotheses: Hypothesis[]; points: ProfilePoint[] } {
  const hypotheses = profile.hypotheses.map((item) => {
    if (item.id !== input.hypothesisId) return item;
    const { rated: _rated, pointId: _pointId, cardKey: _cardKey, ...rest } = item;
    return { ...rest, status: input.prior?.status ?? (item.status === "refuted" || item.status === "supported" ? "open" : item.status),
      ...(input.prior?.rated ? { rated: input.prior.rated } : {}) };
  });
  return { hypotheses, points: input.pointId ? profile.points.filter((point) => point.id !== input.pointId) : profile.points };
}

/**
 * The hypothesis a card the dialogue wrote stands for when it named none on record (2026-11-12: every card is one hypothesis): its words,
 * its quotes as basis, its sources as outside basis, its falsifier, open until the person rates it.
 */
export function hypothesisFromCard(card: RatedCard & { falsifier: string }, id: string, dimension: DimensionId | undefined): Hypothesis {
  return { id, dimension: oneOf(DIMENSION_IDS, dimension) ? dimension : "D0", statement: prose(card.text),
    basis: [...card.refs.map((ref) => ({ kind: "quote" as const, text: ref.quote, ref: ref.replyId })),
      ...(card.external ?? []).filter((item) => isWebUrl(item.url)).map((item) => ({ kind: "external" as const, text: item.text, ref: item.url }))],
    falsifier: card.falsifier, alternative: "", status: "open" };
}

/**
 * What the dialogue is told of the hypothesis log each round (2026-11-12), so a card asks about one hypothesis and never one the person
 * already settled: the open ones (to pick from by id), and the ones they rated, with how.
 */
export function hypothesisLogLines(hypotheses: Hypothesis[], limit = 16): string[] {
  // The third level is the report's, never asked in the dialogue; the first is the person's own account (2026-11-22).
  const open = hypotheses.filter((item) => !item.cardKey && item.status !== "refuted" && levelOf(item) === 2).slice(-limit)
    .map((item) => `${item.id} [${item.dimension}] ${item.statement.slice(0, 120)}（待问）`);
  const rated = hypotheses.filter((item) => item.cardKey).slice(-limit).map((item) => `${item.id} ${item.statement.slice(0, 80)}（本人说${
    item.rated === "fits" ? "准，已记进要点" : item.rated === "off" ? "不准，不再提" : item.rated === "partial" ? "部分对，已记下更正" : "未答"}）`);
  return [...rated, ...open];
}

/**
 * The extraction's new hypotheses numbered `h<n>` after the highest on record, whatever it called them, with the careers' references
 * moved along. In the seventh replay (2026-11-13) the extraction saw a log of cards only (`c<seq>`) and went on numbering `c33`, `c35`…,
 * the ids the next cards would take.
 */
export function numberNewHypotheses<C extends { hypothesisIds?: string[] }>(onRecord: Hypothesis[], hypotheses: Hypothesis[], careers: C[] = []):
  { hypotheses: Hypothesis[]; careers: C[] } {
  const known = new Set(onRecord.map((item) => item.id));
  let next = Math.max(0, ...onRecord.map((item) => /^h(\d+)$/.exec(item.id)).map((match) => (match ? Number(match[1]) : 0))) + 1;
  const renamed = new Map<string, string>();
  for (const item of hypotheses) if (!known.has(item.id) && !renamed.has(item.id)) renamed.set(item.id, `h${next++}`);
  const as = (id: string) => renamed.get(id) ?? id;
  return { hypotheses: hypotheses.map((item) => ({ ...item, id: as(item.id) })),
    careers: careers.map((career) => (career.hypothesisIds ? { ...career, hypothesisIds: career.hypothesisIds.map(as) } : career)) };
}

/** Hypotheses offered to the cards each round (2026-11-14): up to `INSIGHTS_PER_ROUND` may go on cards together, one more to choose from. */
export const CARDS_OFFERED = 4;

/** The ids `cardCandidates` offers, in its order: a card naming one of them is drawn from the log. */
export const cardCandidateIds = (hypotheses: Hypothesis[], limit = 3): string[] => candidateRows(hypotheses, limit).map(({ item }) => item.id);

/** The person's replies a hypothesis rests on, each once, with the text it quotes from it. */
export const hypothesisReplies = (item: Hypothesis): Array<[string, string]> =>
  [...new Map(item.basis.filter((basis) => /^reply-\d+$/.test(basis.ref)).map((basis) => [basis.ref, basis.text])).entries()];

/**
 * What the next observation card asks about (2026-11-13, the owner: cards come from the log, not made up afresh each round): at most
 * `limit` hypotheses never put on a card and not refuted, with the replies they rest on. The dimension the cards have asked least comes
 * first, then the hypothesis with more replies behind it, then the older one. In the sixth replay every one of twelve cards was a new
 * inference, and none of the 25 the extraction kept was ever asked.
 *
 * `supported` counts as not yet asked (replay 13, 2026-11-14): the extraction marked 15 of 27 hypotheses supported on its own, only open
 * ones were offered, three were left, and nine rounds running had no card. The extraction finding a pattern well backed is exactly when
 * the person should see it. When fewer than `limit` rest on two replies (a card connects two), the extraction's uncertain ones fill the
 * rest: resting on one reply, with a competing explanation on record. Such a card puts both explanations to the person (the owner: 「没卡的时候
 * 分析层整理层发现问题或者不确定的地方也可以出卡提问」) and may cite that one reply (`checkInsight`'s `minReplies`).
 */
export function cardCandidates(hypotheses: Hypothesis[], limit = 3): string[] {
  return candidateRows(hypotheses, limit)
    // The competing explanation goes with it, so a card states the pattern and leaves the why open unless the replies settle it (replays
    // 10 and 11, 2026-11-14: all seven cards rated 「部分对」 had the pattern right and the cause wrong). It goes into the falsifier, not
    // onto the card's face: told to 「摆出另一种可能」, 28 of 34 cards in replay 16 ended on 「也可能只是……」 and read as hedging (2026-11-16).
    // One resting on a single reply is put to the person as a plain either-or question.
    .map(({ item, cited }) => `${item.id} [${item.dimension}] ${item.statement.slice(0, 120)}（依据 ${cited.slice(0, 3).map(([ref, text]) => `${ref}「${text.slice(0, 40)}」`).join("、")}）`
      + (cited.length < 2 ? `；待核实，只有一条回复：卡上直接问是哪一种——${item.statement.slice(0, 60)} / ${item.alternative.trim().slice(0, 60)}`
        : item.alternative.trim() ? `；另一种解释（写进 falsifier，不写上卡面）：${item.alternative.trim().slice(0, 80)}` : ""));
}

function candidateRows(hypotheses: Hypothesis[], limit: number) {
  // `cardKey` is set when a card is shown, answered or not (onboarding-session.ts), so a card left unanswered is not offered again.
  const asked = new Map<string, number>();
  for (const item of hypotheses) if (item.cardKey) asked.set(item.dimension, (asked.get(item.dimension) ?? 0) + 1);
  type Row = { item: Hypothesis; index: number; cited: Array<[string, string]> };
  const order = (a: Row, b: Row) => (asked.get(a.item.dimension) ?? 0) - (asked.get(b.item.dimension) ?? 0) || b.cited.length - a.cited.length || a.index - b.index;
  // Only the second level goes on a card (2026-11-22, docs/plans/portrait-depth-1122.md §一): the first says again what the person said,
  // the third runs against their own account and waits for the report, where it is rated after being read whole.
  const rows: Row[] = hypotheses.map((item, index) => ({ item, index, cited: hypothesisReplies(item) }))
    .filter(({ item }) => !item.cardKey && item.status !== "refuted" && levelOf(item) === 2);
  const backed = rows.filter((row) => row.cited.length >= 2).sort(order);
  const unsure = rows.filter((row) => row.cited.length === 1 && row.item.alternative.trim()).sort(order);
  return [...backed, ...unsure].slice(0, limit);
}

/** The ledger as the extraction and the dialogue are shown it: one line per point still standing. */
export function pointLines(points: ProfilePoint[]): string[] {
  const label: Record<PointSource, string> = { stated: "原话", confirmed: "本人确认", corrected: "本人更正" };
  // The dimension, 【自报】, the note it contradicts and when it was last written (D9): the layer rewrites a dimension's note, keeps both
  // sides of a contradiction with their times.
  return points.filter((point) => !point.retracted).map((point) => `${point.id} [${point.section}·${label[point.source]}${point.dimension ? `·${point.dimension} ${personalDimensionLabel(point.dimension)}` : ""}]`
    + `${point.selfReported ? "【自报】" : ""}${point.contradicts ? `（与 ${point.contradicts} 矛盾，记于 ${point.log.at(-1)?.at.slice(0, 10) ?? ""}）` : ""} ${point.text.slice(0, 200)}`);
}

/* i18n-ignore-end */

/** Points as stored: anything malformed reads as none. */
export function readPoints(raw: unknown): ProfilePoint[] {
  return Array.isArray(raw) ? raw.filter((point): point is ProfilePoint => Boolean(point) && typeof point === "object"
    && typeof (point as ProfilePoint).id === "string" && typeof (point as ProfilePoint).text === "string" && oneOf(POINT_SECTIONS, (point as ProfilePoint).section)) : [];
}
