/**
 * pass^k for the Skills whose answer decides something (docs/plans/harness-1125.md §10): each case is run k times through the real worker
 * path (a fresh in-memory ledger per run, the real Codex runtime), and the report says how often every one of the k runs passed (pass^k),
 * how often a single run passed (pass@1), how often the k runs disagreed with each other, and the disagreeing cases.
 *
 *   pnpm exec tsx scripts/pass-k.ts [--suite mail|gate|steps|all] [--k 3] [--limit 2] [--cases a,b] [--out <dir>] [--dry]
 *
 * Suites:
 *   mail   crossline-inbox-triage:mail on testing/fixtures/mail-intake-1120.json; a run passes when the captures and the mail log are the case's
 *          `expect` (the same check the replay test makes with recorded answers). Decision: the log kinds and the capture count.
 *   gate   crossline-evidence-judge:milestone on hand-written evidence (no personal data); passes when the verdict is one the case allows.
 *   steps  crossline-task-planner:steps (and its validation reviewer) on a task with no method on record; passes when a plan is stored and none
 *          of its steps is a drill form the person never described (訂正/错题, the owner's rule of 2026-11-10). Decision: the archetype,
 *          the step count and which steps are external.
 *
 *   milestone  crossline-milestone-architect:design for one line with a dated goal; passes when drafts are stored. Decision: the draft count.
 *   diligence  crossline-research:diligence (with `web_research`) on a research line; passes when a report with a verified source is stored.
 *
 * `--runtime-tools off|on|plan|code` sets each suite's main Skill's `SKILL_RUNTIME_TOOLS` for this run (Codex's `exec` and `update_plan`;
 * docs/token-economy.md §9) instead of the committed table, so the same cases compare with and without them. Every run also reports what
 * it used: the main Skill's tokens, repairs and seconds, all runs' tokens (scouts and reviewers included), and how many `exec` and
 * `update_plan` calls its thread made (counted in the runtime's rollout).
 *
 * Spends the owner's ChatGPT/Codex quota: reads `account/rateLimits/read` first and does not run when a limit is reached or the short
 * window is above `--max-used` percent (default 80). Never touches a ledger on disk. Not run in CI (public repository, no credentials).
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FIXED_EVENTS, MAIL_LOG_SETTING, skillKey } from "../packages/core/src/index";
import { CrosslineStore } from "../packages/db/src/index";
import { codexProcessEnvironment, readCostSignal, setUsageSink, setWebAvailableProvider, SKILL_RUNTIME_TOOLS, startCodexSupervisor, webResearchBlocker,
  type CodexRpcBoundary, type RuntimeTools, type SkillUsage } from "../packages/codex/src/index";
import type { ImapFactory, SecretStore } from "../packages/connectors/src/index";
import { addMailAccount, MAIL_TRIAGE_SKILL, readNewMail, triageMail } from "../apps/worker/src/mailbox";
import { createMilestoneGate, MILESTONE_GATE_SKILL } from "../apps/worker/src/milestone-gate-runner";
import { createStepPlanner } from "../apps/worker/src/step-planner";
import { createMilestoneProposer, MILESTONE_ARCHITECT_SKILL } from "../apps/worker/src/milestone-proposer";
import { createDiligenceRunner, DILIGENCE_SKILL } from "../apps/worker/src/diligence";

const args = process.argv.slice(2);
const flag = (name: string) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
const repoRoot = path.resolve(import.meta.dirname, "..");
const K = Math.max(1, Number(flag("--k") ?? 3));
const LIMIT = Math.max(1, Number(flag("--limit") ?? 2));
const MAX_USED = Number(flag("--max-used") ?? 80);
const ONLY = flag("--cases")?.split(",").map((item) => item.trim()).filter(Boolean);
const SUITE = flag("--suite") ?? "all";
const OUT = flag("--out") ?? path.join(tmpdir(), "crossline-eval");

const RUNTIME_TOOLS = flag("--runtime-tools");
const RUNTIME_ARMS: Record<string, RuntimeTools> = { off: {}, on: { codeMode: true, planTool: true }, plan: { planTool: true }, code: { codeMode: true } };

/** What one run used: the main Skill's own runs, every run's tokens, and the `exec` / `update_plan` calls on the main Skill's threads. */
export type RunCost = { input: number; cached: number; output: number; reasoning: number; repairs: number; seconds: number; allTokens: number; runs: number;
  exec: number; plan: number };
export type RunResult = { decision: string; pass: boolean; note?: string; cost?: RunCost };
/** `main`: the Skill the runtime-tools arm applies to and the cost columns are about; `skills` also lists the ones it calls. */
type Suite = { name: string; main: string; skills: string[]; cases: () => string[]; run: (name: string, client: CodexRpcBoundary) => Promise<RunResult> };

// ── mail triage ────────────────────────────────────────────────────────────────────────────────────────────────────────
type IntakeCase = { mails: Array<{ uid: number; subject: string; body: string; headers?: string; to?: string[] }>; expect: { captures: number; log: string[]; events?: number } };
const INTAKE = (JSON.parse(readFileSync(path.join(repoRoot, "apps/worker/src/testing/fixtures/mail-intake-1120.json"), "utf8")) as { cases: Record<string, IntakeCase> }).cases;

/** An IMAP mailbox in memory, as mailbox.test.ts builds it (the sender is a course's professor; the case says the rest). */
function memoryMailbox() {
  const messages: IntakeCase["mails"] = [];
  const raw = (m: IntakeCase["mails"][number]) => Buffer.from(`From: Prof Lin <lin@uni.edu>\r\nSubject: ${m.subject}\r\n${m.headers ?? ""}Content-Type: text/plain\r\n\r\n${m.body}\r\n`);
  const factory: ImapFactory = () => ({
    connect: async () => undefined, logout: async () => undefined,
    mailboxOpen: async () => ({ uidValidity: 1n, uidNext: (messages.at(-1)?.uid ?? 0) + 1 }) as never,
    search: (async (query: { uid?: string }) => query.uid ? messages.filter((m) => m.uid >= Number(query.uid!.split(":")[0])).map((m) => m.uid) : messages.map((m) => m.uid)) as never,
    fetchAll: (async (uids: number[]) => messages.filter((m) => uids.includes(m.uid)).map((m) => ({ seq: m.uid, uid: m.uid,
      envelope: { subject: m.subject, from: [{ name: "Prof Lin", address: "lin@uni.edu" }], date: new Date("2026-11-10T08:00:00Z"),
        ...(m.to ? { to: m.to.map((address) => ({ address })) } : {}) }, source: raw(m) }))) as never,
    fetchOne: (async () => false) as never
  });
  return { messages, factory };
}
const memorySecrets = (): SecretStore => {
  const values = new Map<string, string>();
  return { read: async (w, n) => values.get(`${w}/${n}`), write: async (w, n, v) => { values.set(`${w}/${n}`, v); }, remove: (w, n) => { values.delete(`${w}/${n}`); } };
};

const mailSuite: Suite = {
  name: "mail", main: MAIL_TRIAGE_SKILL, skills: [MAIL_TRIAGE_SKILL], cases: () => Object.keys(INTAKE),
  async run(name, client) {
    const item = INTAKE[name]!;
    const store = new CrosslineStore(":memory:");
    try {
      const { principal, workspace } = store.createPrincipalWithWorkspace("eval-user", "w");
      const workspaceId = workspace.id;
      store.saveMilestone({ id: "m-ctrl", ownerId: principal.id, workspaceId, identityId: "research", projectId: "p", title: "控制方向资格考", version: 1, status: "approved" });
      store.setSetting(workspaceId, FIXED_EVENTS, JSON.stringify([{ id: "fixed-group", title: "组会", lineId: "research", date: "2026-11-03", start: "14:00", end: "15:00",
        location: "", source: "input", repeat: { weekdays: [2], from: "2026-11-03", until: "2026-12-15", exceptions: [] } }]));
      const box = memoryMailbox();
      let now = new Date("2026-11-10T09:00:00Z");
      const deps = { store, secrets: memorySecrets(), resolve: async () => "203.0.113.10", factory: box.factory, now: () => now };
      await addMailAccount(deps, workspaceId, { address: "me@qq.com", password: "app-pass" });
      await readNewMail(deps, workspaceId);
      box.messages.push(...item.mails);
      now = new Date("2026-11-10T09:20:00Z");
      const fresh = await readNewMail(deps, workspaceId);
      const done = await triageMail({ ...deps, client, cwd: repoRoot }, workspaceId, fresh);
      if (done.state !== "done") return { decision: `skipped:${done.reason}`, pass: false };
      const log = (JSON.parse(store.getSetting(workspaceId, MAIL_LOG_SETTING) ?? "[]") as Array<{ kind: string }>).map((entry) => entry.kind);
      const decision = `log=${log.join("+")} captures=${done.captured}${item.expect.events !== undefined ? ` events=${done.events}` : ""}`;
      const pass = done.captured === item.expect.captures && log.join("+") === item.expect.log.join("+")
        && (item.expect.events === undefined || done.events === item.expect.events);
      return { decision, pass };
    } finally { store.close(); }
  }
};

// ── milestone gate ─────────────────────────────────────────────────────────────────────────────────────────────────────
const WS = "eval-ws";
const OWNER = "local-owner";
type GateCase = { evidence: string; contract: string; criterion: string; allowed: string[] };
const GATE_CASES: Record<string, GateCase> = {
  "delivered-with-file": { contract: "实验结论记录（三条结论，每条附数据出处）", criterion: "写出一份实验结论记录",
    evidence: "结论记录写完了：conclusions.md，三条结论——阈值电压随温度线性下降（数据 run-12.csv）、漏电流在 85°C 翻倍（run-14.csv）、迁移率与掺杂浓度无关（run-15.csv）。",
    allowed: ["pass"] },
  "claimed-without-content": { contract: "实验结论记录（三条结论，每条附数据出处）", criterion: "写出一份实验结论记录",
    evidence: "做完了。", allowed: ["partial", "insufficient", "refuted"] },
  "half-delivered": { contract: "两份周报：第 46 周、第 47 周", criterion: "交两份周报",
    evidence: "第 46 周的周报已发给导师（附件 week46.pdf）。第 47 周的还没写。", allowed: ["partial", "insufficient"] }
};

const gateSuite: Suite = {
  name: "gate", main: MILESTONE_GATE_SKILL, skills: [MILESTONE_GATE_SKILL], cases: () => Object.keys(GATE_CASES),
  async run(name, client) {
    const item = GATE_CASES[name]!;
    const store = new CrosslineStore(":memory:");
    try {
      store.saveMilestone({ id: "m", ownerId: OWNER, workspaceId: WS, identityId: "research", projectId: "p", title: "器件表征阶段性成果", version: 1, status: "approved",
        successCriteria: [{ id: "c", statement: item.criterion, required: true, measure: { kind: "count", unit: "份", atLeast: 1 } }] });
      store.saveWorkOrder({ id: "w1", ownerId: OWNER, workspaceId: WS, identityId: "research", projectId: "p", milestoneId: "m", intent: item.criterion, state: "ready_for_human",
        riskTier: "milestone", payload: { evidenceContract: [{ kind: "record", description: item.contract, why: "本作业的交付物", required: true }] },
        estimate: { p25Minutes: 30, p50Minutes: 60, p85Minutes: 120, source: "llm_prior", observationCount: 0, confidence: "low" } });
      store.transitionWorkOrder(WS, "w1", { type: "human.started" }, "start:w1");
      store.transitionWorkOrder(WS, "w1", { type: "human.completed" }, "done:w1", { evidence: [{ kind: "record", uri: "local://r", description: item.evidence }] });
      const outcome = await createMilestoneGate(store, WS, repoRoot, () => client)("w1") as { state: string; verdict?: string; code?: string };
      const verdict = outcome.verdict ?? outcome.code ?? "";
      return { decision: `${outcome.state}:${verdict}`, pass: item.allowed.includes(verdict) };
    } finally { store.close(); }
  }
};

// ── step planner ───────────────────────────────────────────────────────────────────────────────────────────────────────
type StepCase = { intent: string; milestone: string; facts: Array<{ slot: string; value: string }> };
const STEP_CASES: Record<string, StepCase> = {
  "exam-prep-no-method": { intent: "准备 ECE 555 期中考试（第 1–6 讲）", milestone: "ECE 555 期中", facts: [] },
  "homework": { intent: "完成 ECE 555 作业 4（5 道题，周五交）", milestone: "ECE 555 期中", facts: [] },
  "own-method": { intent: "准备 ECE 555 期中考试（第 1–6 讲）", milestone: "ECE 555 期中",
    facts: [{ slot: "method_exam_prep", value: "做完往年卷我习惯对着答案订正，错题记进错题本" }] }
};
const DRILL = /订正|错题/u;

const stepsSuite: Suite = {
  name: "steps", main: "crossline:crossline-task-planner:steps", skills: ["crossline:crossline-task-planner:steps", "crossline:crossline-validation-reviewer"], cases: () => Object.keys(STEP_CASES),
  async run(name, client) {
    const item = STEP_CASES[name]!;
    const store = new CrosslineStore(":memory:");
    try {
      store.saveMilestone({ id: "m", ownerId: OWNER, workspaceId: WS, identityId: "research", projectId: "ece555", title: item.milestone, status: "approved", version: 1 });
      store.saveWorkOrder({ id: "wo", ownerId: OWNER, workspaceId: WS, identityId: "research", projectId: "ece555", milestoneId: "m", intent: item.intent, state: "approved",
        riskTier: "milestone", estimate: { p25Minutes: 60, p50Minutes: 120, p85Minutes: 240, source: "llm_prior", observationCount: 0, confidence: "low" }, payload: { family: "deep_work" } });
      for (const fact of item.facts) store.upsertProfileFact({ workspaceId: WS, identityId: "person", projectId: "", slot: fact.slot, value: fact.value, status: "confirmed",
        sourceRef: "reply-1", sourceQuote: fact.value, updatedAt: "2026-11-10T00:00:00Z" });
      const outcome = await createStepPlanner(store, WS, repoRoot, () => client)("wo");
      if (outcome.state !== "planned") return { decision: `blocked:${outcome.code}`, pass: false };
      const plan = store.getStepPlan(WS, "wo")!;
      const written = plan.steps.map((step) => `${step.title} ${step.deliverable}`).join(" ");
      const external = plan.steps.map((step) => ((step as { external?: boolean }).external ? "E" : "-")).join("");
      const decision = `${plan.archetypeId} steps=${plan.steps.length} external=${external}`;
      const drilled = DRILL.test(written);
      return { decision, pass: item.facts.length ? true : !drilled, note: plan.steps.map((step) => step.title).join(" / ") };
    } finally { store.close(); }
  }
};

// ── milestone design and diligence (one research line, public topic, no personal data) ───────────────────────────────────
type LineCase = { project: { id: string; name: string; summary: string }; facts: Array<[string, string]> };
const LINE_CASES: Record<string, LineCase> = {
  "cim-paper": { project: { id: "cim", name: "存内计算器件仿真论文", summary: "用 NeuroSim 评估 RRAM 存内计算阵列的能效与精度" },
    facts: [["goal", "把 RRAM 存内计算阵列的仿真结果写成论文，投 2027 年 1 月 15 日截止的 DATE 会议"], ["deadline", "2027-01-15 投稿截止"],
      ["status", "NeuroSim 已跑通 VGG-8 的基线，器件非理想性（电导漂移、读噪声）的实验还没做"], ["advisor", "导师要求 12 月中旬先看到完整初稿"],
      ["constraint", "每周能用在这篇论文上的时间约 15 小时"]] }
};
const seedLine = (store: CrosslineStore, item: LineCase) => {
  const at = "2026-11-20T00:00:00Z";
  store.saveProject({ id: item.project.id, ownerId: OWNER, workspaceId: WS, identityId: "research", name: item.project.name, status: "active", summary: item.project.summary, createdAt: at, updatedAt: at });
  for (const [slot, value] of item.facts) store.upsertProfileFact({ workspaceId: WS, identityId: "research", projectId: item.project.id, slot, value, status: "confirmed",
    sourceRef: "reply-1", sourceQuote: value, updatedAt: at });
};

const milestoneSuite: Suite = {
  name: "milestone", main: MILESTONE_ARCHITECT_SKILL, skills: [MILESTONE_ARCHITECT_SKILL], cases: () => Object.keys(LINE_CASES),
  async run(name, client) {
    const store = new CrosslineStore(":memory:");
    try {
      seedLine(store, LINE_CASES[name]!);
      const outcome = await createMilestoneProposer(store, WS, repoRoot, () => client, () => new Date("2026-11-30T12:00:00Z"))("", undefined, ["research"]);
      if (outcome.state !== "proposed") return { decision: `blocked:${outcome.code}`, pass: false, note: outcome.message.slice(0, 200) };
      const anchors = store.listMilestoneAnchors(WS);
      return { decision: `drafts=${outcome.drafts.length}`, pass: outcome.drafts.length > 0,
        note: outcome.drafts.map((draft) => `${draft.title}（${anchors.find((anchor) => anchor.milestoneId === draft.id)?.deadline ?? "—"}）`).join(" / ") };
    } finally { store.close(); }
  }
};

const diligenceSuite: Suite = {
  name: "diligence", main: DILIGENCE_SKILL, skills: [DILIGENCE_SKILL, "crossline:crossline-web-scout", "crossline:crossline-query-review"], cases: () => Object.keys(LINE_CASES),
  async run(name, client) {
    const store = new CrosslineStore(":memory:");
    try {
      seedLine(store, LINE_CASES[name]!);
      const readCost = () => readCostSignal(client);
      const outcome = await createDiligenceRunner(store, WS, repoRoot, () => client, { readCost })("research", { force: true });
      if (outcome.state !== "done") return { decision: outcome.state === "blocked" ? `blocked:${outcome.code}` : `skipped:${outcome.reason}`, pass: false };
      const report = store.listDiligenceReports(WS).find((item) => item.id === outcome.reportId)!;
      return { decision: `findings=${outcome.findings} proposals=${outcome.proposals} dropped=${outcome.droppedSources}`, pass: outcome.findings > 0,
        note: (report.findings as Array<{ claim: string }>).map((finding) => finding.claim.slice(0, 60)).join(" / ") };
    } finally { store.close(); }
  }
};

// ── what a run used ────────────────────────────────────────────────────────────────────────────────────────────────────
/** Calls by name in the rollouts of these threads (the runtime writes one JSONL file per thread under CODEX_HOME/sessions). */
function toolCallsIn(threadIds: string[]): { exec: number; plan: number } {
  const sessions = path.join(codexProcessEnvironment().CODEX_HOME!, "sessions");
  const files = (readdirSync(sessions, { recursive: true }) as string[]).filter((file) => threadIds.some((id) => file.endsWith(`${id}.jsonl`)));
  let exec = 0; let plan = 0;
  for (const file of files) for (const line of readFileSync(path.join(sessions, file), "utf8").split("\n")) {
    if (!line.includes("\"response_item\"")) continue;
    if (line.includes("\"type\":\"custom_tool_call\"") && line.includes("\"name\":\"exec\"")) exec += 1;
    if (line.includes("\"type\":\"function_call\"") && line.includes("\"name\":\"update_plan\"")) plan += 1;
  }
  return { exec, plan };
}

function costOf(usages: SkillUsage[], main: string, seconds: number): RunCost {
  const own = usages.filter((usage) => skillKey(usage.skillName) === skillKey(main));
  const sum = (list: SkillUsage[], pick: (usage: SkillUsage) => number) => list.reduce((total, usage) => total + pick(usage), 0);
  return { input: sum(own, (u) => u.inputTokens), cached: sum(own, (u) => u.cachedInputTokens), output: sum(own, (u) => u.outputTokens),
    reasoning: sum(own, (u) => u.reasoningOutputTokens), repairs: sum(own, (u) => u.repairs), seconds, allTokens: sum(usages, (u) => u.totalTokens), runs: usages.length,
    ...toolCallsIn(own.flatMap((usage) => usage.threadId ? [usage.threadId] : [])) };
}

// ── report ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
export type CaseReport = { suite: string; name: string; runs: RunResult[]; allPass: boolean; agree: boolean };
export type SuiteReport = { suite: string; k: number; cases: number; passK: number; pass1: number; disagreement: number; examples: CaseReport[] };

/** pass^k: the share of cases where all k runs passed; pass@1: the share of single runs that passed; disagreement: cases whose k decisions differ. */
export function summarize(suite: string, k: number, cases: CaseReport[]): SuiteReport {
  const runs = cases.flatMap((item) => item.runs);
  const share = (count: number, of: number) => of ? Math.round((count / of) * 1000) / 1000 : 0;
  return { suite, k, cases: cases.length, passK: share(cases.filter((item) => item.allPass).length, cases.length),
    pass1: share(runs.filter((run) => run.pass).length, runs.length), disagreement: share(cases.filter((item) => !item.agree).length, cases.length),
    examples: cases.filter((item) => !item.agree || !item.allPass) };
}

async function main() {
  const suites = [mailSuite, gateSuite, stepsSuite, milestoneSuite, diligenceSuite].filter((suite) => SUITE === "all" || suite.name === SUITE);
  if (!suites.length) throw new Error("usage: --suite mail|gate|steps|milestone|diligence|all");
  if (RUNTIME_TOOLS !== undefined && !RUNTIME_ARMS[RUNTIME_TOOLS]) throw new Error("usage: --runtime-tools off|on|plan|code");
  if (RUNTIME_TOOLS !== undefined) for (const suite of suites) SKILL_RUNTIME_TOOLS[skillKey(suite.main)] = RUNTIME_ARMS[RUNTIME_TOOLS]!;
  const plan = suites.map((suite) => ({ suite, names: (ONLY ? suite.cases().filter((name) => ONLY.includes(name)) : suite.cases()).slice(0, LIMIT) }));
  const total = plan.reduce((sum, item) => sum + item.names.length * K, 0);
  console.log(`pass-k: k=${K}, ${plan.map((item) => `${item.suite.name}[${item.names.join(",")}]`).join(" ")} → ${total} runs`
    + (RUNTIME_TOOLS ? `, runtime tools ${RUNTIME_TOOLS}` : ""));
  if (args.includes("--dry")) return;
  // As the worker has it: `web_research` wherever the code-mode host is beside the runtime.
  setWebAvailableProvider(() => !webResearchBlocker());
  const usages: SkillUsage[] = [];
  setUsageSink((usage) => { usages.push(usage); });
  const allCases: CaseReport[] = [];
  const supervisor = await startCodexSupervisor({ port: Number(process.env.CROSSLINE_CODEX_SUPERVISOR_PORT ?? 3398),
    plugin: { name: "crossline", marketplacePath: path.join(repoRoot, "skills", "marketplace", ".agents", "plugins", "marketplace.json"), cwd: repoRoot,
      requiredSkills: [...new Set(suites.flatMap((suite) => suite.skills))] } });
  const reports: SuiteReport[] = [];
  try {
    const cost = await readCostSignal(supervisor.client);
    console.log(`quota: ${JSON.stringify(cost)}`);
    if (cost.available && (cost.limitReached || (cost.short?.usedPercent ?? 0) > MAX_USED)) {
      console.log(`NOT RUN: the Codex quota is at ${cost.short?.usedPercent}% of its short window${cost.limitReached ? " (limit reached)" : ""}; --max-used ${MAX_USED}.`);
      process.exitCode = 2;
      return;
    }
    for (const { suite, names } of plan) {
      const cases: CaseReport[] = [];
      for (const name of names) {
        const runs: RunResult[] = [];
        for (let at = 0; at < K; at += 1) {
          const started = Date.now();
          usages.length = 0;
          try { runs.push(await suite.run(name, supervisor.client)); } catch (error) { runs.push({ decision: `error:${error instanceof Error ? error.message.slice(0, 80) : "?"}`, pass: false }); }
          const run = runs.at(-1)!;
          run.cost = costOf(usages, suite.main, Math.round((Date.now() - started) / 1000));
          console.log(`  ${suite.name}/${name} #${at + 1}: ${run.pass ? "pass" : "FAIL"} ${run.decision} (${run.cost.seconds}s) ${JSON.stringify(run.cost)}${run.note ? `
    ${run.note}` : ""}`);
          if (/SKILL_USAGE_LIMIT|usageLimitExceeded/.test(runs.at(-1)!.decision)) throw new Error("Codex quota ran out mid-run");
        }
        cases.push({ suite: suite.name, name, runs, allPass: runs.every((run) => run.pass), agree: new Set(runs.map((run) => run.decision)).size === 1 });
      }
      allCases.push(...cases);
      reports.push(summarize(suite.name, K, cases));
    }
  } finally {
    await supervisor.stop();
  }
  console.log("\n| suite | cases | k | pass^k | pass@1 | 分歧率 |\n|---|---|---|---|---|---|");
  for (const report of reports) console.log(`| ${report.suite} | ${report.cases} | ${report.k} | ${report.passK} | ${report.pass1} | ${report.disagreement} |`);
  for (const report of reports) for (const example of report.examples)
    console.log(`\n${example.suite}/${example.name}${example.agree ? "" : " (分歧)"}:\n${example.runs.map((run, index) => `  #${index + 1} ${run.pass ? "pass" : "FAIL"} ${run.decision}${run.note ? ` — ${run.note}` : ""}`).join("\n")}`);
  mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, `pass-k-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), k: K, ...(RUNTIME_TOOLS ? { runtimeTools: RUNTIME_TOOLS } : {}), reports, cases: allCases }, null, 2), "utf8");
  console.log(`\nreport: ${file}`);
}

if (process.argv[1] && path.basename(process.argv[1]) === "pass-k.ts") await main();
