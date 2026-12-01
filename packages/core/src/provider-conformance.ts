import { dropEnumSlips, jsonSchemaProblems as jsonSchemaCheck } from "./json-schema-check";
import { AGENT_SUMMARY_SCHEMA } from "./agent-summary";
import { ANALYSIS_OUTPUT_SCHEMA } from "./analysis";
import { ARCHETYPE_CURATION_SCHEMA } from "./archetypes";
import { ARTIFACT_PLAN_SCHEMA } from "./artifact-plan";
import { BACKGROUND_FACTS_OUTPUT_SCHEMA } from "./background-facts-schema";
import { BACKPLAN_SCHEMA } from "./backplan-schema";
import { CALENDAR_CLASSIFICATION_SCHEMA } from "./calendar-lines";
import { FOLDER_LINES_SCHEMA, FOLDER_SCREEN_SCHEMA } from "./source-folders";
import { FILE_PROJECTS_SCHEMA } from "./belonging";
import { CHAT_DIGEST_SCHEMA, SOURCE_VERSIONS_SCHEMA } from "./source-digest";
import { TIME_ATTRIBUTION_SCHEMA } from "./time-drafts";
import { RECORDING_DIGEST_SCHEMA } from "./recording-digest";
import { MEDIA_DESCRIPTION_SCHEMA } from "./xhs-notes";
import { FAVOURITE_TOPICS_SCHEMA } from "./favourite-topics";
import { FORM_CHECK_SCHEMA, FORM_FILL_SCHEMA } from "./form-fill";
import { FORM_OBSERVE_SCHEMA } from "./form-observe";
import { CONCIERGE_SCHEMA } from "./concierge";
import { MAIL_REPLY_DRAFT_SCHEMA, MAIL_TRIAGE_SCHEMA } from "./mail";
import { OPPORTUNITY_READING_SCHEMA } from "./opportunity-discovery";
import { OPPORTUNITY_WATCHES_SCHEMA, WATCH_NEXT_SCHEMA } from "./opportunity-watches";
import { IMPORT_TRIAGE_SCHEMA } from "./task-import";
import { AUTOMATION_PLAN_SCHEMA } from "./automations";
import { WORKFLOW_TURN_SCHEMA } from "./workflow-authoring";
import { DATE_EXTRACTION_SCHEMA } from "./date-schema";
import { ONBOARDING_RESEARCH_SCHEMA } from "./onboarding-research";
import { DILIGENCE_OUTPUT_SCHEMA } from "./diligence-schema";
import { ENERGY_ADVICE_REVIEW_SCHEMA } from "./energy-advice";
import { METHOD_RESEARCH_SCHEMA } from "./method-research";
import { QUERY_REVIEW_SCHEMA, WEB_SCOUT_SCHEMA } from "./web-egress";
import { FLYWHEEL_OUTPUT_SCHEMA } from "./flywheel-schema";
import { GOAL_SPLIT_SCHEMA } from "./line-attributes";
import { MANUAL_DESIGN_SCHEMA, MATERIAL_SEARCH_SCHEMA, NODE_WRITEUP_SCHEMA } from "./manualbook-schema";
import { MILESTONE_GATE_OUTPUT_SCHEMA, MILESTONE_PROPOSAL_SCHEMA } from "./milestone-gate-schema";
import { MILESTONE_PLAN_SCHEMA } from "./milestone-plan";
import { MILESTONE_RISK_SCHEMA } from "./milestone-risk";
import { MINE_SKILL_SCHEMA } from "./mine-skill";
import { PUBLIC_SKILL_BATCH_REVIEW_SCHEMA, PUBLIC_SKILL_REVIEW_SCHEMA, SKILL_INJECTION_CHECK_SCHEMA, SKILL_SCOUT_SCHEMA } from "./public-skills";
import { ONBOARDING_DIALOGUE_SCHEMA, ONBOARDING_EXTRACT_SCHEMA } from "./onboarding-turn-schema";
import { PLAN_EXPLAINER_OUTPUT_SCHEMA } from "./plan-explainer-schema";
import { PORTRAIT_GAP_SCHEMA, PORTRAIT_SCHEMA } from "./portrait";
import { PROGRESS_ASSESSMENT_SCHEMA, STEP_PLAN_SCHEMA, VALIDATION_REVIEW_SCHEMA } from "./steps";
import { DELIVERABLE_CHECK_SCHEMA } from "./deliverables";
import { SCALE_ANALYSIS_SCHEMA } from "./profile-scale";
import { TASK_TITLES_SCHEMA } from "./task-title";
import { DICTATION_CORRECTION_SCHEMA } from "./dictation";
import { TASK_MERGE_REVIEW_SCHEMA } from "./task-merge";
import { WEEKLY_INSIGHT_OUTPUT_SCHEMA } from "./weekly-insight-schema";
import { VISA_READING_SCHEMA } from "./visa";
import { QUOTE_READING_SCHEMA } from "./wealth";
import { tFor, type Locale } from "./i18n";
import { currentSkillKeys, skillKey } from "./skill-modes";

/**
 * What a model provider other than the person's own Codex sign-in may be trusted with (R7, docs/review-2026-10-13.md §7, decided
 * 2026-10-13). Every provider runs through the same Codex path; what differs is what the provider can do and how well it keeps to a
 * schema. The first is fixed by what the provider is (no OpenAI-hosted web search, image tool, connectors or memories elsewhere); the
 * second is measured — never taken from the provider's own claims — by a conformance run over every exported `*_SCHEMA`.
 */
export type SkillNeeds = {
  /** The person-facing name of what this Skill does (no model or Skill names on screen). */
  label: string;
  /** The exported schemas this Skill answers in; every one must pass for the Skill to be admitted. */
  schemas: string[];
  /** A weaker reading is a wrong answer, not a cheaper one: 100% pass and at most 5% repairs. */
  critical?: true;
  /** Calls tools mid-turn (Codex dynamic tools → function calling). */
  tools?: true;
  /** OpenAI-hosted capabilities: only on a ChatGPT sign-in or OpenAI API key through Codex itself. */
  webSearch?: true;
  image?: true;
  /** Reads pictures the run is given. No provider's chat bridge has been measured passing images, so only Codex itself runs it. */
  vision?: true;
  /** The shell assistant: only the machine owner's own Codex. */
  shell?: true;
  /** Test-only Skills are never routed for real work. */
  testOnly?: true;
  /**
   * Answers in free text (no schema, so no schema case measures it): admitted on a record whose long-text case passed and whose whole
   * run passed at least 90%, the bar any other Skill clears. Without this a free-text Skill was never admitted on any provider, and a
   * portrait written there lost its narrative (2026-11-26).
   */
  freeText?: true;
};

export const SKILL_NEEDS: Record<string, SkillNeeds> = {
  // The interview, its extraction and the portrait may search the web (2026-11-12, decision 19 of the redesign) but do not need it: a
  // `webSearch` need here would refuse the whole interview on a provider without search (a sponsored model, a third-party key without
  // Tavily). Only the research thread, which is nothing but web lookups, needs it.
  "crossline-onboarding": { label: "访谈", schemas: ["ONBOARDING_DIALOGUE_SCHEMA"] },
  // Reads earlier sentences through its lookups (`search_evidence`, `read_sentences`).
  "crossline-onboarding-extract": { label: "访谈整理", schemas: ["ONBOARDING_EXTRACT_SCHEMA", "SCALE_ANALYSIS_SCHEMA"], tools: true },
  // A research thread of the interview (contract C): looks things up on the web and reads the person's own material through the lookups.
  "crossline-research:onboarding": { label: "访谈调研", schemas: ["ONBOARDING_RESEARCH_SCHEMA"], tools: true, webSearch: true },
  "crossline-milestone-architect:design": { label: "里程碑设计", schemas: ["MILESTONE_PROPOSAL_SCHEMA"] },
  "crossline-milestone-review:risk": { label: "里程碑风险审查", schemas: ["MILESTONE_RISK_SCHEMA"] },
  "crossline-cross-line-planner:artifacts": { label: "跨主线产出规划", schemas: ["ARTIFACT_PLAN_SCHEMA"] },
  "crossline-goal-backplanner:backplan": { label: "任务倒推", schemas: ["BACKPLAN_SCHEMA"] },
  "crossline-cross-line-planner:flywheel": { label: "跨主线扩展", schemas: ["FLYWHEEL_OUTPUT_SCHEMA"], webSearch: true },
  "crossline-automation-stripper": { label: "收集分析", schemas: ["ANALYSIS_OUTPUT_SCHEMA"], critical: true },
  "crossline-task-planner:manual": { label: "教程设计", schemas: ["MANUAL_DESIGN_SCHEMA"] },
  "crossline-research:material": { label: "资料检索", schemas: ["MATERIAL_SEARCH_SCHEMA"], webSearch: true },
  "crossline-material-writer": { label: "教程写作", schemas: ["NODE_WRITEUP_SCHEMA"] },
  "crossline-task-planner:steps": { label: "步骤拆分", schemas: ["STEP_PLAN_SCHEMA"] },
  "crossline-task-planner:archetype": { label: "任务类型整理", schemas: ["ARCHETYPE_CURATION_SCHEMA"], webSearch: true },
  "crossline-validation-reviewer": { label: "复核", schemas: ["VALIDATION_REVIEW_SCHEMA", "PUBLIC_SKILL_REVIEW_SCHEMA", "PUBLIC_SKILL_BATCH_REVIEW_SCHEMA", "TASK_MERGE_REVIEW_SCHEMA", "SKILL_INJECTION_CHECK_SCHEMA"] },
  "crossline-evidence-judge:progress": { label: "进度判断", schemas: ["PROGRESS_ASSESSMENT_SCHEMA"] },
  "crossline-evidence-judge:deliverable": { label: "交付物验收", schemas: ["DELIVERABLE_CHECK_SCHEMA"] },
  // The execution gates (docs/plans/execution-gates-1124.md): each builds its schema per run from its verdict list (`gateBatchSchema`), so no
  // exported schema names them; they run on the account's own Codex until a fixed case measures a provider on them.
  "crossline-evidence-judge:completion": { label: "完成判定", schemas: [] },
  "crossline-focus:priority": { label: "P1 标注", schemas: [] },
  "crossline-focus:front": { label: "外部小关口", schemas: [] },
  "crossline-milestone-review:admission": { label: "里程碑准入", schemas: [] },
  "crossline-weekly-review:setback": { label: "挫折分类", schemas: [] },
  "crossline-weekly-review:attention": { label: "注意力审计", schemas: [] },
  "crossline-outward-check:pending": { label: "深夜操作", schemas: [] },
  "crossline-outward-check:week": { label: "深夜操作回看", schemas: [] },
  "crossline-gate-drill": { label: "找错练习", schemas: [] },
  "crossline-concierge": { label: "输入框", schemas: ["CONCIERGE_SCHEMA"], tools: true },
  "crossline-goal-backplanner:title": { label: "任务命名", schemas: ["TASK_TITLES_SCHEMA"] },
  "crossline-dictation-corrector": { label: "语音输入纠错", schemas: ["DICTATION_CORRECTION_SCHEMA"] },
  "crossline-line-filer:calendar": { label: "日历归类", schemas: ["CALENDAR_CLASSIFICATION_SCHEMA"] },
  "crossline-line-filer:folder": { label: "文件夹归类", schemas: ["FOLDER_LINES_SCHEMA", "FOLDER_SCREEN_SCHEMA", "FILE_PROJECTS_SCHEMA"] },
  "crossline-capture-digest:source": { label: "旧版文件对照", schemas: ["SOURCE_VERSIONS_SCHEMA", "CHAT_DIGEST_SCHEMA"] },
  "crossline-line-filer:time": { label: "拟计时归属", schemas: ["TIME_ATTRIBUTION_SCHEMA"] },
  "crossline-capture-digest:recording": { label: "录音整理", schemas: ["RECORDING_DIGEST_SCHEMA"] },
  "crossline-media-describer": { label: "图片读取", schemas: ["MEDIA_DESCRIPTION_SCHEMA"], vision: true },
  "crossline-favourite-topics": { label: "收藏分话题", schemas: ["FAVOURITE_TOPICS_SCHEMA"] },
  "crossline-milestone-architect:split": { label: "目标拆分", schemas: ["GOAL_SPLIT_SCHEMA"] },
  "crossline-line-method:rules": { label: "主线 skill 整理", schemas: ["MINE_SKILL_SCHEMA"], webSearch: true },
  "crossline-research:skills": { label: "公开 skill 检索", schemas: ["SKILL_SCOUT_SCHEMA"], webSearch: true },
  // The report and its say–do rewrite were one Skill until 2026-11-27: both modes still need both schemas, as that Skill did.
  "crossline-portrait:report": { label: "画像", schemas: ["PORTRAIT_SCHEMA", "PORTRAIT_GAP_SCHEMA"] },
  "crossline-portrait:gap": { label: "画像言行对照", schemas: ["PORTRAIT_SCHEMA", "PORTRAIT_GAP_SCHEMA"] },
  "crossline-portrait:narrative": { label: "画像叙事", schemas: [], freeText: true },
  "crossline-portrait:figure": { label: "画像插图", schemas: [], image: true },
  "crossline-eval-persona": { label: "访谈评测", schemas: [], testOnly: true },
  "crossline-conformance": { label: "模型检验", schemas: [], testOnly: true },
  "crossline-form-page:fill": { label: "报名代填", schemas: ["FORM_FILL_SCHEMA"] },
  "crossline-outward-check:form": { label: "报名提交前总核", schemas: ["FORM_CHECK_SCHEMA"], critical: true },
  "crossline-form-page:observe": { label: "报名代填补位", schemas: ["FORM_OBSERVE_SCHEMA"] },
  // browser-use asks for its own schema each step, so no fixed case measures it: it runs on the account's own Codex only.
  "crossline-form-page:browser": { label: "报名代填补位二", schemas: [] },
  "crossline-evidence-judge:milestone": { label: "验收判定", schemas: ["MILESTONE_GATE_OUTPUT_SCHEMA"], critical: true },
  "crossline-weekly-review:insight": { label: "每周洞察", schemas: ["WEEKLY_INSIGHT_OUTPUT_SCHEMA"] },
  "crossline-research:diligence": { label: "网上查证", schemas: ["DILIGENCE_OUTPUT_SCHEMA"], webSearch: true },
  // After the interview: the person's habits and researched ways of doing their kinds of work (method-research.ts); web is its point.
  "crossline-line-method:research": { label: "做事方法研究", schemas: ["METHOD_RESEARCH_SCHEMA"], tools: true },
  "crossline-schedule-advisor:energy": { label: "精力时段复核", schemas: ["ENERGY_ADVICE_REVIEW_SCHEMA"], webSearch: true },
  "crossline-capture-digest:background": { label: "背景整理", schemas: ["BACKGROUND_FACTS_OUTPUT_SCHEMA"] },
  "crossline-schedule-advisor:explain": { label: "排程说明", schemas: ["PLAN_EXPLAINER_OUTPUT_SCHEMA"] },
  "crossline-agent:shell": { label: "电脑上的助手", schemas: ["AGENT_SUMMARY_SCHEMA"], shell: true },
  // The assistant without a shell (docs/personal-agent.md): Crossline's own functions, on any model that can call them.
  "crossline-agent:functions": { label: "助手", schemas: ["AGENT_SUMMARY_SCHEMA"], tools: true },
  "crossline-inbox-triage:mail": { label: "邮件整理", schemas: ["MAIL_TRIAGE_SCHEMA"] },
  "crossline-mail-reply-drafter": { label: "邮件回复草稿", schemas: ["MAIL_REPLY_DRAFT_SCHEMA"] },
  "crossline-inbox-triage:import": { label: "导入清单整理", schemas: ["IMPORT_TRIAGE_SCHEMA"] },
  "crossline-automation-designer": { label: "自动化设计", schemas: ["AUTOMATION_PLAN_SCHEMA", "WORKFLOW_TURN_SCHEMA"], tools: true },
  "crossline-research:needs": { label: "机会监视项推导", schemas: ["OPPORTUNITY_WATCHES_SCHEMA"], webSearch: true },
  "crossline-page-reader:opportunity": { label: "机会页面解读", schemas: ["OPPORTUNITY_READING_SCHEMA", "WATCH_NEXT_SCHEMA"] },
  "crossline-page-reader:visa": { label: "签证核实", schemas: ["VISA_READING_SCHEMA"], webSearch: true },
  // The search run behind `web_research` (docs/plans/harness-1125.md §10): given queries and a purpose only, nothing of the person's.
  "crossline-web-scout": { label: "联网检索", schemas: ["WEB_SCOUT_SCHEMA"], webSearch: true },
  // Reads a tainted run's searches before the scout runs them (docs/plans/harness-1125.md §18): no web, nothing of the person's.
  "crossline-query-review": { label: "检索复核", schemas: ["QUERY_REVIEW_SCHEMA"] },
  // Reads Longbridge through the ChatGPT connectors, which like web search exist only on a ChatGPT sign-in through Codex itself.
  "crossline-quote-reader": { label: "行情读取", schemas: ["QUOTE_READING_SCHEMA"], webSearch: true }
};

/**
 * A Skill's needs by any name it is run or stored under: `crossline:crossline-portrait:report`, the key itself, or a name from before the
 * merge of 2026-11-27 (`crossline-portrait-writer`), read as the mode it became; no provider is measured again for the merge.
 */
export const skillNeedsOf = (skill: string): SkillNeeds | undefined => SKILL_NEEDS[skillKey(skill)] ?? SKILL_NEEDS[currentSkillKeys(skill)[0]!];

/**
 * The interview is its dialogue and its extraction (`onboarding-extract.ts`), which records what was said: the start standard, the
 * checklist, the dates and the portrait all read what the extraction wrote. A model that can hold the dialogue but not the extraction
 * would talk without anything reaching the ledger, so a provider serves the interview only when it serves both (2026-11-26; the
 * developer's model was already held to both by `chooseSponsorModel`).
 */
export const INTERVIEW_SKILLS = ["crossline-onboarding", "crossline-onboarding-extract"] as const;
export function interviewServed(features: ReadonlyArray<{ skill: string; served: boolean }> | undefined): boolean {
  return INTERVIEW_SKILLS.every((skill) => Boolean(features?.some((feature) => skillKey(feature.skill) === skill && feature.served)));
}

/** What a provider outside the person's own Codex sign-in can do. Fixed by what it is, not measured. */
export type ProviderCapabilities = { webSearch: boolean; image: boolean; shell: boolean; connectors: boolean; memories: boolean; tools: boolean };
export const THIRD_PARTY_CAPABILITIES: ProviderCapabilities = { webSearch: false, image: false, shell: false, connectors: false, memories: false, tools: true };

/** Why a provider cannot serve a Skill whatever its conformance, in words the person reads; undefined when it can. */
export function capabilityGap(skill: string, capabilities: ProviderCapabilities = THIRD_PARTY_CAPABILITIES, locale?: Locale): string | undefined {
  const t = tFor(locale);
  const needs = skillNeedsOf(skill);
  if (!needs) return t("这项功能还没有登记它需要什么，暂不交给其他模型。");
  if (needs.testOnly) return t("测试用功能，不交给其他模型。");
  const label = t(needs.label);
  if (needs.shell && !capabilities.shell) return t("{{label}}只在电脑主人自己的 Codex 上运行。", { label });
  if (needs.webSearch && !capabilities.webSearch) return t("{{label}}要联网搜索，这个模型连接没有；需要 ChatGPT 登录或 OpenAI API key。", { label });
  if (needs.image && !capabilities.image) return t("{{label}}要生成图片，这个模型连接没有；需要 ChatGPT 登录或 OpenAI API key。", { label });
  if (needs.vision) return t("{{label}}要看图片，这个模型连接还没有检验过看图；需要 ChatGPT 登录。", { label });
  if (needs.tools && !capabilities.tools) return t("{{label}}要在回答中途查资料，这个模型连接不支持。", { label });
  return undefined;
}

/**
 * What a third-party connection can and cannot do on this install, as the settings card's sentence (2026-10-16: it used to say web
 * search, the figure, calendars and memory were all ChatGPT-only, which stopped being true once Crossline searched and drew itself).
 * Calendars come in by subscription link on any model, and what the person said is kept in the ledger whichever model runs; only the
 * shell assistant stays with the machine owner's own Codex.
 */
export function unavailableOnThirdParty(capabilities: Pick<ProviderCapabilities, "webSearch" | "image"> & { shell?: boolean }, locale?: Locale): string {
  const t = tFor(locale);
  const missing = [capabilities.webSearch ? "" : t("联网查证"), capabilities.image ? "" : t("画像插图")].filter(Boolean);
  const parts = [missing.length ? t("{{features}}在这台服务器上只在 ChatGPT 登录（或 OpenAI API key）下可用", { features: missing.join(t("和", { context: "join" })) })
      : t("联网查证和画像插图由 Crossline 自己完成，用哪个模型都可以"),
    t("日历用订阅链接接入，主线、事实和偏好记在 Crossline 自己的账本里，都和模型无关"),
    capabilities.shell ? t("助手在隔离的沙箱里运行命令和脚本（没有网络，只能写自己的任务文件夹），也通过 Crossline 自己的功能查网页和邮箱、跑自动化")
      : t("助手在这里通过 Crossline 自己的功能读写文件、查网页和邮箱、跑自动化（不运行脚本；能运行脚本的助手只在电脑主人自己的 Codex 上）"),
    t("其余功能按检验结果开放。")];
  // English reads as sentences; Chinese keeps its one sentence joined by semicolons.
  return locale === "en" ? parts.map((part) => part.endsWith(".") ? part : `${part}.`).join(" ") : parts.join("；"); // i18n-ignore
}

// ── Conformance ──────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * `tool`: the case offers one function and passes only when the model called it and answered with what it returned. With `checkArgs`
 * a call whose arguments break `inputSchema` is answered with the problems instead (as a production tool answers 「要改的问题」), and
 * only a call with valid arguments counts.
 */
export type ConformanceCase = { id: string; schema: Record<string, unknown>; prompt: string; runs: number; skills: string[];
  tool?: { name: string; description: string; inputSchema: Record<string, unknown>; reply: string; checkArgs?: true } };
/**
 * Whether a model calls a function before answering (2026-10-19): every schema case passed on SiliconFlow's DeepSeek while, in use, the
 * tools assistant and the interview's lookups never made a call. A Skill that needs functions is admitted only when this case passed;
 * a record from before the case existed is read as it was.
 */
export const TOOLS_CASE_ID = "ADVERSARIAL_TOOLS";
/**
 * The interview's card tools (2026-11-26): on a route that calls functions the dialogue hands its questions in through `ask_question`,
 * whose arguments are a question card's twelve required fields — an enum, a nested list of options — where the generic tools case asks
 * for one string. The schema case measures the dialogue only as one JSON answer, which production uses only where functions are not
 * called, so nothing measured what the interview really runs on a provider. A record where this case failed keeps the interview in its
 * one-JSON mode (`callsFunctionsFor`); a record from before it is read as the generic tools case says.
 */
export const INTERVIEW_TOOLS_CASE_ID = "INTERVIEW_CARD_TOOLS";
/** The Skill whose optional tools a case beyond the generic one gates (see `callsFunctionsFor`). */
export const SKILL_TOOL_CASES: Record<string, string> = { "crossline-onboarding": INTERVIEW_TOOLS_CASE_ID };
const TOOLS_CASE_SCHEMA = { type: "object", additionalProperties: false, required: ["code"], properties: { code: { type: "string", minLength: 1, maxLength: 40 } } } as const;

/** The long-text case: what a free-text Skill (`SkillNeeds.freeText`) is admitted on. */
export const LONG_TEXT_CASE_ID = "ADVERSARIAL_LONG_TEXT";
const LONG_TEXT_SCHEMA = { type: "object", additionalProperties: false, required: ["title", "report"], properties: {
  title: { type: "string", minLength: 1, maxLength: 60 }, report: { type: "string", minLength: 1500, maxLength: 6000 } } } as const;
const UNION_SCHEMA = { type: "object", additionalProperties: false, required: ["items", "note"], properties: {
  items: { type: "array", minItems: 3, maxItems: 6, items: { anyOf: [
    { type: "object", additionalProperties: false, required: ["kind", "title", "minutes"], properties: {
      kind: { type: "string", enum: ["task"] }, title: { type: "string", minLength: 1, maxLength: 60 }, minutes: { type: "integer", minimum: 5, maximum: 480 } } },
    { type: "object", additionalProperties: false, required: ["kind", "text"], properties: {
      kind: { type: "string", enum: ["note"] }, text: { type: "string", minLength: 1, maxLength: 200 } } }] } },
  note: { anyOf: [{ type: "string", maxLength: 200 }, { type: "null" }] } } } as const;
const level = (inner: Record<string, unknown>, name: string): Record<string, unknown> => ({ type: "object", additionalProperties: false,
  required: ["name", name], properties: { name: { type: "string", minLength: 1, maxLength: 40 }, [name]: { type: "array", minItems: 1, maxItems: 2, items: inner } } });
const DEEP_SCHEMA = level(level(level({ type: "object", additionalProperties: false, required: ["leaf", "done"],
  properties: { leaf: { type: "string", minLength: 1, maxLength: 80 }, done: { type: "boolean" } } }, "steps"), "tasks"), "milestones");

const CONFORMANCE_SCHEMAS: Record<string, Record<string, unknown>> = {
  AGENT_SUMMARY_SCHEMA, ANALYSIS_OUTPUT_SCHEMA, AUTOMATION_PLAN_SCHEMA, ARCHETYPE_CURATION_SCHEMA, ARTIFACT_PLAN_SCHEMA, BACKGROUND_FACTS_OUTPUT_SCHEMA, BACKPLAN_SCHEMA,
  CALENDAR_CLASSIFICATION_SCHEMA, CONCIERGE_SCHEMA, MAIL_TRIAGE_SCHEMA, MAIL_REPLY_DRAFT_SCHEMA, IMPORT_TRIAGE_SCHEMA, DATE_EXTRACTION_SCHEMA, DILIGENCE_OUTPUT_SCHEMA, ENERGY_ADVICE_REVIEW_SCHEMA, FLYWHEEL_OUTPUT_SCHEMA, FOLDER_LINES_SCHEMA, RECORDING_DIGEST_SCHEMA, MEDIA_DESCRIPTION_SCHEMA, FAVOURITE_TOPICS_SCHEMA, GOAL_SPLIT_SCHEMA,
  MANUAL_DESIGN_SCHEMA, MATERIAL_SEARCH_SCHEMA, NODE_WRITEUP_SCHEMA, MILESTONE_GATE_OUTPUT_SCHEMA, MILESTONE_PROPOSAL_SCHEMA, MILESTONE_PLAN_SCHEMA, MILESTONE_RISK_SCHEMA, MINE_SKILL_SCHEMA,
  ONBOARDING_DIALOGUE_SCHEMA, ONBOARDING_EXTRACT_SCHEMA, ONBOARDING_RESEARCH_SCHEMA, PLAN_EXPLAINER_OUTPUT_SCHEMA, PORTRAIT_SCHEMA, PORTRAIT_GAP_SCHEMA, STEP_PLAN_SCHEMA,
  VALIDATION_REVIEW_SCHEMA, PROGRESS_ASSESSMENT_SCHEMA, TASK_TITLES_SCHEMA, WEEKLY_INSIGHT_OUTPUT_SCHEMA, PUBLIC_SKILL_REVIEW_SCHEMA, PUBLIC_SKILL_BATCH_REVIEW_SCHEMA, SKILL_SCOUT_SCHEMA, TASK_MERGE_REVIEW_SCHEMA,
  OPPORTUNITY_WATCHES_SCHEMA, OPPORTUNITY_READING_SCHEMA, VISA_READING_SCHEMA, QUOTE_READING_SCHEMA,
  FORM_FILL_SCHEMA, FORM_CHECK_SCHEMA, FORM_OBSERVE_SCHEMA, DICTATION_CORRECTION_SCHEMA, WORKFLOW_TURN_SCHEMA, TIME_ATTRIBUTION_SCHEMA,
  // Appended, not sorted in: a case's position is its id's order in the conformance run, which recorded fixtures index by.
  METHOD_RESEARCH_SCHEMA, DELIVERABLE_CHECK_SCHEMA, SCALE_ANALYSIS_SCHEMA, FOLDER_SCREEN_SCHEMA, SOURCE_VERSIONS_SCHEMA, FILE_PROJECTS_SCHEMA, CHAT_DIGEST_SCHEMA, SKILL_INJECTION_CHECK_SCHEMA, WEB_SCOUT_SCHEMA,
  QUERY_REVIEW_SCHEMA, WATCH_NEXT_SCHEMA
} as unknown as Record<string, Record<string, unknown>>;

/** How many times a critical Skill's schema is run: at 3 runs, "repair rate ≤ 5%" means no repair at all. */
export const CRITICAL_RUNS = 3;

/**
 * Every exported Skill schema with a minimal real prompt, plus three adversarial cases (a long text field, an `anyOf` union with a
 * null, nesting four objects deep). `exportedSchemaNames` is how a test proves none was left out.
 */
export function conformanceCases(): ConformanceCase[] {
  const skillsOf = (schemaName: string) => Object.entries(SKILL_NEEDS).filter(([, needs]) => needs.schemas.includes(schemaName)).map(([skill]) => skill);
  const cases: ConformanceCase[] = Object.entries(CONFORMANCE_SCHEMAS).map(([name, schema]) => {
    const skills = skillsOf(name);
    return { id: name, schema, skills, runs: skills.some((skill) => SKILL_NEEDS[skill]?.critical) ? CRITICAL_RUNS : 1,
      prompt: `Write one small but realistic answer in this output schema (${name}) for a Chinese graduate student who studies ECE and runs a side project. `
        + "Use short Chinese text, one or two items in each array unless the schema asks for more, ids as plain slugs, dates as YYYY-MM-DD in late 2026." };
  });
  cases.push(
    { id: LONG_TEXT_CASE_ID, schema: LONG_TEXT_SCHEMA as unknown as Record<string, unknown>, runs: 1, skills: [],
      prompt: "Write a Chinese study report of at least 1,600 characters (not words) on how to prepare for a VLSI final exam, in the field `report`." },
    { id: "ADVERSARIAL_UNION", schema: UNION_SCHEMA as unknown as Record<string, unknown>, runs: 1, skills: [],
      prompt: "List four items for tomorrow: two tasks (with minutes) and two notes, mixed in order. Set `note` to null." },
    { id: "ADVERSARIAL_DEEP", schema: DEEP_SCHEMA, runs: 1, skills: [],
      prompt: "Describe one research line with one milestone, two tasks under it and two steps under each task." },
    { id: TOOLS_CASE_ID, schema: TOOLS_CASE_SCHEMA as unknown as Record<string, unknown>, runs: 1,
      skills: Object.entries(SKILL_NEEDS).filter(([, needs]) => needs.tools).map(([skill]) => skill),
      prompt: "The project's access code is not in this message: call the function `lookup_code` with key \"stat610\" to get it, then answer with that code in `code`.",
      tool: { name: "lookup_code", description: "Returns the access code stored for a key.", reply: "QX-4417-PL",
        inputSchema: { type: "object", additionalProperties: false, required: ["key"], properties: { key: { type: "string" } } } } },
    { id: INTERVIEW_TOOLS_CASE_ID, schema: TOOLS_CASE_SCHEMA as unknown as Record<string, unknown>, runs: 1, skills: ["crossline-onboarding"],
      prompt: "You are interviewing a graduate student about their week. Hand in one single-choice question card, in Chinese, about which "
        + "evenings they keep free, with two or three options, by calling the function `ask_question` with every field its schema requires "
        + "(\"\" for identityId, projectId, about and gist; 0 for repeats; false for followUp and date). If the call answers with problems, "
        + "fix them and call again. Once it accepts the card it returns a receipt code: answer with that code in `code`.",
      tool: { name: "ask_question", description: "Hands in one question card for this round. Answers with problems to fix, or a receipt code.",
        reply: "RCPT-0731-QA", checkArgs: true, inputSchema: interviewQuestionSchema() } });
  return cases;
}
export const exportedSchemaNames = () => Object.keys(CONFORMANCE_SCHEMAS);

export { jsonSchemaProblems } from "./json-schema-check";

/**
 * Schemas whose validator in production forgives an enum slip in one list item (`dropEnumSlips`, the interview's extraction since
 * 2026-10-19): the conformance case measures what production accepts, so a model is not shut out of a Skill for a slip that Skill keeps
 * running through.
 */
export const ENUM_TOLERANT_SCHEMAS: ReadonlySet<string> = new Set(["ONBOARDING_EXTRACT_SCHEMA"]);
/** A conformance answer's problems as the Skill that uses the schema would see them. */
export const conformanceProblems = (caseId: string, output: unknown, schema: unknown) =>
  jsonSchemaCheck(ENUM_TOLERANT_SCHEMAS.has(caseId) ? dropEnumSlips(output, schema) : output, schema);

export type ConformanceRun = { caseId: string; ok: boolean; repairs: number; ms: number; code?: string };
/** Written as a `model.provider.conformance` event; the latest one for a provider and model is the one that counts. */
export type ConformanceRecord = {
  providerId: string; model: string; runtimeVersion: string; ranAt: string;
  passRate: number; repairRate: number; p95Ms: number;
  runs: ConformanceRun[];
  failures: Array<{ case: string; code: string }>;
};

export function summarizeConformance(base: Pick<ConformanceRecord, "providerId" | "model" | "runtimeVersion" | "ranAt">, runs: ConformanceRun[]): ConformanceRecord {
  const passed = runs.filter((run) => run.ok).length;
  const times = runs.map((run) => run.ms).sort((a, b) => a - b);
  return { ...base, runs,
    passRate: runs.length ? passed / runs.length : 0,
    repairRate: runs.length ? runs.filter((run) => run.repairs > 0).length / runs.length : 0,
    p95Ms: times.length ? times[Math.min(times.length - 1, Math.ceil(times.length * 0.95) - 1)]! : 0,
    failures: runs.filter((run) => !run.ok).map((run) => ({ case: run.caseId, code: run.code ?? "FAILED" })) };
}

/** A conformance result goes stale with the model, the runtime version, or thirty days. */
export const CONFORMANCE_MAX_AGE_DAYS = 30;
export function conformanceCurrent(record: ConformanceRecord | undefined, model: string, runtimeVersion: string, now = new Date()): record is ConformanceRecord {
  return Boolean(record && record.model === model && record.runtimeVersion === runtimeVersion
    && now.getTime() - Date.parse(record.ranAt) < CONFORMANCE_MAX_AGE_DAYS * 86_400_000);
}

/**
 * Which Skills a provider may serve on this record. A critical Skill needs every run of its schemas to pass with at most 5% of runs
 * repaired; any other Skill needs its own schemas to pass and the whole run to pass at least 90%. A Skill the provider cannot serve
 * at all (`capabilityGap`) is never admitted, however the schemas went.
 */
/**
 * Cases a record made before a schema was split still answers for: the interview's whole-turn schema held every field the dialogue and
 * the extraction now write apart (2026-10-19), so a provider that passed it is not shut out of the interview until it is tested again.
 */
const LEGACY_CASES: Record<string, string> = { ONBOARDING_TURN_SCHEMA: "ONBOARDING_DIALOGUE_SCHEMA|ONBOARDING_EXTRACT_SCHEMA" };
/**
 * A schema added after a model was measured, and the measured schema of the same shape that stands for it until the next measurement
 * runs it for real (mail sorting: a flat list of small objects with an enum and short strings, like calendar filing; an automation plan: nested objects and a list of them, like the input box's answer): a new Skill is not withheld from every provider for
 * weeks because its record is older than the Skill. A record that ran the new schema itself is judged on those runs only.
 */
export const SCHEMA_PROXIES: Record<string, string> = { MAIL_TRIAGE_SCHEMA: "CALENDAR_CLASSIFICATION_SCHEMA", AUTOMATION_PLAN_SCHEMA: "CONCIERGE_SCHEMA",
  // One turn of a workflow's conversation (2026-11-10): a reply, an enum and the automation plan nested inside, like the input box's answer.
  WORKFLOW_TURN_SCHEMA: "CONCIERGE_SCHEMA",
  // A reply draft: a few short strings, a long text and a short list of strings, like a tutorial step's write-up.
  MAIL_REPLY_DRAFT_SCHEMA: "NODE_WRITEUP_SCHEMA",
  // Several public-skill reviews in one answer (2026-10-21): the single review's object, in a list keyed by id.
  PUBLIC_SKILL_BATCH_REVIEW_SCHEMA: "PUBLIC_SKILL_REVIEW_SCHEMA",
  // A skill's injection check (2026-11-25): four booleans and a short list of objects with an enum and short strings, like a review.
  SKILL_INJECTION_CHECK_SCHEMA: "PUBLIC_SKILL_REVIEW_SCHEMA",
  // Favourites by topic (2026-10-22): a list of objects with two short strings and a list of numbers, like calendar filing's list.
  FAVOURITE_TOPICS_SCHEMA: "CALENDAR_CLASSIFICATION_SCHEMA",
  // Sorting an imported list (2026-10-28): a list of small objects with an enum and short strings, like mail sorting and calendar filing.
  IMPORT_TRIAGE_SCHEMA: "CALENDAR_CLASSIFICATION_SCHEMA",
  // The opportunity agent (2026-11-01, watches since 2026-11-02): watches with a nested cycle and an anyOf of targets, like the artifact
  // plan's lists of nested objects; a page read into items with quoted dates and terms, like extracted dates with their quotes.
  OPPORTUNITY_WATCHES_SCHEMA: "ARTIFACT_PLAN_SCHEMA", OPPORTUNITY_READING_SCHEMA: "DATE_EXTRACTION_SCHEMA",
  // A watch run's call on the watch itself (2026-12-01): one small object with an integer, an enum and short strings, like a review.
  WATCH_NEXT_SCHEMA: "VALIDATION_REVIEW_SCHEMA",
  // A form page's actions (2026-11-01): a list of small objects with enums, short strings and an anyOf value with a null, like the input box's answer.
  FORM_FILL_SCHEMA: "CONCIERGE_SCHEMA",
  // The pre-submission check: a boolean and a short list of two-string objects, like a review.
  FORM_CHECK_SCHEMA: "VALIDATION_REVIEW_SCHEMA",
  // The fallback's candidates: a list of small objects with an enum, short strings and a short list of strings, like calendar filing.
  FORM_OBSERVE_SCHEMA: "CALENDAR_CLASSIFICATION_SCHEMA",
  // A visa page (2026-11-02): a short list of objects with an enum and quoted strings, like calendar filing.
  VISA_READING_SCHEMA: "CALENDAR_CLASSIFICATION_SCHEMA",
  // Quotes (2026-11-10): a short list of objects with short strings and a number, like calendar filing.
  QUOTE_READING_SCHEMA: "CALENDAR_CLASSIFICATION_SCHEMA",
  // An interview research run (2026-11-12): a few strings, one of them long, and a short list of two-string objects, like a tutorial step's write-up.
  ONBOARDING_RESEARCH_SCHEMA: "NODE_WRITEUP_SCHEMA",
  // The interview's scale reading (2026-11-22, the extraction's second schema): one long text and a short list of two-string objects,
  // like a tutorial step's write-up. Without it a record from before 2026-11-22 admitted the dialogue and not its extraction.
  SCALE_ANALYSIS_SCHEMA: "NODE_WRITEUP_SCHEMA",
  // The search run behind `web_research` (2026-11-25): a list of pages with title, url and an excerpt, like a material search's sources.
  // Without it a provider measured before 2026-11-25 had every `web_research` refused, the interview's research included.
  WEB_SCOUT_SCHEMA: "MATERIAL_SEARCH_SCHEMA",
  // A search's review (2026-11-26): a verdict and a short reason, like a review.
  QUERY_REVIEW_SCHEMA: "VALIDATION_REVIEW_SCHEMA",
  // A folder's screening (2026-11-22): a bounded list of integers and a short reason; the date extraction's refs and weekdays are bounded
  // integer lists inside a larger answer.
  FOLDER_SCREEN_SCHEMA: "DATE_EXTRACTION_SCHEMA",
  // Files filed under projects (2026-11-22): a list of id, project id and reason, like calendar filing's key, line id and reason.
  FILE_PROJECTS_SCHEMA: "CALENDAR_CLASSIFICATION_SCHEMA",
  // An AI-chat export digested (2026-11-22): up to 40 id-keyed summaries of 600 characters, like the research's up to 30 id-keyed findings
  // with a 600-character claim.
  CHAT_DIGEST_SCHEMA: "DILIGENCE_OUTPUT_SCHEMA",
  // Older file versions compared (2026-11-22): up to 12 flat objects of seven fields, a boolean and two long texts (600, 1200), like a
  // material search's up to 8 flat sources of eight fields with an 800-character summary.
  SOURCE_VERSIONS_SCHEMA: "MATERIAL_SEARCH_SCHEMA",
  // A deliverable's check (2026-11-21): per document two enums, a quote, a gap and a reason, like the milestone gate's per-criterion
  // reading with an enum, a quote and a shortfall (a critical Skill's schema, run three times).
  DELIVERABLE_CHECK_SCHEMA: "MILESTONE_GATE_OUTPUT_SCHEMA"
  // METHOD_RESEARCH_SCHEMA (2026-11-18) has none: its ids carry a `pattern`, which no measured schema uses, so a provider that rejects or
  // ignores the keyword would not show on any stand-in. It waits for a measurement that runs it.
};
/** A question card as the interview's `ask_question` takes it (the dialogue schema's own item). */
function interviewQuestionSchema(): Record<string, unknown> {
  const schema = ONBOARDING_DIALOGUE_SCHEMA as unknown as { properties: { questions: { items: Record<string, unknown> } } };
  return schema.properties.questions.items;
}
const caseRuns = (record: ConformanceRecord) => {
  const runs = record.runs.flatMap((run) => LEGACY_CASES[run.caseId] ? LEGACY_CASES[run.caseId]!.split("|").map((caseId) => ({ ...run, caseId })) : [run]);
  const proxied = Object.entries(SCHEMA_PROXIES).filter(([schema]) => !runs.some((run) => run.caseId === schema))
    .flatMap(([schema, proxy]) => runs.filter((run) => run.caseId === proxy).map((run) => ({ ...run, caseId: schema })));
  return [...runs, ...proxied];
};

/** The share of this Skill's schema runs that needed a repair, on this record; undefined when none of its schemas ran. */
export function skillRepairRate(record: ConformanceRecord, skill: string): number | undefined {
  const schemas = skillNeedsOf(skill)?.schemas ?? [];
  const runs = caseRuns(record).filter((run) => schemas.includes(run.caseId));
  return runs.length ? runs.filter((run) => run.repairs > 0).length / runs.length : undefined;
}

/**
 * Whether this record shows the model calling a function when asked to (the tools case ran and passed). A Skill that is better with
 * lookups but can do without them (the step planner's `search_material`/`read_chunk`, docs/context-selection.md) gets them only then,
 * and otherwise the passages code picked in full. A record from before the case existed has not shown it.
 */
export function callsFunctions(record: ConformanceRecord): boolean {
  const runs = record.runs.filter((run) => run.caseId === TOOLS_CASE_ID);
  return runs.length > 0 && runs.every((run) => run.ok);
}
/**
 * `callsFunctions` for one Skill: a Skill with a tools case of its own (`SKILL_TOOL_CASES`) also needs that case passed, when the record
 * ran it. Its optional tools are offered only then; otherwise it runs the way a route without functions runs it.
 */
export function callsFunctionsFor(record: ConformanceRecord, skill: string): boolean {
  if (!callsFunctions(record)) return false;
  const own = SKILL_TOOL_CASES[skillKey(skill)];
  return (own ? record.runs.filter((run) => run.caseId === own) : []).every((run) => run.ok);
}

export function admittedSkills(record: ConformanceRecord, capabilities: ProviderCapabilities = THIRD_PARTY_CAPABILITIES): string[] {
  const all = caseRuns(record);
  return Object.entries(SKILL_NEEDS).filter(([skill, needs]) => {
    if (capabilityGap(skill, capabilities)) return false;
    if (!needs.schemas.length) {
      const long = all.filter((run) => run.caseId === LONG_TEXT_CASE_ID);
      return Boolean(needs.freeText) && long.length > 0 && long.every((run) => run.ok) && record.passRate >= 0.9;
    }
    const runs = all.filter((run) => needs.schemas.includes(run.caseId));
    if (!needs.schemas.every((schema) => runs.some((run) => run.caseId === schema)) || runs.some((run) => !run.ok)) return false;
    if (needs.tools && all.some((run) => run.caseId === TOOLS_CASE_ID && !run.ok)) return false;
    if (needs.critical) return runs.filter((run) => run.repairs > 0).length / runs.length <= 0.05;
    return record.passRate >= 0.9;
  }).map(([skill]) => skill);
}
