"use client";

import { useState } from "react";
import { KIT_DOCUMENT_KINDS, KIT_DOCUMENT_LABEL, type ApplyKit, type KitDocumentKind } from "@crossline/core";
import { useT } from "../locale-context";
import "./apply-kit-card.css";

export type CardFile = { id: string; fileName: string };

/**
 * The files and short answers of the 代填隐私卡 (docs/opportunity-agent.md §18.3; files uploaded since 2026-12-01). A file is uploaded
 * as an ordinary source document and named here by its id: the résumé is the profile's `resume` item, every other kind a kit document.
 * The same file reaches the person's computer through the ledger mirror, so no path on one machine is ever typed. Each kit edit is a
 * new version; the history says what changed, and each run records the version it used.
 */
export function ApplyKitSection({ kit, files, resume }: { kit: ApplyKit; files: CardFile[]; resume?: string | undefined }) {
  const t = useT();
  const [answer, setAnswer] = useState<{ id?: string; prompt: string; text: string } | undefined>();
  const [busy, setBusy] = useState<KitDocumentKind | undefined>();
  const [note, setNote] = useState("");
  const name = (id: string | undefined) => files.find((file) => file.id === id)?.fileName;
  const json = (url: string, method: "POST" | "DELETE", body?: unknown) =>
    fetch(url, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }).catch(() => undefined);
  const send = async (body: Record<string, unknown>) => {
    const response = await json("/api/apply-kit", "POST", body);
    if (!response?.ok) { setNote(t("没有保存：内容为空、没有变化或已到上限")); return; }
    setNote("");
    window.location.reload();
  };
  const upload = async (kind: KitDocumentKind, file: File | undefined) => {
    if (!file) return;
    setBusy(kind);
    const form = new FormData();
    form.append("file", file);
    const stored = await fetch("/api/onboarding/sources", { method: "POST", body: form }).then((response) => response.ok ? response.json() as Promise<{ documents?: Array<{ id: string }> }> : undefined).catch(() => undefined);
    const documentId = stored?.documents?.[0]?.id;
    const saved = !documentId ? undefined : kind === "resume"
      ? await json("/api/apply-profile/resume", "POST", { value: documentId })
      : await json("/api/apply-kit", "POST", { op: "document", kind, label: file.name, documentId });
    setBusy(undefined);
    if (!saved?.ok) { setNote(t("文件没有传上去，请重试")); return; }
    setNote("");
    window.location.reload();
  };
  const picker = (kind: KitDocumentKind, label: string) => <label className="secondary-button st-kit-upload">
    {busy === kind ? t("正在上传…") : label}
    <input type="file" hidden disabled={busy !== undefined} accept=".pdf,.doc,.docx,.md,.txt,.png,.jpg,.jpeg,.zip"
      onChange={(event) => void upload(kind, event.target.files?.[0])} />
  </label>;

  return <div className="st-kit" id="apply-kit">
    <h4>{t("文件")}</h4>
    <p className="muted">{t("代填遇到上传框时只用这里的文件；文件和其他资料一样会被读成文字。身份证件扫描件不要放在这里。")}</p>
    <div className="st-row">
      <span className="st-row-label">{t("简历")}<small>{resume ? name(resume) ?? t("旧的本机路径：{{path}}，请重新上传", { path: resume }) : t("未上传")}</small></span>
      <span className="st-inline-form">
        {picker("resume", resume ? t("换一份") : t("上传简历"))}
        {resume && <button type="button" className="text-button" onClick={() => void json("/api/apply-profile/resume", "DELETE").then(() => window.location.reload())}>{t("删除")}</button>}
      </span>
    </div>
    {kit.documents.map((item) => <div className="st-row" key={item.id}>
      <span className="st-row-label">{t(KIT_DOCUMENT_LABEL[item.kind])} · {item.label}
        <small>{item.documentId ? name(item.documentId) ?? t("文件已不在资料里") : t("旧的本机路径，已不再使用，请重新上传")}</small></span>
      <span className="st-inline-form">
        <button type="button" className="text-button" onClick={() => void send({ op: "remove_document", id: item.id })}>{t("删除")}</button>
      </span>
    </div>)}
    <div className="st-inline-form">
      {KIT_DOCUMENT_KINDS.filter((kind) => kind !== "resume").map((kind) => <span key={kind}>{picker(kind, t("添加{{kind}}", { kind: t(KIT_DOCUMENT_LABEL[kind]) }))}</span>)}
    </div>

    <h4>{t("短答")} <small className="muted">{t("v{{version}}", { version: kit.version })}</small></h4>
    <p className="muted">{t("代填遇到长回答时只用这里的短答；用了短答的报名不会自动提交，会停在提交前。")}</p>
    {kit.answers.length === 0 && <p className="muted">{t("还没有短答，比如「一句话介绍自己」「为什么想参加」。")}</p>}
    {kit.answers.map((item) => <div className="st-row" key={item.id}>
      <span className="st-row-label">{item.prompt}<small>{item.text.length > 120 ? `${item.text.slice(0, 120)}…` : item.text}</small></span>
      <span className="st-inline-form">
        <button type="button" className="secondary-button" onClick={() => setAnswer({ id: item.id, prompt: item.prompt, text: item.text })}>{t("修改")}</button>
        <button type="button" className="text-button" onClick={() => void send({ op: "remove_answer", id: item.id })}>{t("删除")}</button>
      </span>
    </div>)}
    {answer
      ? <div className="st-kit-form">
        <input aria-label={t("问题")} placeholder={t("问题，例如：为什么想参加")} value={answer.prompt} onChange={(event) => setAnswer({ ...answer, prompt: event.target.value })} />
        <textarea aria-label={t("回答")} rows={4} maxLength={4000} value={answer.text} onChange={(event) => setAnswer({ ...answer, text: event.target.value })} />
        <span className="st-inline-form">
          <button type="button" className="secondary-button" onClick={() => void send({ op: "answer", ...answer })}>{t("保存")}</button>
          <button type="button" className="text-button" onClick={() => setAnswer(undefined)}>{t("取消")}</button>
        </span>
      </div>
      : <button type="button" className="text-button" onClick={() => setAnswer({ prompt: "", text: "" })}>{t("添加短答")}</button>}

    {kit.history.length > 0 && <details className="st-kit-history"><summary>{t("版本记录（{{count}}）", { count: kit.history.length })}</summary>
      <ol reversed>{[...kit.history].reverse().slice(0, 20).map((item) => <li key={item.version}>v{item.version} · {item.at.slice(0, 10)} · {item.change}</li>)}</ol>
    </details>}
    {note && <small role="alert">{note}</small>}
  </div>;
}
