"use client";
import { useState } from "react";
import type { ConfirmView } from "../../lib/confirm";
import { useT } from "../locale-context";
import type { Translate } from "../../lib/i18n";
import { VoiceField } from "../ui/voice/voice-input";
import { useUploadCheck } from "../upload-limits";

type Kind = "as_planned" | "over" | "under" | "not_done";
type Result = { ok: boolean; done?: "step" | "task" | "not_done"; minutes?: number; needsEvidence?: boolean; code?: string; message?: string };

const AMOUNTS = [15, 30, 60] as const;
const FAILURE: Record<string, string> = {
  MATERIALS_PREPARING: "这项任务的材料还在准备，准备好后再确认。",
  CONFIRM_NOT_FOUND: "找不到这个时间块，可能已被删除。",
  ACTIVITY_MINUTES_UNAVAILABLE: "屏幕记录里没有这段时间的数据。"
};
const duration = (minutes: number, t: Translate) => minutes >= 60
  ? minutes % 60 ? t("{{h}} 小时 {{m}} 分钟", { h: Math.floor(minutes / 60), m: minutes % 60 }) : t("{{h}} 小时", { h: Math.floor(minutes / 60) })
  : t("{{m}} 分钟", { m: minutes });

/** The answer as the body the confirm route reads. Exported for its test. */
export function confirmBody(kind: Kind, extra: { minutes?: number; useActivity?: boolean; note?: string; files?: File[] } = {}): FormData {
  const form = new FormData();
  form.set("kind", kind);
  if (extra.minutes) form.set("minutes", String(extra.minutes));
  if (extra.useActivity) form.set("useActivity", "1");
  if (extra.note?.trim()) form.set("note", extra.note.trim());
  for (const file of extra.files ?? []) form.append("file", file);
  return form;
}

/**
 * Two rows (docs/loop-and-scout.md §3): 按预估完成 / 超出预估 / 少于预估 / 未执行, and after 超出 or 少于 by how much. With the screen
 * record's detail consent its estimate is offered as one tap. Confirming the last step of a milestone-bound task can carry its evidence.
 */
export function ConfirmForm({ view }: { view: ConfirmView }) {
  const t = useT();
  const [kind, setKind] = useState<Kind | undefined>();
  const [custom, setCustom] = useState("");
  const [note, setNote] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  // A file over the upload limits is refused as it is picked, before anything is sent.
  const check = useUploadCheck("evidence");
  const [refusal, setRefusal] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | undefined>(view.answered ? { ok: true, ...(view.answered.minutes ? { minutes: view.answered.minutes } : {}),
    done: view.answered.outcome === "not_done" ? "not_done" : view.lastStep ? "task" : "step" } : undefined);
  const evidenceAllowed = view.lastStep && view.milestoneBound;

  const send = async (answer: Kind, extra: { minutes?: number; useActivity?: boolean } = {}) => {
    setBusy(true);
    const response = await fetch(`/api/confirm/${encodeURIComponent(view.messageId)}`, { method: "POST",
      body: confirmBody(answer, { ...extra, ...(evidenceAllowed && answer !== "not_done" ? { note, files } : {}) }) }).catch(() => undefined);
    const body = await response?.json().catch(() => undefined) as Result | undefined;
    setResult(body ?? { ok: false });
    setBusy(false);
  };

  const label = view.step ? `${view.title} · ${view.step}` : view.title;
  if (result?.ok) {
    return <section className="confirm-card" aria-live="polite">
      <h2>{label}</h2>
      <p>{result.done === "not_done" ? t("已记下：这块没有执行，系统会把它排到后面的空档。")
        : result.done === "task" ? t("已记下：用时 {{duration}}，任务已提交。", { duration: duration(result.minutes ?? view.blockMinutes, t) })
        : t("已记下：用时 {{duration}}，这一步已完成。", { duration: duration(result.minutes ?? view.blockMinutes, t) })}</p>
      {result.needsEvidence && <p className="confirm-note">{t("这项任务挂在里程碑上，附上成果后才能通过验收。")}
        <a href={`/workbench/${encodeURIComponent(view.orderId)}#complete`}>{t("去任务页补交")}</a></p>}
      <a className="secondary-button" href="/">{t("回到今日")}</a>
    </section>;
  }

  return <section className="confirm-card">
    <h2>{label}</h2>
    <p className="confirm-when">{view.lastStep
      ? t("{{day}} {{start}}–{{end}}，预估 {{duration}}，这是最后一步", { day: view.day.slice(5).replace("-", "/"), start: view.start, end: view.end, duration: duration(view.blockMinutes, t) })
      : t("{{day}} {{start}}–{{end}}，预估 {{duration}}", { day: view.day.slice(5).replace("-", "/"), start: view.start, end: view.end, duration: duration(view.blockMinutes, t) })}</p>
    {view.activityMinutes ? <p className="confirm-activity">{t("屏幕记录约 {{duration}}", { duration: duration(view.activityMinutes, t) })}
      <button type="button" className="secondary-button" disabled={busy} onClick={() => void send("as_planned", { useActivity: true })}>{t("采用")}</button></p> : null}
    <div className="confirm-row" role="group" aria-label={t("完成情况")}>
      <button type="button" className="primary-button" disabled={busy} onClick={() => void send("as_planned")}>{t("按预估完成")}</button>
      <button type="button" className="secondary-button" aria-pressed={kind === "over"} disabled={busy} onClick={() => setKind("over")}>{t("超出预估")}</button>
      <button type="button" className="secondary-button" aria-pressed={kind === "under"} disabled={busy} onClick={() => setKind("under")}>{t("少于预估")}</button>
      <button type="button" className="secondary-button" disabled={busy} onClick={() => void send("not_done")}>{t("未执行")}</button>
    </div>
    {(kind === "over" || kind === "under") && <div className="confirm-row" role="group" aria-label={kind === "over" ? t("超出多少") : t("少了多少")}>
      {AMOUNTS.map((amount) => <button key={amount} type="button" className="secondary-button" disabled={busy}
        onClick={() => void send(kind, { minutes: amount })}>{duration(amount, t)}</button>)}
      <label className="confirm-custom"><span>{t("自定义")}</span>
        <input type="number" min={1} max={600} inputMode="numeric" value={custom} onChange={(event) => setCustom(event.target.value)} disabled={busy} /> {t("分钟")}</label>
      <button type="button" className="secondary-button" disabled={busy || !(Number(custom) > 0)} onClick={() => void send(kind, { minutes: Number(custom) })}>{t("记下")}</button>
    </div>}
    {evidenceAllowed && <div className="confirm-evidence">
      <p>{t("这项任务挂在里程碑上，附上成果才能通过验收（可以之后再补）。")}</p>
      <label><span>{t("成果说明")}</span><VoiceField kind="note"><input value={note} maxLength={500} placeholder={t("例如：作业 3 第 1–4 题解答")} onChange={(event) => setNote(event.target.value)} disabled={busy} /></VoiceField></label>
      <label><span>{t("文件")}</span><input type="file" multiple accept="image/*,application/pdf,text/plain" disabled={busy}
        onChange={(event) => { const screened = check(event.target.files ?? []); setFiles(screened.files); setRefusal(screened.refusal); }} /></label>
      {refusal && <p role="alert">{refusal}</p>}
    </div>}
    {result && !result.ok && <p role="status">{FAILURE[result.code ?? ""] ? t(FAILURE[result.code ?? ""]!) : result.message ?? t("未能记下，请重试。")}</p>}
  </section>;
}
