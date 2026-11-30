import { ONE_TIER_BELOW, STRICT_PRICE_RATIO } from "./model-routing";
import { admittedSkills, skillNeedsOf, skillRepairRate, THIRD_PARTY_CAPABILITIES, type ConformanceRecord, type ProviderCapabilities } from "./provider-conformance";

/**
 * The developer's model for invited accounts (2026-10-18, the owner's decision): accounts that redeemed an invite code run every Skill on
 * the owner's SiliconFlow key, through the same gateway and conformance check as any provider, capped at ¥30 a month each. Which model
 * is chosen by measurement: every candidate is put through the conformance cases, and the cheapest one per run among those that pass the
 * interview and both critical Skills nearly as well as the best is used — the order of the list breaks a tie (DeepSeek V4.1 first).
 */
export type SponsorModel = {
  model: string;
  /** Yuan per million tokens, input and output (reasoning is part of output). */
  priceIn: number; priceOut: number;
  /** The context window in thousands of tokens, when stated. */
  contextK?: number;
  /** Yuan per million input tokens served from the provider's cache, when it prices them apart; else they bill as input. */
  priceCached?: number;
};
export const SPONSOR_MONTHLY_CAP_CNY = 30;
/** A model this much below the best pass rate still counts as "as good" when comparing prices. */
export const SPONSOR_PASS_MARGIN = 0.05;
/** The interview needs the long context of a full history plus every file. */
export const SPONSOR_MIN_CONTEXT_K = 128;
const REQUIRED_SKILLS = ["crossline-onboarding", "crossline-onboarding-extract", "crossline-automation-stripper", "crossline-evidence-judge:milestone"];

/**
 * `model=in:out[:ctxK[:cached]],…` (`CROSSLINE_SPONSOR_MODELS`), yuan per million tokens as SiliconFlow lists them. A model priced by time
 * of day is given its peak price: an estimate that runs over stops an account early, one that runs under spends the owner's money.
 */
export function parseSponsorModels(text: string | undefined): SponsorModel[] {
  return (text ?? "").split(",").map((part) => part.trim()).filter(Boolean).flatMap((part) => {
    const at = part.lastIndexOf("=");
    const model = (at > 0 ? part.slice(0, at) : part).trim();
    const [priceIn, priceOut, contextK, priceCached] = (at > 0 ? part.slice(at + 1) : "").split(":").map(Number);
    if (!model || !(priceIn! > 0) || !(priceOut! > 0)) return [];
    return [{ model, priceIn: priceIn!, priceOut: priceOut!, ...(contextK! > 0 ? { contextK: contextK! } : {}),
      ...(priceCached! >= 0 && priceCached! < priceIn! ? { priceCached: priceCached! } : {}) }];
  });
}

/**
 * Token counts as the runtime reports them: `inputTokens` includes the cached ones and `outputTokens` includes reasoning (Codex's
 * `blended_total` is non-cached input + output), so reasoning is never billed a second time.
 */
export type UsageForPrice = { model: string; inputTokens: number; cachedInputTokens?: number; outputTokens: number };

/** Yuan for one model's tokens at its listed prices. */
export function tokenYuan(usage: Omit<UsageForPrice, "model">, price: SponsorModel): number {
  const cached = Math.min(Math.max(usage.cachedInputTokens ?? 0, 0), usage.inputTokens);
  return ((usage.inputTokens - cached) * price.priceIn + cached * (price.priceCached ?? price.priceIn) + usage.outputTokens * price.priceOut) / 1_000_000;
}

/**
 * How much a model may think, written after its name (2026-10-19, measuring whether planning gets faster with less reasoning):
 * `<model>@think:off` turns thinking off, `<model>@think:<tokens>` caps it. Only a gateway route that says it understands this
 * (`thinkingControl`, SiliconFlow's `enable_thinking`/`thinking_budget`) acts on it; the base name is what is priced.
 */
export function thinkingVariant(model: string): { base: string; thinking?: { enable: boolean; budget?: number } } {
  const match = /^(.+)@think:(off|\d{3,5})$/.exec(model);
  if (!match) return { base: model };
  return match[2] === "off" ? { base: match[1]!, thinking: { enable: false } }
    : { base: match[1]!, thinking: { enable: true, budget: Math.min(32768, Math.max(128, Number(match[2]))) } };
}

/** Yuan spent on the sponsor's models; rows on any other model (the account's own ChatGPT) are not counted. */
export function sponsorSpend(usage: UsageForPrice[], models: SponsorModel[]): number {
  const byName = new Map(models.map((model) => [model.model, model]));
  return usage.reduce((sum, row) => {
    const price = byName.get(thinkingVariant(row.model).base);
    return price ? sum + tokenYuan(row, price) : sum;
  }, 0);
}

/** The first moment of the current calendar month (UTC), and of the next one: the cap's window. */
export function sponsorMonth(now: Date): { start: string; next: Date } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { start: start.toISOString(), next: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)) };
}

/**
 * One candidate's measurement. `tokens` are the evaluation's totals, so the cost per run follows the prices in the environment and a
 * price change needs no new test; `yuanPerRun` is what was computed when it ran (the only figure records from before tokens were kept have).
 */
export type SponsorEvaluation = {
  model: string; record: ConformanceRecord; yuanPerRun: number;
  tokens?: { input: number; cached: number; output: number; runs: number };
  /** The measuring code's version (`SPONSOR_EVAL_VERSION` in the worker); older records are measured again. */
  version?: number;
  /** The sample interview's version (`SPONSOR_DIALOGUE_VERSION`); an older one has only its sample interview run again. */
  dialogueVersion?: number;
  /** The version of the thinking trial last run on this candidate (`SPONSOR_EFFORT_VERSION` in the worker). */
  effortVersion?: number;
};

/** Yuan per conformance run at the current prices. */
export function evaluationYuanPerRun(evaluation: SponsorEvaluation, models: SponsorModel[]): number {
  const price = models.find((model) => model.model === evaluation.model);
  const tokens = evaluation.tokens;
  if (!price || !tokens || !tokens.runs) return evaluation.yuanPerRun;
  return Math.round((tokenYuan({ inputTokens: tokens.input, cachedInputTokens: tokens.cached, outputTokens: tokens.output }, price) / tokens.runs) * 10_000) / 10_000;
}

/**
 * The model to use, or undefined while none passes. Among the candidates that serve the interview and both critical Skills and have the
 * context: those within `SPONSOR_PASS_MARGIN` of the best pass rate, the cheapest per run; ties go to the earlier one in the list.
 */
/**
 * The developer's model's cheaper hours (SiliconFlow lists DeepSeek-V4.1-Flash at its peak price 00–02 and 08–24 Beijing time). Work no
 * one waits on — research, tutorials with time to spare, the nightly flywheel, portrait rewrites, finding and compiling skills, energy
 * advice, the periodic re-checks of the candidates — waits for them on accounts that run on that model (decided 2026-10-19); planning,
 * captures and anything a person waits on never does.
 */
export const SPONSOR_OFF_PEAK = { utcOffsetHours: 8, fromHour: 2, toHour: 8 } as const;
const beijingHour = (now: Date) => (now.getUTCHours() + SPONSOR_OFF_PEAK.utcOffsetHours) % 24;
export const sponsorOffPeak = (now: Date): boolean => {
  const hour = beijingHour(now);
  return hour >= SPONSOR_OFF_PEAK.fromHour && hour < SPONSOR_OFF_PEAK.toHour;
};
/** Hours from now to the end of the current off-peak window, or of the next one. */
export function hoursToOffPeakEnd(now: Date): number {
  const local = new Date(now.getTime() + SPONSOR_OFF_PEAK.utcOffsetHours * 3_600_000);
  const end = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), SPONSOR_OFF_PEAK.toHour) - SPONSOR_OFF_PEAK.utcOffsetHours * 3_600_000;
  const next = beijingHour(now) >= SPONSOR_OFF_PEAK.toHour ? end + 86_400_000 : end;
  return (next - now.getTime()) / 3_600_000;
}

/**
 * Background Skills simple enough for whichever measured candidate is cheapest (the owner's choice of 2026-10-19): filing, titles, splits,
 * mail sorting. The conformance cases measure form, not judgement, so the interview, the input box, analysis, the gate, planning and
 * the reviewer stay on the chosen model.
 */
export const SPONSOR_SIMPLE_SKILLS: readonly string[] = ["crossline-goal-backplanner:title", "crossline-line-filer:calendar", "crossline-line-filer:folder", "crossline-line-filer:time",
  "crossline-milestone-architect:split", "crossline-capture-digest:background", "crossline-inbox-triage:mail"];

/**
 * What one run of this Skill is expected to cost on a candidate, in yuan (2026-10-21, docs/token-economy.md §2.6): the measured cost per
 * run at the current prices (uncached input × input price + cached input × cache-hit price — the input price where the model lists none,
 * as Qwen on SiliconFlow does — + output × output price), moved from the record's overall repair share to this Skill's. The measured
 * average already carries the repairs the whole record needed; a repaired run is taken to cost about two (the thread resent, mostly from
 * the cache, and the whole answer written again), so a Skill whose own cases were repaired more often costs more on that model than
 * the average says, and one never repaired less. A Skill none of whose schemas ran keeps the average.
 */
export function skillYuanPerRun(evaluation: SponsorEvaluation, skill: string, models: SponsorModel[]): number {
  const average = evaluationYuanPerRun(evaluation, models);
  const overall = evaluation.record.repairRate ?? 0;
  const own = skillRepairRate(evaluation.record, skill) ?? overall;
  return Math.round((average / (1 + overall)) * (1 + own) * 10_000) / 10_000;
}

/** Candidates that passed this Skill's checks with enough context, cheapest for this Skill first (list order breaks ties). */
function admittedFor(skill: string, models: SponsorModel[], evaluations: SponsorEvaluation[], capabilities: ProviderCapabilities): SponsorEvaluation[] {
  const order = new Map(models.map((model, index) => [model.model, index]));
  return evaluations.filter((evaluation) => {
    const model = models.find((item) => item.model === evaluation.model);
    return model && !(model.contextK !== undefined && model.contextK < SPONSOR_MIN_CONTEXT_K) && admittedSkills(evaluation.record, capabilities).includes(skill);
  }).sort((a, b) => skillYuanPerRun(a, skill, models) - skillYuanPerRun(b, skill, models) || (order.get(a.model) ?? 99) - (order.get(b.model) ?? 99));
}

/**
 * Planning Skills that may run on a model the owner picked after reading two models' plans side by side on real work (2026-10-20,
 * scripts/sponsor-compare.ts): conformance measures form, so a planning Skill moves only by that decision (`CROSSLINE_SPONSOR_PLANNING_MODEL`),
 * never because a cheaper candidate passed its checks. A run of one that needed a repair is redone on the chosen model (`redoOnRepair`).
 */
export const SPONSOR_PLANNING_SKILLS: readonly string[] = ["crossline-task-planner:steps", "crossline-goal-backplanner:backplan"];

/**
 * The model one Skill runs on: the cheapest candidate that passed it for a simple background Skill, the planning model for a planning
 * Skill when that model passed it, the chosen model for the rest. Then two rules of 2026-11-30 (the owner):
 * - A Skill set one tier below another (`ONE_TIER_BELOW`: the input box below the interview) runs on the next cheaper candidate that
 *   passed it below the other's model, priced for its own Skill; with none cheaper, on the same model.
 * - Any other Skill with a schema moves from a model that does not enforce it (`strict`, from `strictSchemaModel`) to the cheapest one
 *   that does and passed it, when that costs at most `STRICT_PRICE_RATIO` times as much per run as the model it would have used.
 */
export function sponsorModelForSkill(skill: string, chosen: string, models: SponsorModel[], evaluations: SponsorEvaluation[],
  capabilities: ProviderCapabilities = THIRD_PARTY_CAPABILITIES, planningModel?: string, strict?: (model: string) => boolean): string {
  const anchor = ONE_TIER_BELOW[skill];
  const pool = admittedFor(skill, models, evaluations, capabilities);
  const cost = (model: string) => {
    const evaluation = evaluations.find((item) => item.model === thinkingVariant(model).base);
    return evaluation ? skillYuanPerRun(evaluation, skill, models) : undefined;
  };
  if (anchor) {
    const above = sponsorModelForSkill(anchor, chosen, models, evaluations, capabilities, planningModel, strict);
    const ceiling = cost(above);
    if (ceiling === undefined) return above;
    return pool.filter((item) => item.model !== thinkingVariant(above).base && skillYuanPerRun(item, skill, models) < ceiling).at(-1)?.model ?? above;
  }
  const picked = SPONSOR_PLANNING_SKILLS.includes(skill)
    ? planningModel && pool.some((item) => item.model === planningModel) ? planningModel : chosen
    : SPONSOR_SIMPLE_SKILLS.includes(skill) ? pool[0]?.model ?? chosen : chosen;
  if (!strict || strict(picked) || skillNeedsOf(skill)?.freeText) return picked;
  const own = cost(picked);
  return own === undefined ? picked : pool.find((item) => strict(item.model) && skillYuanPerRun(item, skill, models) <= own * STRICT_PRICE_RATIO)?.model ?? picked;
}

/** Where a person's turn refused for load goes next: other candidates that passed this Skill, cheapest first. */
export function sponsorFallbacks(skill: string, model: string, models: SponsorModel[], evaluations: SponsorEvaluation[],
  capabilities: ProviderCapabilities = THIRD_PARTY_CAPABILITIES): string[] {
  const base = thinkingVariant(model).base;
  return admittedFor(skill, models, evaluations, capabilities).map((evaluation) => evaluation.model).filter((candidate) => candidate !== base);
}

export function chooseSponsorModel(models: SponsorModel[], evaluations: SponsorEvaluation[],
  capabilities: ProviderCapabilities = THIRD_PARTY_CAPABILITIES): SponsorEvaluation | undefined {
  const order = new Map(models.map((model, index) => [model.model, index]));
  const fit = evaluations.filter((evaluation) => {
    const model = models.find((item) => item.model === evaluation.model);
    if (!model || (model.contextK !== undefined && model.contextK < SPONSOR_MIN_CONTEXT_K)) return false;
    const admitted = new Set(admittedSkills(evaluation.record, capabilities));
    return REQUIRED_SKILLS.every((skill) => admitted.has(skill));
  });
  if (!fit.length) return undefined;
  const best = Math.max(...fit.map((evaluation) => evaluation.record.passRate));
  const cost = (evaluation: SponsorEvaluation) => evaluationYuanPerRun(evaluation, models);
  const pick = fit.filter((evaluation) => evaluation.record.passRate >= best - SPONSOR_PASS_MARGIN)
    .sort((a, b) => cost(a) - cost(b) || (order.get(a.model) ?? 99) - (order.get(b.model) ?? 99))[0];
  return pick && { ...pick, yuanPerRun: cost(pick) };
}

/**
 * Candidates off the frontier (the owner's rule of 2026-10-19: a model shown not to be on it is not measured again): another candidate
 * measured the same way has a pass rate at least as high, a cost per run at the current prices no higher, a slowest run (p95) no slower
 * and a share of runs that needed a repair no higher, and is better on at least one of the four. Only records that reached a model and
 * share a measuring version are compared. The repair share joined on 2026-10-21 (the owner's decision): Qwen3.5-122B had pruned
 * V4.1-Flash (no repair in 47 runs) and GLM-5.3-Flash on cost and speed with 7 repaired runs of its own, and in the real-work comparison
 * of 2026-10-20 the one plan that missed its task was a repaired one. Returns each dominated model with the one that beats it.
 */
export function dominatedCandidates(evaluations: SponsorEvaluation[], models: SponsorModel[]): Map<string, string> {
  const listed = new Set(models.map((model) => model.model));
  const measured = evaluations.filter((evaluation) => listed.has(evaluation.model) && (evaluation.tokens?.input ?? 0) > 0)
    .map((evaluation) => ({ model: evaluation.model, version: evaluation.version, pass: evaluation.record.passRate, p95: evaluation.record.p95Ms,
      repair: evaluation.record.repairRate ?? 0, cost: evaluationYuanPerRun(evaluation, models) }));
  const dominated = new Map<string, string>();
  for (const item of measured) {
    const by = measured.find((other) => other.model !== item.model && other.version === item.version
      && other.pass >= item.pass && other.cost <= item.cost && other.p95 <= item.p95 && other.repair <= item.repair
      && (other.pass > item.pass || other.cost < item.cost || other.p95 < item.p95 || other.repair < item.repair));
    if (by) dominated.set(item.model, by.model);
  }
  return dominated;
}
