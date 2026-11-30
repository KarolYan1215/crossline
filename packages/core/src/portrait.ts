import { CHARACTER_EXPRESSIONS, CHARACTER_POSES } from "./portrait-character";
import { WRITTEN_CLAIMS_SCHEMA, type WrittenClaim } from "./profile-report";
import { DIMENSION_FIELD, DIMENSION_IDS, HYPOTHESIS_ITEM_FIELD, careerItemSchema, cleanCareers, cleanHypotheses, oneOf, type CareerOption, type DimensionId,
  type Hypothesis } from "./profile-hypotheses";

/**
 * Fixed dimensions (decided 2026-10-12) so two people's portraits can be compared: Schwartz's ten basic values in their circular order
 * (also the radar's drawing order), six energy categories every activity is filed under, and five say–do dimensions whose "does" side
 * is computed from the ledger (`sayDoReadings`), never written by the model.
 */
export const SCHWARTZ_VALUES = [
  { name: "自主", means: "独立思考与选择" },
  { name: "刺激", means: "新奇与挑战" },
  { name: "享乐", means: "愉悦与享受" },
  { name: "成就", means: "按社会标准证明能力" },
  { name: "权力", means: "地位与对资源的支配" },
  { name: "安全", means: "稳定与秩序" },
  { name: "遵从", means: "克制、不违背规范" },
  { name: "传统", means: "尊重文化与宗教习俗" },
  { name: "仁慈", means: "关心身边的人" },
  { name: "普世", means: "理解、宽容与保护所有人和自然" }
] as const;
export const ENERGY_CATEGORIES = ["深度工作", "学习输入", "创造产出", "沟通协作", "行政事务", "休息恢复"] as const;
export type SayDoId = "plan" | "on_time" | "follow_through" | "acceptance" | "waiting";
export const SAY_DO_DIMENSIONS = [
  { id: "plan", label: "按计划投入" },
  { id: "on_time", label: "按时完成" },
  { id: "follow_through", label: "收尾" },
  { id: "acceptance", label: "外部验收" },
  { id: "waiting", label: "回应等待" }
] as const satisfies ReadonlyArray<{ id: SayDoId; label: string }>;
/**
 * Stored beside each report; a report below this is rewritten once. 3 → 4 (2026-10-17): the type moved from the first version's four axes
 * (scope/basis/output/rhythm) to the four research dimensions in `TYPE_AXES`. 4 → 5 (2026-10-24): the AI-era dimensions
 * (collab/purpose/build/lines) replaced the multi-line ones (concentration/orientation/boundary/pacing). 5 → 6 (2026-10-31): `claims`, the
 * report by section (docs/profile-and-agent-kit.md §五).
 */
export const PORTRAIT_SCHEMA_VERSION = 6;
/**
 * The portrait report written when the interview ends (decided 2026-10-08), by Skill `crossline-portrait:report`, as structured data so the
 * page can draw it: the first half is the person's portrait and insight, meant to be shared (cover, the real problem, compass and energy,
 * the lines as a flywheel with their long-term goals, the say–do gap and the anchor); the second half is specific guidance, kept private
 * (insights with advice, and what the app does next). `sensitive` lists spans to hide in the shared version (names, institutions, course
 * codes, amounts).
 */
export type PortraitReport = {
  /** `tagline`: who they are now in one line (≤ 40 characters) — under the type name on the share card. `archetype` only on older reports. */
  cover: { portrait: string; coreConflict: string; keywords: string[]; archetype?: string; tagline?: string; coreWord?: string };
  problem: { statement: string; gravity: string[]; designable: string[]; reframes: Array<{ fallacy: string; reframe: string }> };
  /**
   * `values`: Schwartz's ten values (`SCHWARTZ_VALUES`), drawn as a radar; older reports carry free names. Since 2026-11-27 `score` is the
   * person's TwIVI score, filled in by the app (`withScaleValues`), null when the scale did not measure it; the writer gives `evidence` only.
   */
  compass: { workView: string; lifeView: string; consistency: string; trueNorth: string; values?: Array<{ name: string; score: number | null; evidence: string }> };
  /** `skillScore`/`loveScore` 0–100 place an activity on the energy plane, null when nothing said places it; `skill`/`love` are the same reading as high or low. */
  energy: { summary: string; map: Array<{ activity: string; skill: "high" | "low"; love: "high" | "low"; charge: "charge" | "drain"; skillScore?: number | null; loveScore?: number | null; category?: string }>; flow: string[] };
  /** `share` — of their attention now; `targetShare` — what the portrait suggests; percentages, null when the person gave nothing to set them by. */
  lines: { allocation: string; items: Array<{ lineId: string; description: string; goals: string[]; feeds: Array<{ toLineId: string; how: string }>; share?: number | null; targetShare?: number | null }> };
  /**
   * `pairs`: the five `SAY_DO_DIMENSIONS`, each with how much the person says it matters (0–100, null when the interview did not cover it);
   * what they do is computed from the ledger. `does` is only on older reports and is no longer drawn.
   */
  gap: { says: string; does: string; reading: string; anchor: string; realWant: string; reframe: string; pairs?: Array<{ dimension: string; says: number | null; evidence?: string; does?: number }> };
  /** `impact`/`effort` 1–5 place each piece of advice on the matrix. */
  insights: Array<{ insight: string; advice: string; solves: string; priority: "high" | "medium" | "low"; impact?: number; effort?: number }>;
  /**
   * Where the person stands on each typing axis (`TYPE_AXES`, 0 = left pole, 100 = right pole), with the evidence for each: read into
   * their four-letter type by `portraitType`; the names are fixed in code, not written here. `summary` (schema 3, 2026-10-14): one paragraph
   * to the person — strengths and costs of how they work now, on balance positive — that the page ends with 「你是 <code> <name>。」.
   */
  type?: { collab: number; purpose: number; build: number; lines: number;
    evidence: { collab: string; purpose: string; build: string; lines: string }; summary?: string };
  /**
   * What varies in their cartoon figure (`CHARACTER_STANDARD` fixes the rest): outfit, up to three props, a pose and an expression, and
   * `appearance` — how the person says they look (gender presentation, hair, the clothes they wear), only from their own words, "" when
   * they said nothing. Older reports have no `appearance`.
   */
  character?: { outfit: string; props: string[]; pose: string; expression: string; appearance?: string };
  /** Schema 6 (2026-10-31): what the report says, by section, each with its own words to rest on (`resolveWrittenClaims` keeps the traceable). */
  claims?: WrittenClaim[];
  /**
   * The interview redesign (2026-11-12, contract B): the hypotheses the report rests on, as the interview's log keeps them (the person's
   * 准/不准 copied from it by code); the case formulation over D0–D9 the report closes on — per dimension what was found and on which
   * hypotheses, what drives and what holds the person back, the loops that keep the present going with where each can be broken, and
   * their resources; and career directions, each with the job ads' requirement matrix against their evidence, the gaps, and a trial.
   * Absent on a report written before.
   */
  hypotheses?: Hypothesis[];
  formulation?: PortraitFormulation;
  careers?: CareerOption[];
  sensitive: string[];
};

/** The case formulation (5P rewritten as drive, obstacles, maintaining loops and resources), with what each dimension found. */
export type PortraitFormulation = {
  dimensions: Array<{ id: DimensionId; summary: string; hypothesisIds: string[] }>;
  drivers: string[]; obstacles: string[];
  loops: Array<{ loop: string; leverage: string }>;
  resources: string[];
};

const text = (max: number) => ({ type: "string", minLength: 0, maxLength: max }) as const;
const list = (max: number, length: number) => ({ type: "array", maxItems: max, items: { type: "string", minLength: 1, maxLength: length } }) as const;
const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });

const score = (min: number, max: number) => ({ type: "integer", minimum: min, maximum: max }) as const;
/** A number only evidence can give (2026-11-27): null when the person, the files or the scale did not give it. */
const evidenced = (min: number, max: number) => ({ anyOf: [score(min, max), { type: "null" }] }) as const;
const GAP = object({ says: text(1200), does: text(1200), reading: text(1600), anchor: text(1200), realWant: text(1200), reframe: text(1200),
  pairs: { type: "array", maxItems: 5, items: object({ dimension: { type: "string", enum: SAY_DO_DIMENSIONS.map((dimension) => dimension.label) }, says: evidenced(0, 100), evidence: text(80) }) } });
export const PORTRAIT_SCHEMA = object({
  cover: object({ portrait: text(800), coreConflict: text(1200), keywords: list(6, 12), tagline: text(40), coreWord: text(6) }),
  problem: object({ statement: text(2000), gravity: list(6, 800), designable: list(6, 800),
    reframes: { type: "array", maxItems: 4, items: object({ fallacy: text(800), reframe: text(1200) }) } }),
  compass: object({ workView: text(2000), lifeView: text(2000), consistency: text(2000), trueNorth: text(800),
    values: { type: "array", maxItems: 10, items: object({ name: { type: "string", enum: SCHWARTZ_VALUES.map((value) => value.name) }, score: evidenced(0, 100), evidence: text(80) }) } }),
  energy: object({ summary: text(1600), flow: list(6, 800), map: { type: "array", maxItems: 12, items: object({ activity: text(60),
    skill: { type: "string", enum: ["high", "low"] }, love: { type: "string", enum: ["high", "low"] }, charge: { type: "string", enum: ["charge", "drain"] },
    skillScore: evidenced(0, 100), loveScore: evidenced(0, 100), category: { type: "string", enum: [...ENERGY_CATEGORIES] } }) } }),
  lines: object({ allocation: text(2000), items: { type: "array", maxItems: 8, items: object({ lineId: text(60), description: text(2000), goals: list(6, 120),
    feeds: { type: "array", maxItems: 6, items: object({ toLineId: text(60), how: text(800) }) }, share: evidenced(0, 100), targetShare: evidenced(0, 100) }) } }),
  gap: GAP,
  insights: { type: "array", maxItems: 6, items: object({ insight: text(1200), advice: text(1600), solves: text(800), priority: { type: "string", enum: ["high", "medium", "low"] },
    impact: score(1, 5), effort: score(1, 5) }) },
  // No `type` since 2026-11-22 (docs/plans/portrait-depth-1122.md D12): a label from four scores read as the verdict on a person; reports
  // written before keep theirs and the page still draws it.
  character: object({ outfit: text(80), props: list(3, 40), pose: { type: "string", enum: [...CHARACTER_POSES] }, expression: { type: "string", enum: [...CHARACTER_EXPRESSIONS] },
    appearance: text(160) }),
  claims: WRITTEN_CLAIMS_SCHEMA,
  hypotheses: { type: "array", maxItems: 24, items: HYPOTHESIS_ITEM_FIELD },
  formulation: object({
    dimensions: { type: "array", maxItems: 10, items: object({ id: DIMENSION_FIELD, summary: text(1600), hypothesisIds: { type: "array", maxItems: 8, items: text(12) } }) },
    drivers: list(6, 800), obstacles: list(6, 800),
    loops: { type: "array", maxItems: 4, items: object({ loop: text(1200), leverage: text(1200) }) },
    resources: list(6, 800) }),
  careers: { type: "array", maxItems: 5, items: careerItemSchema(text(60)) },
  sensitive: list(30, 60)
});

/** The monthly say–do rewrite answers this alone: the rest of the report stays as it was. */
export const PORTRAIT_GAP_SCHEMA = object({ gap: GAP });

const refuse = (code: string, detail: string) => Object.assign(new Error(code), { detail });

/** Puts named items in the fixed order; unless lenient, refuses a set that misses or repeats one (the detail names which). */
function inFixedOrder<T>(items: T[] | undefined, names: readonly string[], nameOf: (item: T) => string, code: string, lenient: boolean): T[] | undefined {
  if (!items) return items;
  const seen = items.map(nameOf);
  const repeated = seen.filter((name, index) => seen.indexOf(name) !== index);
  const missing = names.filter((name) => !seen.includes(name));
  if (!lenient && (repeated.length || missing.length)) {
    // i18n-ignore: a repair message to the model
    throw refuse(code, [missing.length ? `缺少：${missing.join("、")}` : "", repeated.length ? `重复：${[...new Set(repeated)].join("、")}` : ""].filter(Boolean).join("；") + `；需恰好一次：${names.join("、")}`);
  }
  const rank = (item: T) => { const index = names.indexOf(nameOf(item)); return index < 0 ? names.length : index; };
  return [...items].sort((a, b) => rank(a) - rank(b));
}

/**
 * Keeps what can be drawn: lines and their feeds must be the person's lines; sensitive spans must occur in the text they would hide;
 * values and say–do pairs, when present, are the fixed sets in their fixed order. `lenient` only orders them — the answer kept once
 * repairs have run out, which the page then draws without the radar. Hypotheses, the formulation and careers are never refused, only
 * kept as far as they hold (`cleanHypotheses`, `cleanCareers`): a quote checked against `replies` (by `reply-N`) when given, outside data
 * and job ads only with a web URL, the person's 准/不准 from `ratedOf`, never from the model.
 */
export function validatePortrait(value: unknown, lineIds: string[],
  options: { lenient?: boolean; replies?: Record<string, string>; ratedOf?: (id: string) => Hypothesis["rated"] } = {}): PortraitReport {
  const report = value as PortraitReport | undefined;
  if (!report?.cover || !report.problem || !report.compass || !report.energy || !report.lines || !report.gap || !Array.isArray(report.insights)) throw new Error("PORTRAIT_SCHEMA_INVALID");
  if (!report.cover.portrait.trim()) throw new Error("PORTRAIT_EMPTY");
  const known = new Set(lineIds);
  // An item about a line that is not on record is left out, not the whole report: two failed repairs used to fail the portrait (2026-11-14
  // audit). The rest of the report stands on its own.
  const onRecord = report.lines.items.filter((item) => known.has(item.lineId));
  const lenient = options.lenient ?? false;
  const values = inFixedOrder(report.compass.values, SCHWARTZ_VALUES.map((item) => item.name), (item) => item.name, "PORTRAIT_VALUES_INCOMPLETE", lenient);
  const pairs = inFixedOrder(report.gap.pairs, SAY_DO_DIMENSIONS.map((item) => item.label), (item) => item.dimension, "PORTRAIT_SAY_DO_INCOMPLETE", lenient);
  const items = onRecord.map((item) => ({ ...item, feeds: item.feeds.filter((feed) => known.has(feed.toLineId) && feed.toLineId !== item.lineId) }));
  // Shares are kept as written (2026-11-27): scaling a set to 100 put numbers in the report nobody gave; a null share stays null.
  const replies = options.replies;
  const hypotheses = Array.isArray(report.hypotheses) ? cleanHypotheses(report.hypotheses, replies ? (ref) => replies[ref] : undefined, options.ratedOf) : undefined;
  const hypothesisIds = new Set((hypotheses ?? []).map((item) => item.id));
  const careers = Array.isArray(report.careers) ? cleanCareers(report.careers, hypothesisIds, known) : undefined;
  const formulation = report.formulation && typeof report.formulation === "object" ? cleanFormulation(report.formulation, hypothesisIds) : undefined;
  const body = JSON.stringify({ ...report, sensitive: [] });
  return { ...report, compass: { ...report.compass, ...(values ? { values } : {}) }, gap: { ...report.gap, ...(pairs ? { pairs } : {}) },
    lines: { ...report.lines, items }, ...(hypotheses ? { hypotheses } : {}), ...(careers ? { careers } : {}), ...(formulation ? { formulation } : {}),
    sensitive: [...new Set(report.sensitive.map((span) => span.trim()).filter((span) => span.length >= 2 && body.includes(span)))] };
}

/** The formulation's dimensions known, each once and in order, citing only hypotheses the report keeps; its lists only non-empty strings. */
function cleanFormulation(raw: PortraitFormulation, hypothesisIds: ReadonlySet<string>): PortraitFormulation {
  const strings = (list: unknown) => Array.isArray(list) ? list.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim()) : [];
  const byId = new Map<DimensionId, PortraitFormulation["dimensions"][number]>();
  for (const item of Array.isArray(raw.dimensions) ? raw.dimensions : []) {
    if (oneOf(DIMENSION_IDS, item?.id) && !byId.has(item.id) && typeof item.summary === "string" && item.summary.trim())
      byId.set(item.id, { id: item.id, summary: item.summary.trim(), hypothesisIds: strings(item.hypothesisIds).filter((id) => hypothesisIds.has(id)) });
  }
  return { dimensions: DIMENSION_IDS.flatMap((id) => byId.get(id) ?? []), drivers: strings(raw.drivers), obstacles: strings(raw.obstacles),
    loops: (Array.isArray(raw.loops) ? raw.loops : []).filter((loop) => typeof loop?.loop === "string" && loop.loop.trim())
      .map((loop) => ({ loop: loop.loop.trim(), leverage: typeof loop.leverage === "string" ? loop.leverage.trim() : "" })),
    resources: strings(raw.resources) };
}

/** The shared version: every sensitive span replaced with a block, the private second half left out by the page. */
export function redactPortrait(report: PortraitReport): PortraitReport {
  const spans = [...report.sensitive].sort((a, b) => b.length - a.length);
  const hide = (text: string) => spans.reduce((out, span) => out.split(span).join("▇".repeat(Math.min(6, Math.max(2, span.length)))), text);
  const walk = (value: unknown): unknown => typeof value === "string" ? hide(value) : Array.isArray(value) ? value.map(walk)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === "lineId" || key === "toLineId" ? item : walk(item)])) : value;
  return { ...(walk({ ...report, sensitive: [] }) as PortraitReport), sensitive: report.sensitive };
}
