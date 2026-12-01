"use client";

import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { interviewServed } from "@crossline/core";
import { DateBatchCard } from "./date-batch-card";
import { FileReadList } from "./file-read-list";
import { InsightCard } from "./insight-card";
import { DiligencePanel } from "./diligence-panel";
import { TranscriptionCard, type TranscriptionStatus } from "./transcription-card";
import { QuestionCard } from "./question-card";
import { cardReplyLines, NO_CARD_ANSWERS, ProfileCards, type CardAnswers } from "./profile-cards";
import { StageBar } from "./portrait-panel";
import { LeftColumn } from "./left-column";
import { chooseFromFolder, collectDropped, uploadInParallel, type PickedFolder } from "./upload-queue";
import { StageView } from "./stage-view";
import { FirstHint } from "../ui/first-hint";
import { OpeningCard, openingReply, type OpeningAnswer } from "./opening-card";
import { announceRound, FailureDetail, TurnProgress } from "./turn-progress";
import { AssessCard } from "./assess-card";
import { QuotaNotice } from "./quota-notice";
import { withLink } from "./rich-text";
import { Markdown } from "../ui/markdown";
import { tFor } from "../../lib/i18n";
import { useLocale } from "../locale-context";
import { useUploadCheck } from "../upload-limits";
import { VoiceField } from "../ui/voice/voice-input";
import { ModelPicker } from "./model-picker";
import { cardPrefixes, cardsOf, insightKey, oneLine, openCard, pendingCards, repliesAfter, splitReply, wholeFold } from "./transcript";
import { Receipt } from "./receipt";
import { FinishButton } from "./finish-button";
import { ResearchPanel } from "./research-panel";
import { composeAnswers, type Answer, type AssistantTurn, type DocumentRow, type Message, type OnboardingState } from "./onboarding-types";

const ACCEPT = ".pdf,.docx,.txt,.md,.csv,.json,.jsonl,.zst,.png,.jpg,.jpeg,.gif,.webp,.m4a,.mp3,.wav,.aac,.ogg,.flac";

/** Put in front of the tab's title when a round lands while the page is hidden (translated where it is used). */
const NEW_ROUND_MARK = "● 新问题 · ";

/** A rating's word, for an observation's one-line record. */
const VERDICT = { fits: "准", partial: "部分对", off: "不准" } as const;

const asTurn = (message: Message): AssistantTurn | undefined =>
  message.role === "assistant" ? message.content as AssistantTurn : undefined;
const userText = (message: Message) => String((message.content as { text?: string }).text ?? "");

/**
 * The interview screen (docs/onboarding-v3.md): materials and decisions on the left, the conversation in the middle, and on the right
 * what the answers are building, one picture per stage.
 *
 * The conversation lives in the ledger, so this component holds only what is in flight — the answers being
 * composed, a turn that is running, an upload — and re-reads everything else. Reloading the page, or opening
 * it on another device, picks the interview up exactly where it stopped.
 */
export function OnboardingWorkspace({ line, calendarGuide }: { line?: string | undefined; calendarGuide?: string | undefined }) {
  const locale = useLocale();
  const t = tFor(locale);
  const newRoundMark = t(NEW_ROUND_MARK);
  const [state, setState] = useState<OnboardingState | undefined>();
  const [sessionId, setSessionId] = useState("");
  // A turn still running in the background after a reload: its reply is on the way, so nothing else may be sent meanwhile.
  const [background, setBackground] = useState(false);
  /** A message sent while a round runs (D17): being sent, queued (with how many wait) or put into the round. */
  const [insertState, setInsertState] = useState<"" | "sending" | "queued" | "steered">("");
  const [queued, setQueued] = useState(0);
  const [busy, setBusy] = useState<"" | "turn" | "dates" | "milestones" | "withdraw">("");
  // Uploads run beside everything else (2026-11-22): their own count and note, never `busy`, so one finishing cannot end a turn's wait.
  const uploading = useRef(0);
  const checkUpload = useUploadCheck("sources");
  const [uploadNote, setUploadNote] = useState("");
  const [researching, setResearching] = useState<string[]>([]);
  const [error, setError] = useState("");
  // The last round stopped because the ChatGPT quota was spent: the quota notice then says what to do next (Plus or an invite code).
  const [usageLimitHit, setUsageLimitHit] = useState(false);
  const [text, setText] = useState("");
  // What was just sent, shown at once: the saved copy only arrives with the next read, after the turn ends.
  const [pendingText, setPendingText] = useState("");
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  // The one waiting card the person opened (transcript.ts `openCard`); the default is the round's questions.
  const [chosenCard, setChosenCard] = useState<string | undefined>();
  const [cardAnswers, setCardAnswers] = useState<CardAnswers>(NO_CARD_ANSWERS);
  const [over, setOver] = useState(false);
  // What a one-shot card left when it was done (the dates card): shown for about 1.5 s where the card was.
  const [receipt, setReceipt] = useState<{ id: number; text: string } | undefined>();
  const [transcription, setTranscription] = useState<TranscriptionStatus | undefined>();
  const [designed, setDesigned] = useState<Array<{ id: string; identityId: string; title: string }> | undefined>();
  // Whether this account has a model connection: every round runs on it, so until it has one the interview's first step is connecting,
  // here, instead of a red bar pointing to the bottom of the settings page (found walking the app as an invitee, 2026-10-15).
  const [connected, setConnected] = useState<boolean | undefined>();
  // Connecting the model has its own page (/connect, the first stop after signing in); arriving here without it goes back there.
  useEffect(() => {
    const read = (url: string) => fetch(url, { cache: "no-store" }).then((response) => response.json()).catch(() => undefined);
    void Promise.all([read("/api/codex/account"), read("/api/model/provider"), read("/api/invites")]).then(([account, provider, invite]: [
      { account?: unknown; connected?: boolean; blocker?: unknown } | undefined,
      { features?: Array<{ skill: string; served: boolean }>; sponsor?: { active?: boolean } | null } | undefined,
      { available?: boolean; sponsored?: boolean } | undefined
    ]) => {
      // A redeemed code is read here too, as /connect reads it: with only the worker's view, a slow or failed read sent an invitee back
      // to /connect, which sent them straight here again (W-233).
      if (invite?.available && invite.sponsored) { setConnected(true); return; }
      // Another model's API that has passed the check for the interview is a connection too (decided 2026-10-17), and so is an invite
      // code: a round on the developer's model while it is still being tested says so itself, instead of sending the person away.
      if (provider?.sponsor?.active || interviewServed(provider?.features)) { setConnected(true); return; }
      // Only a definite "not signed in" sends the person there: with the background service unreachable /connect could not help either.
      // A guest served by its own computer alone (a compute node) has no sign-in here and is connected all the same.
      if (account) setConnected(account.account || account.connected ? true : account.blocker ? undefined : false);
    });
  }, []);
  useEffect(() => { if (connected === false && !line) location.replace("/connect?next=/onboarding"); }, [connected, line]);
  const bottom = useRef<HTMLDivElement>(null);
  // What is running now, read by an upload after its awaits (its own closure holds the values from when it started).
  const live = useRef({ busy, background });
  live.current = { busy, background };
  const asked = useRef<HTMLDivElement>(null);

  // Whether the state was read once: after that a read that fails (the site restarting, a dropped connection) keeps what is shown and the
  // next poll or turn reads it again — it used to put 「请刷新」 over an interview that was fine (2026-11-29).
  const shown = useRef(false);
  const load = useCallback(async () => {
    const read = () => fetch(`/api/onboarding/state${line ? `?line=${encodeURIComponent(line)}` : ""}`, { cache: "no-store" }).catch(() => undefined);
    let response = await read();
    if (!response?.ok && !shown.current) response = await new Promise<Response | undefined>((resolve) => setTimeout(() => void read().then(resolve), 2000));
    if (!response?.ok) { if (!shown.current) setError(t("读不到访谈状态，请刷新。")); return undefined; }
    shown.current = true;
    const loaded = await response.json() as OnboardingState;
    // Before the opening card is answered a new account still reads as the four built-in lines: none of them is the person's yet.
    const next: OnboardingState = loaded.setupLines ? { ...loaded, lines: [], identities: [], lineProfiles: {}, startMissing: [], startTotal: 0 } : loaded;
    setState(next);
    setSessionId((current) => next.session?.id ?? current ?? "");
    return next;
  }, [line]);
  useEffect(() => { void load(); }, [load]);
  // While the extraction records the last replies (it runs after the round is shown), the facts, the start ring and the left column
  // follow it without a refresh. A failing one is not polled: the worker retries it on its own clock.
  const organizing = Boolean(state?.organizing && (state.organizing.replies || state.organizing.files) && !state.organizing.failing);
  // A research thread still running or waiting on the person is followed at the same pace (contract C): its card and status come by themselves.
  const researchLive = Boolean(state?.research?.some((thread) => thread.status === "running" || thread.status === "asking"));
  useEffect(() => {
    if (!organizing && !researchLive) return;
    const timer = setInterval(() => { if (document.visibilityState === "visible") void load(); }, 5000);
    return () => clearInterval(timer);
  }, [organizing, researchLive, load]);
  // Attention time (decided 2026-10-12): every 15 seconds while the page is visible, the server is told how long ago the person last typed
  // or clicked; it counts only beats within a minute of input, so the model's thinking time while the person is away is not counted.
  useEffect(() => {
    if (line) return;
    let lastInput = Date.now();
    const touched = () => { lastInput = Date.now(); };
    const events = ["keydown", "pointerdown", "input"] as const;
    events.forEach((name) => window.addEventListener(name, touched, { passive: true }));
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void fetch("/api/onboarding/attention", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ inputAgoMs: Math.min(600_000, Date.now() - lastInput) }) }).catch(() => {});
    }, 15_000);
    return () => { clearInterval(timer); events.forEach((name) => window.removeEventListener(name, touched)); };
  }, [line]);
  // A round that lands while the person is on another tab marks the tab's title until they come back.
  useEffect(() => {
    const clear = () => { if (document.visibilityState === "visible" && document.title.startsWith(newRoundMark)) document.title = document.title.slice(newRoundMark.length); };
    document.addEventListener("visibilitychange", clear);
    return () => document.removeEventListener("visibilitychange", clear);
  }, [newRoundMark]);
  // Within a turn's batch the questions are answered one by one, then sent together.
  const [current, setCurrent] = useState(0);
  // While a recording is waiting for text, keep looking: the model downloads and the transcription finishes
  // in the background, and the screen should show both without a refresh.
  const waitingForAudio = state?.documents.some((item) => item.kind === "audio" && item.extractionStatus === "pending") ?? false;
  useEffect(() => {
    if (!waitingForAudio) { setTranscription(undefined); return; }
    let live = true;
    const look = async () => {
      const response = await fetch("/api/transcription", { cache: "no-store" }).catch(() => undefined);
      const next = await response?.json().catch(() => undefined) as TranscriptionStatus | undefined;
      if (live && next) setTranscription(next);
      if (live) await load();
    };
    void look();
    const timer = setInterval(() => void look(), 4000);
    return () => { live = false; clearInterval(timer); };
  }, [waitingForAudio, load]);
  // The thread scrolls inside its own column on a wide screen; scrolling the window there pushed the header over the first message.
  useEffect(() => {
    // Before the first round the thread holds only the opening card, read from its top: scrolling it to the bottom hid the premise.
    if (!state?.messages.length && busy !== "turn") return;
    const thread = bottom.current?.parentElement;
    // A new round lands with its question at the top of the view, not under the cards that follow it.
    const target = asked.current;
    if (thread && thread.scrollHeight > thread.clientHeight + 1)
      thread.scrollTop = target ? thread.scrollTop + target.getBoundingClientRect().top - thread.getBoundingClientRect().top - 12 : thread.scrollHeight;
    else bottom.current?.scrollIntoView({ block: "nearest" });
  }, [state?.messages.length, busy, background]);

  const messages = state?.messages ?? [];
  const lastTurn = [...messages].reverse().map(asTurn).find(Boolean);
  const waiting = messages.at(-1)?.role === "user";
  const open = lastTurn && !waiting ? lastTurn : undefined;

  /** `aside`: a turn the app sends for the person (files added, dates re-read); the cards' taps are kept for the round they belong to. */
  const runTurn = async (message: string, reread = false, aside = false) => {
    setBusy("turn"); setError("");
    if (message) { setPendingText(message); setText(""); setAnswers({}); if (!aside) setCardAnswers(NO_CARD_ANSWERS); }
    // The next round opens on its own questions, not on a card the person had opened in this one.
    setChosenCard(undefined);
    // A line's own interview lives in its own session; the full interview mints its id once.
    const id = line ? `line-${line}` : sessionId || crypto.randomUUID();
    setSessionId(id);
    const response = await fetch("/api/onboarding/turn", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: id, text: message, reread })
    }).catch(() => undefined);
    const body = await response?.json().catch(() => undefined) as { state?: string; code?: string; message?: string; blocker?: { code?: string; message?: string } } | undefined;
    if (!response?.ok || body?.state === "blocked") setError(body?.message ?? body?.blocker?.message ?? t("这一轮没有完成，可以重试。"));
    setUsageLimitHit((body?.code ?? body?.blocker?.code) === "SKILL_USAGE_LIMIT");
    // The full interview just finished: the portrait report is written now, so it is ready when the person opens it.
    if (body?.state === "ready" && !line) void fetch("/api/portrait", { method: "POST" }).catch(() => {});
    await load();
    setPendingText("");
    setCurrent(0);
    setBusy("");
    setInsertState(""); setQueued(0);
    if (document.visibilityState === "hidden" && !document.title.startsWith(newRoundMark)) document.title = newRoundMark + document.title;
    if (response?.ok && body?.state !== "blocked") announceRound(locale);
  };

  /**
   * Files and folders the person adds (2026-11-22, §四): sent several at a time, one file a request, so one that fails or is refused fails
   * alone; folders are screened first (credentials and private papers by code, the rest by the model). An upload never waits for a turn
   * and a turn never waits for an upload: what arrives while a round runs is read by the next one, which the worker tells about the new
   * files. With nothing running the app sends that next round itself, as before.
   */
  const upload = async (files: FileList | File[], folders: PickedFolder[] = []) => {
    const loose = [...files];
    if (!loose.length && !folders.length) return;
    setError("");
    const screen = (body: unknown) => fetch("/api/onboarding/sources/screen", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      .then((response) => response.json() as Promise<{ ok?: boolean; keep?: string[]; why?: string }>).catch(() => undefined);
    if (folders.length) setUploadNote(t("正在挑选文件夹里值得读的文件…"));
    const chosen = await Promise.all(folders.map((folder) => chooseFromFolder(folder, screen)));
    // The upload limits, before anything is sent: the loose files of one pick or drop are one send, a folder's go one a request.
    const { files: all, refusal } = checkUpload(loose, chosen.flatMap((choice) => choice.files));
    if (refusal) setError(refusal);
    if (!all.length) { setUploadNote(""); return; }
    const left = chosen.reduce((sum, choice) => ({ credentials: sum.credentials + choice.left.credentials, sensitive: sum.sensitive + choice.left.sensitive,
      skipped: sum.skipped + choice.left.skipped, screened: sum.screened + choice.left.screened }), { credentials: 0, sensitive: 0, skipped: 0, screened: 0 });
    uploading.current += 1;
    setUploadNote(t("上传中 {{done}}/{{total}}", { done: 0, total: all.length }));
    const outcomes = await uploadInParallel(all, async (file) => {
      const form = new FormData();
      form.append("file", file);
      form.append("modified", String(file.lastModified || 0));
      const response = await fetch("/api/onboarding/sources", { method: "POST", body: form }).catch(() => undefined);
      const body = await response?.json().catch(() => undefined) as { refused?: Array<{ message?: string }>; deferred?: boolean; message?: string } | undefined;
      const refused = body?.refused?.[0]?.message ?? (!response?.ok ? body?.message : undefined);
      return { ok: Boolean(response?.ok) && !body?.refused?.length, ...(refused ? { refused } : {}), ...(body?.deferred ? { deferred: true } : {}) };
    }, (done) => setUploadNote(t("上传中 {{done}}/{{total}}", { done, total: all.length })));
    uploading.current -= 1;
    const failed = outcomes.filter((item) => !item.ok);
    const next = await load();
    setUploadNote([
      t("已上传 {{count}} 个文件", { count: outcomes.length - failed.length }),
      ...(left.credentials ? [t("{{count}} 个像密钥或密码的没有上传", { count: left.credentials })] : []),
      ...(left.sensitive ? [t("{{count}} 个像私人证件或单据的已跳过（需要的话单独添加）", { count: left.sensitive })] : []),
      ...(left.screened ? [t("模型筛掉 {{count}} 个", { count: left.screened })] : []),
      ...(left.skipped ? [t("{{count}} 个读不了或在隐藏、依赖目录里", { count: left.skipped })] : []),
      ...chosen.map((choice) => choice.why).filter(Boolean)
    ].join(t("；")));
    if (failed.length) setError([refusal, [t("{{count}} 个文件没有上传：", { count: failed.length }), failed.slice(0, 3).map((item) => item.refused ?? item.file.name).join(t("；"))].join("")].filter(Boolean).join(" "));
    else if (outcomes.some((item) => item.deferred)) setError([refusal, t("文件已保存，但后台还没读取它（worker 没有运行）。")].filter(Boolean).join(" "));
    // The same model that interviews you reads what you added, in its next turn: it says what it found, asks about what it cannot tell,
    // and returns the dates the files state. On the materials step (no conversation yet) the person adds everything first and starts the
    // interview themselves; while a round runs, the next one reads the files.
    const readable = outcomes.filter((item) => item.ok && next?.documents.some((doc) => doc.fileName === item.file.name && doc.extractionStatus === "done")).map((item) => item.file);
    if (readable.length && (next?.messages.length ?? 0) > 0 && live.current.busy === "" && !live.current.background && uploading.current === 0) {
      await runTurn(t("我添加了这些文件：{{files}}。请读一下，整理里面的日期和我的情况。", { files: readable.map((file) => file.name).join(t("、")) }), false, true);
    }
  };

  // Dates may be confirmed while a turn runs (docs/onboarding-v3.md 「等待」): that must not end the turn's own wait.
  const decideDates = async (batchId: string, includedIds: string[]) => {
    setBusy((now) => now === "turn" ? now : "dates"); setError("");
    const response = await fetch("/api/onboarding/dates/decide", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ batchId, includedIds }) }).catch(() => undefined);
    if (!response?.ok) setError(t("没有加入成功，请重试。"));
    else setReceipt({ id: Date.now(), text: includedIds.length ? t("已加入日历 {{count}} 项。", { count: includedIds.length }) : t("这批日期没有加入。") });
    await load();
    setBusy((now) => now === "dates" ? "" : now);
  };

  /** Designs the goals from the profile. They arrive as drafts on the Milestones page, where the person approves them. */
  const designMilestones = async () => {
    setBusy("milestones"); setError(""); setDesigned(undefined);
    const response = await fetch("/api/milestones/propose", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ request: "" }) }).catch(() => undefined);
    const body = await response?.json().catch(() => undefined) as { state?: string; drafts?: Array<{ id: string; identityId: string; title: string }>; message?: string; blocker?: { message?: string } } | undefined;
    if (!response?.ok || body?.state === "blocked") setError(body?.message ?? body?.blocker?.message ?? t("里程碑没有设计成功，可以稍后重试。"));
    else setDesigned(body?.drafts ?? []);
    setBusy("");
  };

  /**
   * Researches one line on the web now. The request is answered only when the run ends, which takes minutes, so the line shows as
   * running from the press and the rest of the page stays usable: it used to hold the whole page busy, the interview's send button
   * included, with nothing on the line itself until the answer came (2026-11-06 walkthrough, W-237).
   */
  const runDiligence = async (identityId: string) => {
    setError(""); setResearching((ids) => [...ids, identityId]);
    const response = await fetch("/api/diligence", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "run", identityId, force: true }) }).catch(() => undefined);
    const body = await response?.json().catch(() => undefined) as { state?: string; message?: string; blocker?: { message?: string } } | undefined;
    if (!response?.ok || body?.state === "blocked") setError(body?.message ?? body?.blocker?.message ?? t("查证没有完成，可以稍后重试。"));
    await load();
    setResearching((ids) => ids.filter((id) => id !== identityId));
  };

  const decideDiligence = async (reportId: string, proposalId: string, decision: "accepted" | "rejected" | "pending") => {
    const response = await fetch("/api/diligence", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "decide", reportId, proposalId, decision }) }).catch(() => undefined);
    if (!response?.ok) setError(t("没有记录成功，请重试。"));
    await load();
  };

  /** Only from the button that names the model's source and size. */
  const downloadModel = async () => {
    setError("");
    const response = await fetch("/api/transcription", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ consent: true }) }).catch(() => undefined);
    const next = await response?.json().catch(() => undefined) as TranscriptionStatus | undefined;
    if (!response?.ok || !next) setError(t("没有开始下载，请重试。")); else setTranscription(next);
  };

  const onDrop = (event: DragEvent) => { event.preventDefault(); setOver(false); void collectDropped(event.dataTransfer).then((dropped) => upload(dropped.loose, dropped.folders)); };
  // The round's questions are the model's own (2026-11-22: the app no longer adds its gap questions beside them; the model reads the gaps
  // and asks when it chooses). Questions the person already answered on 待决事项 are not shown again — those answers go in front of this reply.
  const answeredElsewhere = new Set(state?.answeredElsewhere ?? []);
  const roundQuestions = (open?.questions ?? []).filter((question) => !answeredElsewhere.has(question.id));
  const batchQuestions = roundQuestions;
  // The profile module's cards of this round (flow v2): their taps and words go in the same reply, read back without the model.
  const cards = open?.cards ?? [];
  const composed = [composeAnswers(batchQuestions, answers, text, state?.interviewLocale ?? locale), ...cardReplyLines(cards, cardAnswers)]
    .filter((part) => part.trim()).join("\n");
  const canSend = busy === "" && !background && (Boolean(composed.trim()) || waiting);
  // While a round runs the box stays open (D17, 2026-11-22): what the person writes is queued for the next round, or put into this one.
  const running = busy === "turn" || background;
  const canInsert = running && Boolean(text.trim()) && insertState !== "sending";
  const insert = async (mode: "queue" | "steer") => {
    const said = text.trim();
    if (!said) return;
    const id = line ? `line-${line}` : sessionId || state?.session?.id || "";
    setInsertState("sending");
    const response = await fetch("/api/onboarding/turn", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: id, text: said, mode })
    }).catch(() => undefined);
    const body = await response?.json().catch(() => undefined) as { state?: string; queued?: number } | undefined;
    if (body?.state === "steered") { setText(""); setInsertState("steered"); }
    else if (body?.state === "queued") { setText(""); setInsertState("queued"); setQueued(body.queued ?? 1); }
    else { setInsertState(""); setError(t("这条没有送出，可以再试一次。")); }
  };

  // 「撤回」 on the person's last answer (2026-11-29) and 「回退到这里」 on an earlier one (2026-11-30, apps/worker/src/onboarding-withdraw.ts):
  // that round and every later one leave the interview and the ledger, the chosen words go back into the box. Offered on each round's
  // first message from `withdrawFrom` on (the thread can be reverted before it), only between rounds: the worker refuses it while one runs.
  const floor = state?.withdrawFrom;
  const canWithdraw = busy === "" && !background && state?.session && state.session.state !== "complete" && typeof floor === "number";
  const withdrawSeqs = canWithdraw && typeof floor === "number" ? messages.filter((message, index) => message.role === "user" && message.seq >= floor && messages[index - 1]?.role !== "user")
    .map((message) => message.seq) : [];
  const lastStart = withdrawSeqs.at(-1);
  const withdraw = async (fromSeq: number) => {
    const later = messages.filter((message) => message.seq > fromSeq).length;
    if (!window.confirm(fromSeq === lastStart
      ? t("撤回这条回答？访谈对它的回复会一起删掉，从中记下的事实、回答过的问题、画像要点也会撤回；被它覆盖掉的旧值不会恢复，已接受的里程碑、画像报告等不受影响。这段话会放回输入框。")
      : t("回退到这条回答？它和之后的 {{count}} 条消息（你的回答和访谈的回复）会一起删掉，从中记下的事实、回答过的问题、画像要点也会撤回；被覆盖掉的旧值不会恢复，已接受的里程碑、日期、画像报告等不受影响。这段话会放回输入框。", { count: later }))) return;
    setBusy("withdraw"); setError("");
    const response = await fetch("/api/onboarding/withdraw", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: state?.session?.id, fromSeq }) }).catch(() => undefined);
    const body = await response?.json().catch(() => undefined) as { state?: string; text?: string; message?: string; blocker?: { message?: string } } | undefined;
    if (body?.state === "withdrawn") { setText(body.text ?? ""); setAnswers({}); setCardAnswers(NO_CARD_ANSWERS); }
    else setError(body?.message ?? body?.blocker?.message ?? t("没有撤回成功，可以重试。"));
    await load();
    setBusy("");
  };


  if (!state) return <p className="ob-muted" role="status">{t("正在读取…")}</p>;
  const stage = open?.stage ?? state.session?.coverage.stage ?? "orientation";
  const complete = state.session?.state === "complete";
  // In a deep stage the round is the model's own questions — several when they do not depend on each other (2026-10-16) — and the app's
  // own fact questions wait in the left column. A single question keeps the large one-question view; several are answered as a batch.
  // While a round runs the questions just answered are not shown again: emptied, they read as answers lost (2026-10-15 walkthrough).
  const deepStage = !state.focusLine && !waiting && busy !== "turn";
  const deep = deepStage && roundQuestions.length <= 1;
  const centre = roundQuestions;
  const opening = !state.focusLine && messages.length === 0 && busy !== "turn" && !pendingText;
  /** A card's rating: `<seq>` for a round's first card, `<seq>.<n>` for the ones after it. */
  const ratingOf = (seq: number, index: number) => state.insightRatings?.[index ? `${seq}.${index}` : String(seq)];
  // The transcript (transcript.ts, 2026-12-01): every round stays open until the interview is finished, then the whole of it folds once.
  const finishedThrough = (state.session?.coverage as { finishedThrough?: number } | undefined)?.finishedThrough;
  const { folded, rest } = wholeFold(messages, complete, finishedThrough);
  /** The round whose cards wait for the person: the latest reply, while nothing is being sent. */
  const roundSeq = open && busy !== "turn" ? messages.at(-1)?.seq : undefined;
  const pending = pendingCards({
    insights: rest.flatMap((message) => cardsOf(asTurn(message)).map((_card, index) => ({ seq: message.seq, index, rated: Boolean(ratingOf(message.seq, index)) }))),
    questionsSeq: roundSeq !== undefined && centre.length ? roundSeq : undefined,
    profileSeq: roundSeq !== undefined && cards.length ? roundSeq : undefined,
    dateBatchId: state.dateBatch?.id
  });
  const openKey = openCard(pending, chosenCard);
  /** A waiting card that is not the open one: one line, which opens it (and closes the open one). */
  const closedCard = (key: string, label: string) => <button key={key} type="button" className="ob-card-pending" aria-expanded={false}
    onClick={() => setChosenCard(key)}>{label}</button>;
  /**
   * A reply's observation cards: a rated one is a one-line record that opens to change the rating; an unrated one is open when it is the
   * open card (rating it leaves a receipt, then the record) and one line otherwise. In the folded conversation every card is a record.
   */
  const insightCards = (message: Message, inFold: boolean) => {
    const turn = asTurn(message);
    if (!turn || !state.session) return null;
    const sessionId = state.session.id;
    return cardsOf(turn).map((card, index) => {
      const key = insightKey(message.seq, index);
      const rating = ratingOf(message.seq, index);
      const novel = state.insightNovelty?.[index ? `${message.seq}.${index}` : String(message.seq)];
      const full = (vanish: boolean) => <InsightCard key={key} sessionId={sessionId} seq={message.seq} index={index} insight={card}
        rating={rating} {...(novel ? { novel } : {})} onRated={() => void load()} vanish={vanish} />;
      if (rating || inFold) return <details key={key} className="ob-card-done">
        <summary>{t("观察")} · <span className="gen">{oneLine(card.text)}</span>{rating && <> — <b>{t(VERDICT[rating])}</b></>}</summary>{full(false)}</details>;
      return key === openKey ? full(true) : closedCard(key, t("观察 · 待评：{{text}}", { text: oneLine(card.text) }));
    });
  };
  /** The assistant reply before one of the person's messages: the round it answered. */
  const askedBy = (message: Message) => {
    const at = messages.findIndex((item) => item.seq === message.seq);
    for (let index = at - 1; index >= 0; index--) { const turn = asTurn(messages[index]!); if (turn) return turn; }
    return undefined;
  };
  /** What a reply's cards put in it is shown on the cards; the bubble keeps what the person typed. */
  const typedOf = (text: string, turn: AssistantTurn | undefined) =>
    turn ? splitReply(text, turn.questions.map((question) => question.text), cardPrefixes(turn.cards ?? [])).typed : text.trim();
  /** A past round's questions and cards, each a one-line record of how it was answered (the replies after it, or what is being sent). */
  const records = (message: Message, turn: AssistantTurn) => {
    const profile = turn.cards ?? [];
    if (!turn.questions.length && !profile.length) return null;
    const replies = repliesAfter(messages, message.seq).map(userText);
    const said = replies.length ? replies.join("\n") : message.seq === messages.at(-1)?.seq && busy === "turn" ? pendingText : "";
    const { answers: given, cardAnswered } = splitReply(said, turn.questions.map((question) => question.text), cardPrefixes(profile));
    return <ul className="ob-records" aria-label={t("本轮问题")}>
      {turn.questions.map((question) => <li key={question.id}><span className="gen">{question.text}</span>
        {given[question.text] && <> — <b data-user-text>{given[question.text]}</b></>}</li>)}
      {profile.map((card) => <li key={card.id}><span className="gen">{card.title}</span>{cardAnswered && <> — <b>{t("已点选")}</b></>}</li>)}
    </ul>;
  };
  /** The open round's cards, inline under its reply: the questions (one at a time) and any profile cards, one of them open. */
  const roundCards = (seq: number) => <>
    {answeredElsewhere.size > 0 && <p className="ob-moved">{t("本轮有 {{count}} 题已在待决事项答过，会随这一轮一起发送。", { count: answeredElsewhere.size })}</p>}
    {centre.length > 0 && (openKey !== `questions:${seq}` ? closedCard(`questions:${seq}`, t("本轮问题 · {{count}} 题", { count: centre.length }))
      : deep && centre[0] ? <div className="ob-card ob-deep" aria-label={t("本轮问题")}>
        <p className="ob-deep-question gen">{centre[0].text}</p>
        {centre[0].kind !== "free" && <QuestionCard question={centre[0]} answer={answers[centre[0].id] ?? { picked: [], other: "" }} identities={state.identities}
          projects={state.projects} disabled={busy !== ""} hideText hideOther onChange={(next) => setAnswers((previous) => ({ ...previous, [centre[0]!.id]: next }))} />}
        <small className="ob-muted">{t("在下方写下你的回答，想到什么写什么；也可以先选一个最接近的。")}</small>
      </div>
      : <div className="ob-card ob-batch" aria-label={t("本轮问题")}>
        <nav className="ob-batch-nav" aria-label={t("问题进度")}>{centre.map((question, index) => <button key={question.id} type="button" aria-current={index === Math.min(current, centre.length - 1) || undefined}
          data-answered={Boolean(answers[question.id]?.picked.length || answers[question.id]?.other.trim()) || undefined} onClick={() => setCurrent(index)}>{index + 1}</button>)}</nav>
        {(() => { const question = centre[Math.min(current, centre.length - 1)]!; return <QuestionCard key={question.id} question={question}
          answer={answers[question.id] ?? { picked: [], other: "" }} identities={state.identities} projects={state.projects} disabled={busy !== ""}
          onChange={(next) => setAnswers((previous) => ({ ...previous, [question.id]: next }))} />; })()}
        <div className="ob-batch-actions">
          {current > 0 && <button type="button" className="ob-btn ob-quiet" onClick={() => setCurrent((index) => index - 1)}>{t("上一题")}</button>}
          {current < centre.length - 1 && <button type="button" className="ob-btn ob-quiet" onClick={() => setCurrent((index) => index + 1)}>{t("下一题")}</button>}
          <small className="ob-muted">{t("{{count}} 题一起作答，答完一并发送；不确定的可以跳过。", { count: centre.length })}</small>
        </div>
      </div>)}
    {cards.length > 0 && (openKey === `profile:${seq}` ? <ProfileCards cards={cards} answers={cardAnswers} disabled={busy !== ""} onChange={setCardAnswers} />
      : closedCard(`profile:${seq}`, t("画像卡片 · {{count}} 张", { count: cards.length })))}
  </>;
  /** One message of the transcript: the person's words as typed, or the reply as prose with its cards under it. */
  const renderMessage = (message: Message, inFold: boolean) => {
    const turn = asTurn(message);
    if (!turn) {
      const typed = typedOf(userText(message), askedBy(message));
      const button = !inFold && withdrawSeqs.includes(message.seq) && <button type="button" className="ob-btn ob-quiet ob-withdraw" onClick={() => void withdraw(message.seq)}>
        {message.seq === lastStart ? t("撤回") : t("回退到这里")}</button>;
      // Only cards were answered: their answers are on the cards above, and only the button stays.
      if (!typed) return button ? <div className="ob-user-actions" key={message.seq}>{button}</div> : null;
      return <div className="ob-turn ob-user" key={message.seq} data-user-text><p>{typed}</p>{button}</div>;
    }
    const latest = message.seq === messages.at(-1)?.seq;
    const live = !inFold && message.seq === roundSeq;
    return <div className="ob-turn ob-assistant" key={message.seq} ref={live ? asked : undefined}>
      <div className="gen ob-reply"><Markdown text={turn.reply} /></div>
      {insightCards(message, inFold)}
      {live ? roundCards(message.seq) : records(message, turn)}
      {latest && !inFold && !complete && !waiting && <p className="ob-next">
        {/* The round's one question can be passed over (2026-11-22, replacing 「好，往下」): skipped, or not to be talked about at all,
            with whatever the person wrote in the box going with it. The Skill takes 「不想谈」 as a topic not asked again. */}
        <button type="button" className="ob-btn ob-quiet" disabled={busy !== "" || background}
          onClick={() => void runTurn([composed, t("（这一问先跳过。）")].filter((part) => part.trim()).join("\n"))}>{t("跳过这一问")}</button>
        <button type="button" className="ob-btn ob-quiet" disabled={busy !== "" || background}
          onClick={() => void runTurn([composed, t("这个我不想谈。")].filter((part) => part.trim()).join("\n"))}>{t("不想谈")}</button>
      </p>}
      {latest && !inFold && turn.nextAction === "ready_for_milestones" && state.readyToStart && <p className="ob-done">{t("信息已基本完整，可以在右栏设计里程碑；画像报告随后生成。")}</p>}
    </div>;
  };
  const filesRead = state.documents.some((doc) => doc.extractionStatus === "done");

  /** The opening card's answers: the lines are written at once, then sent as the first reply the interview quotes. */
  const start = async (answer: OpeningAnswer) => {
    setBusy("turn"); setError("");
    if (state.setupLines) {
      const ordered = answer.base ? [answer.base, ...answer.lines.filter((label) => label !== answer.base)] : answer.lines;
      const response = await fetch("/api/lines", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ setup: ordered.map((label) => ({ label, ranked: label === answer.base, hard: answer.fixed.includes(label),
          ...(answer.domains[label] ? { domain: answer.domains[label] } : {}) })) }) }).catch(() => undefined);
      if (!response?.ok) { setError(t("主线没有保存成功，请重试。")); setBusy(""); return; }
    }
    setBusy("");
    // No scale before the first round any more (2026-12-01, the owner's complaint 10): it is its own page, reached from the portrait.
    await runTurn(openingReply(answer, filesRead, locale));
  };

  return <div className="ob3" onDragOver={(event) => { event.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={onDrop} data-dragging={over}>
    <LeftColumn state={state} busy={busy !== "" && busy !== "turn"} accept={ACCEPT} onUpload={(files) => void upload(files)} onFolders={(folders) => void upload([], folders)} uploadNote={uploadNote} calendarElsewhere={opening} onChanged={() => void load()}
      heldQuestions={[]} answers={answers} onAnswer={(id, next) => setAnswers((previous) => ({ ...previous, [id]: next }))} />

    <section className="ob-centre" aria-label={t("访谈对话")}>
      <header className="ob-centre-head">
        <StageBar stage={stage} line={state.focusLine?.label} flow={state.flow} progress={state.progress} />
        {/* Only the person ends the interview (decisions 13 and 27): from the start standard on, at any time; the bar is how complete it is. */}
        {!opening && !state.focusLine && !complete && state.session && <FinishButton sessionId={state.session.id} completeness={state.completeness} disabled={busy !== "" || background} />}
        {/* Inside the header: the column is a fixed grid of rows, and a note that comes and goes must not shift the thread's row. */}
        {!state.focusLine && <FirstHint id="onboarding-columns" title={t("这一页怎么用")}>
          {t("中间是访谈：每轮一组问题，答不上来可以选「不确定」或跳过，系统先按假设记下，之后随时可改。")}
          {" "}{t("左栏放材料和长期目标，文件任何时候都能添加，传错了可以删除。右栏列出开始使用前还差的项，以及正在成形的画像。")}
        </FirstHint>}
      </header>
      {/* The interview keeps the language it started in; said once, in the page's language, when the two differ. */}
      {state.interviewLocale && state.interviewLocale !== locale && <p className="ob-muted ob-language" role="note">
        {t("访谈以开始时的语言继续（{{language}}）。界面切换不影响访谈。", { language: state.interviewLocale === "en" ? "English" : t("中文") })}</p>}
      <div className="ob-thread ob-voice" aria-live="polite">
        {opening && <OpeningCard linesKnown={!state.setupLines} knownLines={state.lines.map((line) => line.label)}
          busy={busy !== ""} hasMaterials={filesRead} needsConnection={!state.focusLine && connected === false} onStart={(answer) => void start(answer)}
          onAddFiles={(files) => void upload(files)} calendarGuide={calendarGuide} />}
        {messages.length === 0 && state.focusLine && <div className="ob-turn ob-assistant"><p>{t("「{{line}}」的访谈：现状、长期目标、项目、截止日与已有文件。", { line: state.focusLine.label })}</p></div>}
        {/* One fold for the whole conversation, only once the interview is finished; what was added after the end stays open below it. */}
        {folded.length > 0 && <details className="ob-transcript-fold">
          <summary>{t("访谈记录 · {{count}} 轮", { count: folded.filter((message) => message.role === "assistant").length })}</summary>
          {folded.map((message) => renderMessage(message, true))}
        </details>}
        {rest.map((message) => renderMessage(message, false))}
        {busy === "turn" && pendingText && !(messages.at(-1)?.role === "user" && userText(messages.at(-1)!) === pendingText)
          && (() => { const typed = typedOf(pendingText, lastTurn); return typed ? <div className="ob-turn ob-user" data-user-text><p>{typed}</p></div> : null; })()}
        {busy === "turn" && <div ref={asked}><TurnProgress sessionId={line ? `line-${line}` : sessionId} /></div>}
        {busy === "" && waiting && !error && <div ref={asked}><TurnProgress sessionId={line ? `line-${line}` : state.session?.id ?? ""} resumed failure={state.lastFailure ?? null} onRunning={setBackground} onEnded={() => { setBackground(false); void load(); }} onRetry={() => void runTurn("")} /></div>}
        {/* Dates read from files wait as one card at the end of the conversation: they come from the files, not from one reply. */}
        {state.dateBatch && (openKey === `dates:${state.dateBatch.id}`
          ? <DateBatchCard key={state.dateBatch.id} batch={state.dateBatch} busy={busy !== "" && busy !== "turn"} onDecide={(batchId, ids) => void decideDates(batchId, ids)} onRedo={() => void runTurn(t("请把我已添加的文件里的日期重新读一遍，只整理日期。"), true, true)} />
          : closedCard(`dates:${state.dateBatch.id}`, t("从文件读到的日期 · {{count}} 项待确认", { count: state.dateBatch.items.length })))}
        {receipt && <Receipt key={receipt.id} text={receipt.text} onDone={() => setReceipt(undefined)} />}
        <div ref={bottom} />
      </div>
      {!line && <QuotaNotice rounds={state.messages.filter((message) => message.role === "assistant").length} usageLimitHit={usageLimitHit} />}
      {error && <div className="ob-error" role="alert"><p>{error}{waiting && busy === "" && <button type="button" className="ob-btn" onClick={() => void runTurn("")}>{t("重试")}</button>}</p>
          {waiting && state.lastFailure && <FailureDetail failure={state.lastFailure} />}</div>}
      {/* The box stays usable after the interview ends (2026-12-01): a schedule detail or a change added then is read like any reply. */}
      {!opening && <form className="ob-composer ob-voice" onSubmit={(event) => { event.preventDefault(); if (running) { if (canInsert) void insert("queue"); } else if (canSend) void runTurn(composed || ""); }}>
        <VoiceField kind="interview"><textarea value={text} rows={deep ? 4 : open ? 2 : 3} onChange={(event) => { setText(event.target.value); if (insertState !== "sending") setInsertState(""); }}
          disabled={busy !== "" && busy !== "turn"}
          placeholder={running ? t("这一轮还在进行，可以先写下一句…") : complete ? t("补充日程、安排或变化，随时可以写在这里…") : deep ? t("写下你的回答…") : open ? t("补充说明（可选）") : t("想说的都可以写在这里…")} aria-label={t("回答")} /></VoiceField>
        <div className="ob-composer-row">
          <label className="ob-file-button">
            <input type="file" multiple accept={ACCEPT} hidden onChange={(event) => { void upload(event.target.files ?? []); event.target.value = ""; }} />
            {uploading.current > 0 ? t("上传中…") : t("添加文件")}
          </label>
          {/* The interview's model and reasoning effort (D19), from the next round. */}
          <ModelPicker slot="crossline-onboarding" compact />
          {running
            ? <>
              {insertState === "queued" && <small className="ob-muted" role="status">{t("已排队 {{count}} 条，这一轮结束后接着发。", { count: queued })}</small>}
              {insertState === "steered" && <small className="ob-muted" role="status">{t("已插入这一轮。")}</small>}
              <button type="button" className="ob-btn ob-quiet" disabled={!canInsert} onClick={() => void insert("steer")}
                title={t("放进正在进行的这一轮，访谈者马上读到")}>{t("插入本轮")}</button>
              <button type="button" className="ob-btn ob-primary" disabled={!canInsert} onClick={() => void insert("queue")}
                title={t("这一轮结束后作为下一轮发出")}>{t("排队")}</button>
            </>
            : <button type="submit" className="ob-btn ob-primary" disabled={!canSend}>{deep ? t("回答") : open ? t("发送这一轮") : t("发送")}</button>}
        </div>
      </form>}
    </section>

    {/* What used to stack above the box (2026-12-01): the public test's result, the portrait report, milestone design, research, what was
        read from the files and the recording's transcription live here, beside what the answers are building. */}
    <div className="ob-right">
      {state.profile?.portrait && <p className="ob-portrait-now gen">{state.profile.portrait}</p>}
      {!state.focusLine && <AssessCard />}
      {!state.focusLine && complete && <section className="ob-design" aria-label={t("画像报告")}>
        <b>{t("画像报告")}</b>
        <span className="ob-muted">{t("个人画像与洞察（可导出分享版），以及现况洞察与可行建议；可下载 PDF 或图片。")}</span>
        <a className="ob-btn" href="/portrait">{t("查看画像报告")}</a>
      </section>}
      {!state.focusLine && state.session && (state.research?.length ?? 0) > 0 && <ResearchPanel sessionId={state.session.id} threads={state.research!} onChanged={() => void load()} />}
      <StageView state={state} stage={stage} complete={complete} onChanged={() => void load()} />
      {state.availabilityProposed && <p className="ob-note">{withLink(t("已按说过的时间提议每周可用时段，可在 <a>计划页</a> 预览后采用。"), (inner) => <a href="/plan#time">{inner}</a>)}</p>}
      {transcription && waitingForAudio && <TranscriptionCard status={transcription} busy={busy !== ""} onDownload={() => void downloadModel()} />}
      {state.adoptedDates && !state.focusLine && <FileReadList data={state.adoptedDates} open={stage === "orientation" || stage === "lines"} onChanged={() => void load()} />}
      {state.readyToStart && !opening && <section className="ob-design" aria-label={t("设计里程碑")}>
        <b>{complete ? t("了解得够了，可以设计里程碑了") : t("随时可以先设计里程碑，之后补充再重来")}</b>
        <span className="ob-muted">{t("由已确认的事实与日期倒推，每条主线 3–5 个前后相接的里程碑草稿，批准后生效。")}</span>
        {state.firstDrafts === "running" && !designed
          ? <p className="ob-muted">{withLink(t("系统正在按访谈为每条主线设计里程碑草稿（每条主线几分钟），好了出现在 <a>主线</a> 页等待批准。"), (inner) => <a href="/milestones">{inner}</a>)}</p>
          : designed
          ? <p className="ob-done">{t("已生成 {{count}} 个草稿：{{titles}}。", { count: designed.length, titles: designed.map((item) => item.title).join(t("、")) })}<a href="/milestones">{t("去审阅并批准")}</a></p>
          : <button type="button" className="ob-btn ob-quiet" disabled={busy !== ""} onClick={() => void designMilestones()}>
              {busy === "milestones" ? t("正在设计…（通常 2–5 分钟）") : t("设计里程碑草稿")}</button>}
      </section>}
      {(state.diligence.length > 0 || state.readyToStart) && !opening && <DiligencePanel reports={state.diligence}
        identities={state.identities} busy={busy !== ""} researching={researching} onRun={(id) => void runDiligence(id)} onDecide={(report, proposal, decision) => void decideDiligence(report, proposal, decision)} />}
    </div>
  </div>;
}

export type { DocumentRow };
