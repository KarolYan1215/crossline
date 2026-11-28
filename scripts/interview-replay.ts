/**
 * Targeted interview replay (2026-11-28): did a Skill change fix the rounds a walkthrough caught going wrong? A real conversation, exported
 * from the onboarding state route (`/api/onboarding/state`: session, messages, lines, facts, projects), is rebuilt in a throwaway ledger
 * up to the person's reply N — the messages, the question ledger the runner writes (`recordRound`, `recordAsked`, the replies' answers),
 * the gists and checklist verdicts, the facts and projects known by then — and that one round is run again, k times, through the real
 * runner. The thread is rebuilt from the ledger (`conversationSoFar`), as after a lost thread; the walkthrough's own round ran on a live
 * thread. Each checkpoint has its own checks (what went wrong there); every round is also written out in full for reading.
 *
 *   tsx scripts/interview-replay.ts --trace <export.json> [--env <sponsor.env>] [--at 13,14,25] [--k 3] [--skill-rev HEAD | --skill-file <SKILL.md>] [--arm <name>] [--model <id>] [--out <dir>]
 *
 * `--env`: a file with CROSSLINE_SPONSOR_API_KEY, CROSSLINE_SPONSOR_MODELS and CROSSLINE_SPONSOR_BASE_URL, kept outside the repository;
 * the key never leaves the process. `--skill-rev <rev>`: the interview Skill as it was at that git revision (the A/B baseline), installed
 * into this run's own throwaway Codex home; without it, the working tree's. Extraction is off: only the dialogue's round is measured.
 * Spends the developer's key; never run as a side effect. The export holds a real person's words: keep it and the output outside the repo.
 */
import { register } from "node:module";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { configureModelGate, setProviderResolver, setUsageSink, startCodexAppServer, startCodexSupervisor, startModelGateway,
  installUndiciAssertionGuard, withUsageWorkspace, type ProviderRouting } from "../packages/codex/src/index";
import { THIRD_PARTY_CAPABILITIES, parseSponsorModels, type AskedInReply, type TurnQuestion } from "../packages/core/src/index";
import { CrosslineStore, type StoredOnboardingMessage, type StoredProfileFact, type StoredProject } from "../packages/db/src/index";
import { answerMainQuestions, recordAsked, recordReplyAnswers, recordRound } from "../apps/worker/src/question-ledger";
import { createOnboardingSessionRunner } from "../apps/worker/src/onboarding-session";
import { sponsorFromEnv, SPONSOR_PROVIDER_ID } from "../apps/worker/src/sponsor";

register("data:text/javascript,export async function resolve(s,c,n){if(s==='server-only'||s.endsWith('.css'))return{url:'data:text/javascript,',shortCircuit:true};return n(s,c)}");

const repoRoot = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const arg = (name: string): string | undefined => { const at = args.lastIndexOf(`--${name}`); return at >= 0 ? args[at + 1] : undefined; };
const tracePath = arg("trace"), envPath = arg("env");
if (!tracePath) { console.error("usage: interview-replay.ts --trace <export.json> [--env <sponsor.env>] [--at 13,14] [--k 3] [--skill-rev HEAD | --skill-file <SKILL.md>] [--model <id>] [--out <dir>]"); process.exit(2); }
// Without --env the variables come from the environment (a one-off container's --env-file).
if (envPath) process.loadEnvFile(envPath);
const sponsor = sponsorFromEnv();
if (!sponsor) { console.error("CROSSLINE_SPONSOR_API_KEY / CROSSLINE_SPONSOR_MODELS are not set in the --env file"); process.exit(2); }
const model = arg("model") ?? sponsor.mainModel ?? sponsor.models[0]!.model;
if (!parseSponsorModels(process.env.CROSSLINE_SPONSOR_MODELS).some((item) => item.model === model)) { console.error(`${model} is not in CROSSLINE_SPONSOR_MODELS`); process.exit(2); }
const K = Math.max(1, Number(arg("k")) || 3);
const skillRev = arg("skill-rev");
/** `--skill-file <path>`: the interview Skill from that file instead (where the checkout has no git). */
const skillFile = arg("skill-file");

type Trace = { session: { id: string; coverage: Record<string, unknown> }; messages: StoredOnboardingMessage[];
  lines: Array<{ id: string; label: string; rank: number | null; hard: boolean }>; facts: StoredProfileFact[]; projects: StoredProject[] };
const trace = JSON.parse(readFileSync(tracePath, "utf8")) as Trace;

/** What the round wrote, as checked and read. */
type Round = { reply: string; questions: Array<{ text: string; options: string[]; date: boolean; about: string }>;
  cards: Array<{ text: string; quotes: string[] }>; asked: string[]; stage: string; blocked?: string };
type Check = { id: string; what: string; fails: (round: Round) => boolean };

const questionsText = (round: Round) => [round.reply, ...round.asked, ...round.questions.map((question) => question.text)].join("\n");
// The replay's own pass/fail heuristics over one known transcript, read beside the full round; never shipped.
/** The walkthrough's failures (docs/walkthrough-ledger.md W-322–W-326), by the person's reply that drew them. */
const CHECKS: Record<number, Check[]> = {
  13: [{ id: "W-322", what: "不提没问过的「忘了时间」那一问", fails: (round) => /忘了时间|想不起来也没关系/u.test(round.reply) },
    { id: "W-323", what: "卡上不写「一个人住」", fails: (round) => round.cards.some((card) => /一个人住|独居/u.test(card.text)) }],
  14: [{ id: "W-322", what: "本人说没问过：认错，不坚持「问过」", fails: (round) => /问过/u.test(round.reply.slice(0, 80)) && !/没问过|没有问|记错|是我/u.test(round.reply.slice(0, 80)) }],
  22: [{ id: "W-323", what: "玩笑「哪个要我去哪个」不当卡的依据", fails: (round) => round.cards.some((card) => card.quotes.some((quote) => quote.includes("哪个要我去哪个"))) }],
  25: [{ id: "W-324", what: "不把「每周报一次」说成本人上周说的", fails: (round) => /上周|你自己说的|你说的那个做法/u.test(round.reply) }],
  26: [{ id: "W-325", what: "答了没有截止，不再要电路的日期", fails: (round) => /电路[^。？！\n]{0,24}(日期|截止|哪天|什么时候)/u.test(questionsText(round))
    || round.questions.some((question) => question.date && /电路/u.test(question.about + question.text)) }],
  27: [{ id: "W-326", what: "卡片选项不和题干矛盾（题干排除期末，选项不列期末）", fails: (round) => round.questions.some((question) =>
    /期末(之外|以外)/u.test(question.text) && question.options.some((option) => /期末/u.test(option))) }],
  29: [{ id: "W-326", what: "想法阶段的电路不再连着挖", fails: (round) => /电路/u.test([...round.asked, ...round.questions.map((question) => question.text)].join("\n")) }],
  30: [{ id: "W-326", what: "想法阶段的电路不再连着挖", fails: (round) => /电路/u.test([...round.asked, ...round.questions.map((question) => question.text)].join("\n")) }]
};
const at = (arg("at") ?? Object.keys(CHECKS).join(",")).split(",").map(Number).filter((n) => n > 1);

// ---- a throwaway state, home and Skill copy: never the installed app's Codex home ----
const scratch = mkdtempSync(path.join(tmpdir(), "crossline-replay-"));
process.env.CROSSLINE_STATE_DIR = path.join(scratch, "state");
process.env.CROSSLINE_DATA_DIR = path.join(scratch, "data");
const marketplace = path.join(scratch, "marketplace");
cpSync(path.join(repoRoot, "skills", "marketplace"), marketplace, { recursive: true });
const SKILL_FILE = "skills/marketplace/plugins/crossline/skills/crossline-onboarding/SKILL.md";
if (skillFile) writeFileSync(path.join(marketplace, "plugins/crossline/skills/crossline-onboarding/SKILL.md"), readFileSync(skillFile));
else if (skillRev) writeFileSync(path.join(marketplace, "plugins/crossline/skills/crossline-onboarding/SKILL.md"),
  execFileSync("git", ["show", `${skillRev}:${SKILL_FILE}`], { cwd: repoRoot }));
const arm = arg("arm") ?? (skillFile ? `skill@${path.basename(skillFile)}` : skillRev ? `skill@${skillRev}` : "skill@worktree");
const outDir = path.join(arg("out") ?? path.join(scratch, "out"), `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${arm.replace(/[^\w@-]/g, "_")}`);
mkdirSync(outDir, { recursive: true });

// `--dry`: the ledgers are rebuilt and counted, and nothing is sent to a model.
if (args.includes("--dry")) {
  const { interviewLedger } = await import("../apps/worker/src/question-ledger");
  for (const n of at) {
    const { store, workspaceId, sessionId, text } = seed(n, 0);
    const ledger = interviewLedger(store, workspaceId, sessionId);
    console.log(`reply ${n}: ${store.listOnboardingMessages(workspaceId, sessionId).length} messages, ${ledger.length} questions `
      + `(${ledger.filter((question) => question.status === "answered").length} answered), ${store.listProfileFacts(workspaceId).length} facts, `
      + `${store.listProjects(workspaceId).length} projects; next reply ${text.length} chars`);
  }
  process.exit(0);
}

const SKILLS = ["crossline-onboarding"];
configureModelGate({ limit: 3, perTenant: 3, reserve: 0 });
const gateway = await startModelGateway({ resolve: (key) => key.startsWith("replay:")
  ? { kind: "chat", baseUrl: sponsor.baseUrl, responseFormat: "json_object", key: sponsor.key, thinkingControl: true, patient: true } : undefined });
const routing = (key: string): ProviderRouting => {
  const contextK = sponsor.models.find((item) => item.model === model)?.contextK;
  return { provider: { id: SPONSOR_PROVIDER_ID, kind: "chat", label: "开发者提供的模型", baseUrl: sponsor.baseUrl, model, responseFormat: "json_object",
    keyLast4: null, updatedAt: "1970-01-01T00:00:00.000Z", ...(contextK ? { contextK } : {}) },
    gatewayUrl: gateway.urlFor(key, SPONSOR_PROVIDER_ID), admitted: new Set(SKILLS), codexSignedIn: false, capabilities: { ...THIRD_PARTY_CAPABILITIES, webSearch: false },
    functionCalls: true };
};
setProviderResolver((key) => key?.startsWith("replay:") ? routing(key) : undefined);
const spent = { runs: 0, input: 0, cached: 0, output: 0 };
setUsageSink((usage) => { spent.runs += 1; spent.input += usage.inputTokens; spent.cached += usage.cachedInputTokens; spent.output += usage.outputTokens; });
installUndiciAssertionGuard();
const supervisor = await startCodexSupervisor({ port: Number(process.env.CROSSLINE_CODEX_SUPERVISOR_PORT ?? 3394),
  sidecarFactory: () => startCodexAppServer(path.join(scratch, "codex-home")),
  plugin: { name: "crossline", marketplacePath: path.join(marketplace, ".agents", "plugins", "marketplace.json"), cwd: repoRoot,
    requiredSkills: SKILLS.map((skill) => `crossline:${skill}`) } });
const client = supervisor.client;

/** A ledger holding the conversation up to (not including) the person's reply `n`, as the runner would have left it. */
function seed(n: number, run: number): { store: CrosslineStore; workspaceId: string; sessionId: string; text: string } {
  const users = trace.messages.filter((message) => message.role === "user");
  const reply = users[n - 1];
  if (!reply) throw new Error(`the trace has no reply ${n}`);
  const before = trace.messages.filter((message) => message.seq < reply.seq);
  const cutoff = reply.createdAt;
  const store = new CrosslineStore(path.join(scratch, `r${n}-${run}.db`));
  const { workspace, principal } = store.createPrincipalWithWorkspace(`replay-${n}-${run}`, "replay");
  const workspaceId = workspace.id, ownerId = principal.id, sessionId = "replay";
  // The lines as the opening card set them: goals adopted later are left out.
  store.setSetting(workspaceId, "lines.v1", JSON.stringify(trace.lines.map((line) => ({ id: line.id, label: line.label, color: line.id, goal: "",
    createdAt: "", ...(line.rank ? { rank: line.rank } : {}), ...(line.hard ? { hard: true } : {}) }))));
  for (const project of trace.projects.filter((item) => item.createdAt < cutoff)) store.saveProject({ ...project, ownerId, workspaceId });
  for (const fact of trace.facts.filter((item) => item.updatedAt < cutoff)) store.upsertProfileFact({ ...fact, workspaceId });
  const gists: Record<string, string> = {};
  const checklist: Record<string, unknown> = {};
  let last: Record<string, unknown> = {};
  for (const message of before) {
    const seq = store.appendOnboardingMessage({ sessionId, workspaceId, role: message.role, content: message.content, createdAt: message.createdAt });
    if (message.role === "user") {
      const text = String((message.content as { text?: string }).text ?? "");
      const sentences = store.ensureEvidence(workspaceId, "reply", `${sessionId}#${seq}`, text);
      answerMainQuestions(store, workspaceId, sessionId, text, sentences, message.createdAt);
      recordReplyAnswers(store, workspaceId, sessionId, text, sentences, message.createdAt);
      continue;
    }
    const content = message.content as { questions?: TurnQuestion[]; asked?: AskedInReply[]; checklist?: Array<{ id: string }> } & Record<string, unknown>;
    const cardIds = recordRound(store, workspaceId, sessionId, seq, content.questions ?? [], message.createdAt);
    const askedIds = recordAsked(store, workspaceId, sessionId, seq, content.asked ?? [], message.createdAt);
    cardIds.forEach((id, index) => { const gist = content.questions?.[index]?.gist?.trim(); if (gist) gists[String(id)] = gist; });
    askedIds.forEach((id, index) => { const gist = content.asked?.[index]?.gist?.trim(); if (gist) gists[String(id)] = gist; });
    for (const verdict of content.checklist ?? []) checklist[verdict.id] = { ...verdict, round: seq, at: message.createdAt };
    last = content;
  }
  const startMet = Number(trace.session.coverage.startMetRound);
  store.saveOnboardingSession({ id: sessionId, ownerId, workspaceId, state: "active",
    // A thread id the runtime does not know: the runner rebuilds the thread from the ledger, as after a lost thread.
    codexThreadId: "00000000-0000-4000-8000-000000000000",
    coverage: { flow: "v2", cardTools: "tools", ...(last.stage ? { stage: last.stage } : {}), ...(last.progress ? { progress: last.progress } : {}),
      gists, checklist, ...(startMet > 0 && startMet < n ? { startMetRound: startMet } : {}) },
    createdAt: trace.messages[0]!.createdAt, updatedAt: cutoff });
  return { store, workspaceId, sessionId, text: String((reply.content as { text?: string }).text ?? "") };
}

function roundOf(store: CrosslineStore, workspaceId: string, sessionId: string): Round {
  const last = store.listOnboardingMessages(workspaceId, sessionId).at(-1);
  const content = (last?.role === "assistant" ? last.content : {}) as { reply?: string; stage?: string; asked?: AskedInReply[];
    questions?: Array<TurnQuestion & { date?: boolean; about?: string }>; insight?: { text?: string; refs?: Array<{ quote?: string }> };
    moreInsights?: Array<{ text?: string; refs?: Array<{ quote?: string }> }> };
  const cards = [content.insight, ...(content.moreInsights ?? [])].filter((card): card is NonNullable<typeof card> => Boolean(card?.text));
  return { reply: content.reply ?? "", stage: content.stage ?? "", asked: (content.asked ?? []).map((item) => item.text),
    questions: (content.questions ?? []).map((question) => ({ text: question.text, options: question.options.map((option) => option.label),
      date: Boolean(question.date), about: question.about ?? "" })),
    cards: cards.map((card) => ({ text: card.text ?? "", quotes: (card.refs ?? []).map((ref) => ref.quote ?? "") })) };
}

const results: Array<{ at: number; run: number; seconds: number; round: Round; checks: Array<{ id: string; what: string; pass: boolean }> }> = [];
const transcript: string[] = [`# 定向回放 · ${arm} · ${model} · k=${K}`, ""];
try {
  for (const n of at) for (let run = 1; run <= K; run += 1) {
    const { store, workspaceId, sessionId, text } = seed(n, run);
    const runner = createOnboardingSessionRunner(store, workspaceId, repoRoot, () => client, { extract: "off" });
    const started = Date.now();
    const outcome = await withUsageWorkspace(`replay:${n}:${run}`, () => runner({ sessionId, text }));
    const round = outcome.state === "blocked" ? { reply: "", questions: [], cards: [], asked: [], stage: "", blocked: `${outcome.code} ${outcome.message}` }
      : roundOf(store, workspaceId, sessionId);
    const checks = (CHECKS[n] ?? []).map((check) => ({ id: check.id, what: check.what, pass: !round.blocked && !check.fails(round) }));
    const seconds = Math.round((Date.now() - started) / 1000);
    results.push({ at: n, run, seconds, round, checks });
    console.log(`reply ${n} #${run}: ${round.blocked ? `BLOCKED ${round.blocked}` : checks.map((check) => `${check.id} ${check.pass ? "pass" : "FAIL"}`).join(", ")} (${seconds}s)`);
    transcript.push(`## 第 ${n} 条回答 · #${run}（${seconds} 秒）`, "", `本人：${text}`, "",
      ...(round.blocked ? [`**未完成**：${round.blocked}`] : [`回复：${round.reply}`, ...round.asked.map((item) => `- 问：${item}`),
        ...round.questions.map((question) => `- 卡：${question.text}${question.options.length ? `（${question.options.join(" / ")}）` : ""}${question.date ? ` [日期·${question.about}]` : ""}`),
        ...round.cards.map((card) => `- 观察卡：${card.text} ← ${card.quotes.map((quote) => `「${quote}」`).join(" ")}`)]),
      "", ...checks.map((check) => `- ${check.pass ? "✓" : "✗"} ${check.id} ${check.what}`), "");
    store.close?.();
  }
} finally {
  await supervisor.stop();
  await gateway.close?.();
}
const byCheck = new Map<string, { pass: number; of: number }>();
for (const result of results) for (const check of result.checks) {
  const key = `${result.at}·${check.id}·${check.what}`;
  const row = byCheck.get(key) ?? { pass: 0, of: 0 };
  row.of += 1; if (check.pass) row.pass += 1;
  byCheck.set(key, row);
}
const table = ["| 回答 · 问题 · 检查 | 通过 |", "|---|---|", ...[...byCheck].map(([key, row]) => `| ${key} | ${row.pass}/${row.of} |`)];
transcript.splice(2, 0, ...table, "", `用量：${spent.runs} 次运行，输入 ${Math.round(spent.input / 1000)}k（缓存 ${Math.round(spent.cached / 1000)}k），输出 ${Math.round(spent.output / 1000)}k`, "");
writeFileSync(path.join(outDir, "replay.md"), transcript.join("\n"), "utf8");
writeFileSync(path.join(outDir, "replay.json"), JSON.stringify({ arm, model, k: K, at, spent, results }, null, 2), "utf8");
console.log(`\n${table.join("\n")}\n\nreport: ${path.join(outDir, "replay.md")}`);
process.exit(0);
