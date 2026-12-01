"use client";

import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { ASK_NATURE_LABEL, DECISION_SECONDS_MAX, askNature, type Ask, type AskField, type AskOption, type AskProgress } from "@crossline/core";
import { Tag } from "../ui/tag";
import { SegmentedControl } from "../ui/controls";
import { Clamp } from "../ui/clamp";
import { RiskList } from "../milestones/risk-glyph";
import { AskItems } from "./ask-items";
import { AskTags, FormPreviewView, FormTrackView } from "./opportunity-parts";
import { answerBody, answerProblem, askOutcome, askSources, shortDay } from "./model";
import type { AskPreviewData } from "./types";
import { useLocale, useT } from "../locale-context";
import { entryDay } from "../task/format";
import "./asks.css";
import { VoiceField } from "../ui/voice/voice-input";
import { Markdown } from "../ui/markdown";
import { CardView } from "../chat/conversation";
import type { MessageView } from "../../lib/conversation";

const URGENCY: Record<Ask["urgency"], string> = { now: "今天要答", soon: "这周", later: "不急" };


async function post(path: string, body: Record<string, unknown>): Promise<{ ok?: boolean; code?: string; op?: { id: string } } | null> {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  return await response?.json().catch(() => null) as { ok?: boolean; code?: string; op?: { id: string } } | null;
}

/** An option needs its follow-up fields filled before it can be sent: a required one, or optional ones with nowhere else to say it. */
/**
 * Seconds the card has been at least half on screen while the page was in front: what deciding it cost, sent with the answer (capped
 * at `DECISION_SECONDS_MAX`, past which the person had walked away). A list shows several cards at once, so mounting is not looking.
 */
function useVisibleSeconds(ref: RefObject<HTMLElement | null>): () => number {
  const total = useRef(0);
  const since = useRef<number | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let inView = typeof IntersectionObserver === "undefined";
    const update = () => {
      const on = inView && document.visibilityState === "visible";
      const now = performance.now();
      if (on && since.current === null) since.current = now;
      if (!on && since.current !== null) { total.current += now - since.current; since.current = null; }
    };
    const observer = typeof IntersectionObserver === "undefined" ? undefined
      : new IntersectionObserver(([entry]) => { inView = Boolean(entry?.isIntersecting && entry.intersectionRatio >= 0.5); update(); }, { threshold: [0, 0.5, 1] });
    observer?.observe(element);
    document.addEventListener("visibilitychange", update);
    update();
    return () => { observer?.disconnect(); document.removeEventListener("visibilitychange", update); inView = false; update(); };
  }, [ref]);
  return () => Math.min(DECISION_SECONDS_MAX, Math.round((total.current + (since.current === null ? 0 : performance.now() - since.current)) / 1000));
}

const needsFields = (ask: Ask, option: AskOption) => Boolean(option.fields?.length) && (option.fields!.some((field) => field.required) || !ask.freeText);

/**
 * One question, answerable in place. It says what is asked, why, what an answer does and what silence does, links what it is about,
 * and opens a preview of that thing when there is one. A single-choice ask is answered with one click (an option with follow-up fields
 * opens them under the options); a multiple-choice ask is ticked and confirmed once; the person's own words go in the input that is
 * always there when the ask takes them, its placeholder the recommended answer.
 */
export function AskCard({ ask, preview, onDone, onSkip, level = 3, keys = false }: { ask: Ask; preview?: AskPreviewData | undefined; onDone: (id: string, opId?: string) => void; level?: 3 | 4;
  /** In a deck: 「还不确定，换一张」 brings up the next card and puts this one at the back, recording nothing. */
  onSkip?: (() => void) | undefined;
  /** The card in front on 待确认 (2026-10-29): number keys pick an option, Enter sends it, H asks again tomorrow — only while nothing takes typing. */
  keys?: boolean }) {
  const many = ask.select === "many";
  const [picked, setPicked] = useState<string[]>([]);
  /** An option picked from the keyboard waits for Enter instead of being sent at once. */
  const [keyed, setKeyed] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const t = useT(), locale = useLocale();
  const cardRef = useRef<HTMLLIElement>(null);
  const seconds = useVisibleSeconds(cardRef);
  const answerable = ask.options.filter((option) => !option.href);
  const links = ask.options.filter((option) => option.href);
  const chosen = answerable.filter((option) => picked.includes(option.id));
  const fields = uniqueFields(chosen.flatMap((option) => option.fields ?? []));
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const waitsForNote = chosen.some((option) => option.needsNote);

  const send = async (path: string, body: Record<string, unknown>) => {
    setBusy(true); setStatus(t("保存中…"));
    const result = await post(path, body);
    setBusy(false);
    if (result?.ok) { onDone(ask.id, result.op?.id); return; }
    setStatus(answerProblem(result?.code, locale));
  };
  const [reply, setReply] = useState<MessageView>();
  // Words with no option on an ask that takes none (2026-11-03): they go to the input box's conversation about this ask,
  // whose answer — and any card of actions, `ask.answer` included — shows under the card.
  const say = async () => {
    setBusy(true); setStatus(t("处理中…"));
    const response = await fetch("/api/conversation/turn", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: note.trim(), mentions: [], page: { kind: "ask", entityId: ask.id }, files: [] }) }).catch(() => undefined);
    const body = await response?.json().catch(() => undefined) as { messages?: MessageView[] } | undefined;
    setBusy(false);
    const answer = response?.ok ? body?.messages?.find((message) => message.role !== "person") : undefined;
    if (!answer) { setStatus(t("没有发出去，稍后再试")); return; }
    setStatus(""); setNote(""); setReply(answer);
  };
  const submit = (optionIds: string[]) => !optionIds.length && !ask.freeText
    ? void say()
    : void send("/api/asks/answer", answerBody(ask.id, optionIds, values, note, seconds()));
  const initials = (options: AskOption[]) => Object.fromEntries(options.flatMap((option) => option.fields ?? [])
    .filter((field) => field.initial).map((field) => [field.id, field.initial!]));

  const chooseOne = (option: AskOption) => {
    if (needsFields(ask, option)) { setPicked([option.id]); setValues(initials([option])); return; }
    // An answer only words can give: pick it and send the person to the box instead of sending an empty answer.
    if (option.needsNote && !note.trim()) { setPicked([option.id]); setStatus(t("先在下方写答案")); noteRef.current?.focus(); return; }
    submit([option.id]);
  };
  const toggle = (option: AskOption) => {
    const next = picked.includes(option.id) ? picked.filter((id) => id !== option.id) : [...picked, option.id];
    setPicked(next);
    setValues((current) => ({ ...initials(answerable.filter((item) => next.includes(item.id))), ...current }));
  };
  const confirm = () => {
    const missing = fields.find((field) => field.required && !(values[field.id] ?? "").trim());
    if (missing) { setStatus(t("「{{label}}」未填写", { label: missing.label })); return; }
    submit(picked);
  };
  const latest = useRef({ answerable, picked, busy, chooseOne, toggle, confirm, snooze: () => {} });
  const snooze = (choice: "tomorrow" | "week") => void send("/api/asks/snooze", { askId: ask.id, choice, seconds: seconds() });
  // A weekly-review card is looked at once a week, so 「明天再问」 means nothing there: it is put off to next week (found in the walkthrough).
  latest.current = { answerable, picked, busy, chooseOne, toggle, confirm, snooze: () => snooze(ask.inReview ? "week" : "tomorrow") };
  useEffect(() => {
    if (!keys) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented || event.isComposing || !keysFree(event.target)) return;
      const now = latest.current;
      if (now.busy) return;
      const digit = /^[1-9]$/.test(event.key) ? Number(event.key) - 1 : -1;
      const option = digit >= 0 ? now.answerable[digit] : undefined;
      if (option) {
        event.preventDefault();
        if (many) { now.toggle(option); return; }
        if (needsFields(ask, option) || option.needsNote) { now.chooseOne(option); return; }
        setPicked([option.id]); setKeyed(true); setStatus("");
        return;
      }
      if (event.key === "Enter" && now.picked.length) { event.preventDefault(); now.confirm(); return; }
      if (event.key === "h" || event.key === "H") { event.preventDefault(); now.snooze(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [keys, many, ask]);
  const outcome = askOutcome(ask, locale);
  const sources = askSources(ask, locale);
  const keyOf = (option: AskOption) => keys ? answerable.indexOf(option) : -1;

  return <li ref={cardRef} className="ask-card ak-card" data-line={ask.line} data-urgency={ask.urgency} data-kind={ask.kind}>
    <AskMeta ask={ask} />
    {level === 4 ? <h4 className="ak-title">{ask.title}</h4> : <h3 className="ak-title">{ask.title}</h3>}
    {ask.tags && ask.tags.length > 0 && <AskTags tags={ask.tags} />}
    <dl className="ak-brief">
      <div><dt>{t("为何问")}</dt><dd><Clamp text={ask.why} className="ak-clamp" moreClassName="ak-more" /></dd></div>
      <div><dt>{t("答后")}</dt><dd>{outcome.answered}</dd></div>
      <div><dt>{t("不答")}</dt><dd>{outcome.unanswered}</dd></div>
    </dl>
    {sources.length > 0 && <p className="ak-sources"><span>{t("来源")}</span>{sources.map((source) =>
      <a key={source.href} href={source.href} {...(source.href.startsWith("/api/") ? { target: "_blank", rel: "noreferrer" } : {})}>{source.label}</a>)}</p>}
    {ask.progress && <AgentProgressView progress={ask.progress} />}
    {ask.formPreview && <FormPreviewView preview={ask.formPreview} />}
    {ask.formTrack && <FormTrackView track={ask.formTrack} />}
    {ask.risks && <div className="ak-risks"><RiskList risks={ask.risks} gen /></div>}
    {ask.items && <AskItems items={ask.items} />}
    {ask.preview && <PreviewToggle href={ask.preview.href} label={ask.preview.label} data={preview} />}

    {many
      ? <fieldset className="ask-options ak-many" disabled={busy}>
        <legend className="ak-legend">{t("可多选")}</legend>
        {answerable.map((option) => <label key={option.id} className="ask-option ak-check" data-checked={picked.includes(option.id) || undefined}>
          <input type="checkbox" checked={picked.includes(option.id)} onChange={() => toggle(option)} />
          <span><b>{option.label}{option.recommended && <span className="ask-recommended"> · {t("推荐")}</span>}</b>{option.detail && <small>{option.detail}</small>}</span>
          <OptionKey index={keyOf(option)} />
        </label>)}
        {links.map((option) => <OptionLink key={option.id} option={option} />)}
      </fieldset>
      : <div className="ask-options" role="group" aria-label={t("选一项")}>
        {answerable.map((option) => <button key={option.id} type="button" className="ask-option" disabled={busy} aria-pressed={picked.includes(option.id)}
          onClick={() => { setKeyed(false); chooseOne(option); }}>
          <b>{option.label}{option.recommended && <span className="ask-recommended"> · {t("推荐")}</span>}</b>{option.detail && <small>{option.detail}</small>}
          <OptionKey index={keyOf(option)} />
        </button>)}
        {links.map((option) => <OptionLink key={option.id} option={option} />)}
      </div>}

    {fields.length > 0 && <div className="ask-follow-up">
      {fields.map((field) => <FieldInput key={field.id} field={field} value={values[field.id] ?? ""}
        onChange={(value) => setValues((current) => ({ ...current, [field.id]: value }))} />)}
    </div>}

    <label className="ak-free"><span className="sr-only">{t("用自己的话回答")}</span>
      <VoiceField kind="note"><textarea ref={noteRef} rows={1} value={note} maxLength={4000} placeholder={ask.freeText?.placeholder ?? t("直接写答案或想法")} data-user-text
        onChange={(event) => setNote(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && note.trim()) { event.preventDefault(); submit(picked); }
        }} /></VoiceField>
    </label>
    {reply && <div className="return-say-reply">
      {reply.text && <div className="gen"><Markdown text={reply.text} /></div>}
      {reply.card && <CardView messageId={reply.id} card={reply.card} choices={null} onUpdate={setReply} />}
    </div>}

    {(many || fields.length > 0 || waitsForNote || note.trim() || (keyed && picked.length > 0)) && <div className="execution-actions ak-submit">
      <button type="button" className="primary-button" disabled={busy || (!picked.length && !note.trim()) || (waitsForNote && !note.trim())} onClick={confirm}>
        {many ? (picked.length ? t("确定（{{count}} 项）", { count: picked.length }) : t("确定")) : chosen[0] ? t("确定：{{label}}", { label: chosen[0].label }) : t("提交")}</button>
      {!many && chosen.length > 0 && <button type="button" className="secondary-button" onClick={() => { setPicked([]); setValues({}); setKeyed(false); }}>{t("换一个")}</button>}
    </div>}

    <p className="ask-later">
      {onSkip && <button type="button" className="text-button" disabled={busy} onClick={onSkip}>{t("还不确定，换一张")}</button>}
      {!ask.inReview && <button type="button" className="text-button" disabled={busy} onClick={() => snooze("tomorrow")}>{t("明天再问")}</button>}
      <button type="button" className="text-button" disabled={busy} onClick={() => snooze("week")}>{t("下周再问")}</button>
      {status && <small role="status">{status}</small>}
    </p>
  </li>;
}

const uniqueFields = (fields: AskField[]) => fields.filter((field, index) => fields.findIndex((other) => other.id === field.id) === index);

/**
 * Whether a key press is free for the card's shortcuts: not typed into a field, a slider or something editable, and no dialog open — a
 * letter typed through an input method must never answer a question. Exported for the deck's J / K.
 */
export function keysFree(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (element && (/^(INPUT|TEXTAREA|SELECT)$/.test(element.tagName) || element.isContentEditable || element.closest?.('[role="slider"],[role="dialog"],dialog'))) return false;
  const active = typeof document === "undefined" ? null : document.activeElement as HTMLElement | null;
  if (active && (/^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName) || active.isContentEditable)) return false;
  return typeof document === "undefined" || !document.querySelector("dialog[open],[role=dialog]");
}

/** The number key that picks an option, shown at its right edge. */
function OptionKey({ index }: { index: number }) {
  return index >= 0 && index < 9 ? <kbd className="ak-key" aria-hidden="true">{index + 1}</kbd> : null;
}

function OptionLink({ option }: { option: AskOption }) {
  return <a className="ask-option ak-link" href={option.href}><b>{option.label} →</b>{option.detail && <small>{option.detail}</small>}</a>;
}

function FieldInput({ field, value, onChange }: { field: AskField; value: string; onChange: (value: string) => void }) {
  const t = useT();
  const label = field.required ? field.label : t("{{label}}（可选）", { label: field.label });
  if (field.kind === "choice") return <div className="ask-choice-field"><span>{label}</span>
    <SegmentedControl label={field.label} value={value} options={(field.choices ?? []).map((choice) => ({ value: choice.id, label: choice.label }))} onChange={onChange} /></div>;
  return <label>{label}
    {field.kind === "longtext"
      ? <VoiceField kind="note"><textarea rows={2} required={field.required} value={value} placeholder={field.placeholder} onChange={(event) => onChange(event.target.value)} /></VoiceField>
      : field.kind === "date"
        ? <input type="date" required={field.required} value={value} onChange={(event) => onChange(event.target.value)} />
        // Every box the person writes in can be spoken into (2026-11-20, round 5: 每个输入框都可说).
        : <VoiceField kind="form"><input type="text" required={field.required} value={value} placeholder={field.placeholder}
          onChange={(event) => onChange(event.target.value)} /></VoiceField>}
  </label>;
}

/** Urgency, the deadline it bears on, the milestone's weight (drawn), and — for one that can wait — the day it comes into the week. */
export function AskMeta({ ask }: { ask: Ask }) {
  const t = useT(), locale = useLocale();
  const nature = askNature(ask.kind);
  return <p className="ask-meta">
    <Tag title={t(nature === "record" ? "只需说一个本人知道的事实" : "要在几种做法里选一个")}>{t(ASK_NATURE_LABEL[nature])}</Tag>
    <Tag tone={ask.urgency === "now" ? "info" : "neutral"}>{t(URGENCY[ask.urgency])}</Tag>
    {ask.dueDay && <small>{t("关系到 {{day}} 的截止", { day: shortDay(ask.dueDay, locale) })}</small>}
    {ask.importance !== undefined && <small className="ak-weight" title={t("里程碑重要性 {{value}} / 100", { value: ask.importance })}>
      <svg viewBox="0 0 40 6" width="40" height="6" aria-hidden="true"><rect width="40" height="6" className="ak-weight-bg" />
        <rect width={Math.max(0, Math.min(100, ask.importance)) * 0.4} height="6" className="ak-weight-fill" /></svg>
      {t("里程碑重要性 {{value}}", { value: ask.importance })}</small>}
    {ask.entersOn && <small>{t("{{day}} 起列入本周", { day: entryDay(locale, ask.entersOn) })}</small>}
  </p>;
}

/**
 * The thing the question is about, opened in place: a summary built from the ledger (the portrait's type and figure, the drafts, the
 * task's steps, the file's opening) that unfolds and folds with a short transition, plus the link to the page itself.
 */
function PreviewToggle({ href, label, data }: { href: string; label: string; data: AskPreviewData | undefined }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const t = useT();
  const external = href.startsWith("/api/");
  return <div className="ak-preview-wrap">
    <p className="ak-preview-bar">
      {data && <button type="button" className="text-button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        {t(open ? "收起预览：{{label}}" : "预览：{{label}}", { label })}</button>}
      <a href={href} {...(external ? { target: "_blank", rel: "noreferrer" } : {})}>{data ? t("打开") : t("打开：{{label}}", { label })} →</a>
    </p>
    {data && <div id={id} className="ak-preview" data-open={open || undefined} inert={!open} aria-hidden={!open}>
      <div className="ak-preview-inner"><PreviewBody data={data} /></div>
    </div>}
  </div>;
}

const STATUS: Record<string, string> = { draft: "草稿", approved: "已批准", archived: "已归档" };

export function PreviewBody({ data }: { data: AskPreviewData }): ReactNode {
  const t = useT(), locale = useLocale();
  switch (data.kind) {
    case "portrait": return <div className="ak-pv-portrait">
      {data.image && <img src={data.image} alt={t("画像人物")} width={96} height={144} loading="lazy" />}
      <div>
        {data.code && <p className="ak-pv-type"><b>{data.code}</b> {data.name ? t(data.name) : ""}</p>}
        {data.tagline && <p className="gen">{data.tagline}</p>}
        {data.summary && <p className="gen ak-pv-summary">{data.summary}</p>}
        {data.keywords.length > 0 && <p className="ak-pv-tags">{data.keywords.map((word) => <Tag key={word}>{word}</Tag>)}</p>}
      </div>
    </div>;
    case "milestones": return <ol className="ak-pv-list">{data.items.map((item, index) => <li key={index} data-line={item.line}>
      <span className="gen">{item.title}</span><small>{item.deadline ? shortDay(item.deadline, locale) : t("未定日期")} · {t(STATUS[item.status] ?? item.status)}</small></li>)}</ol>;
    case "task": return <div className="ak-pv-task">
      <p><b>{data.title}</b> <Tag>{data.state}</Tag>{data.due && <small> {t("截止 {{day}}", { day: shortDay(data.due, locale) })}</small>}</p>
      {data.steps.length > 0 && <ol className="ak-pv-list">{data.steps.map((step, index) => <li key={index} data-done={step.done || undefined}>
        <span className="gen">{step.title}</span><small>{t(step.done ? "已完成" : "未完成")}</small></li>)}</ol>}
    </div>;
    case "file": return <div className="ak-pv-file"><p><b>{data.fileName}</b></p>{data.excerpt && <p className="gen ak-pv-summary">{data.excerpt}</p>}</div>;
  }
}

/**
 * Where an assistant run stopped: what it was doing, the steps it finished (drawn as filled cells, the one it stopped at hatched), why it
 * stopped, and what only the person can supply for it to go on. A retry that could act outside this machine is flagged.
 */
export function AgentProgressView({ progress }: { progress: AskProgress }) {
  const t = useT();
  const total = progress.done.length + 1;
  return <section className="ak-progress" aria-label={t("助手进度")}>
    {progress.summary && <p className="gen">{progress.summary}</p>}
    <div className="ak-progress-head">
      <div className="ak-progress-bar" role="img" aria-label={t("已完成 {{done}} 步，停在第 {{at}} 步", { done: progress.done.length, at: total })}>
        {progress.done.map((step, index) => <span key={index} className="ak-cell" data-state="done" title={step} />)}
        <span className="ak-cell" data-state="stuck" title={progress.stuckAt} />
      </div>
      <small>{t("已完成 {{done}} 步 · 停在第 {{at}} 步", { done: progress.done.length, at: total })}{progress.retries > 0 ? ` · ${t("已自动重试 {{count}} 次", { count: progress.retries })}` : ""}</small>
    </div>
    <ol className="ak-steps">
      {progress.done.map((step, index) => <li key={index} data-state="done"><span aria-hidden="true">✓</span><span className="gen">{step}</span></li>)}
      <li data-state="stuck"><span aria-hidden="true">■</span><span><b>{t("停在")}</b> <span className="gen">{progress.stuckAt}</span></span></li>
    </ol>
    {progress.needs.length > 0 && <div className="ak-needs"><h4>{t("需本人决定或提供")}</h4>
      <ul>{progress.needs.map((item, index) => <li key={index} className="gen">{item}</li>)}</ul></div>}
    {progress.external && <p className="ak-external"><Tag tone="warn">{t("涉及外部")}</Tag> {t("重试可能在本机之外产生动作（登录、付费或发送），需本人确认后再继续。")}</p>}
  </section>;
}
