"use client";

import { useState } from "react";
import type { TaskDetail } from "../../lib/task-detail";
import { useDesktopShell } from "../../lib/desktop-bridge";
import { cleanText } from "../materials/humanize";
import { isTutorialPart } from "../materials/kinds";
import { preparedFiles } from "../task/prepared";
import { useT } from "../locale-context";

export type MaterialLink = { href: string; name: string; external?: true };

/**
 * Everything a block's work starts from, by name and link (item 8, 2026-12-01): the person's own files, the tutorial, the prepared files,
 * the assistant's results and the links from the mail the task came from. Exported for its test.
 */
export function blockMaterials(detail: Pick<TaskDetail, "id" | "sources" | "preparedMaterials" | "agentOutputs" | "mailLinks">): MaterialLink[] {
  const id = encodeURIComponent(detail.id);
  const tutorial = detail.preparedMaterials.some((item) => /manual\.md$/.test(item.uri));
  return [
    ...detail.sources.map((doc) => ({ href: `/workbench/${id}/material?doc=${encodeURIComponent(doc.id)}`, name: cleanText(doc.fileName) })),
    ...(tutorial ? [{ href: `/materials/${id}`, name: "教程" }] : []),
    ...detail.preparedMaterials.filter((item) => !isTutorialPart(item.uri))
      .map((item) => ({ href: `/api/work-orders/${id}/materials?uri=${encodeURIComponent(item.uri)}`, name: cleanText(item.fileName), external: true as const })),
    ...preparedFiles(detail).map((file) => ({ ...file, name: cleanText(file.name), external: true as const })),
    ...(detail.mailLinks ?? []).map((href) => ({ href, name: href.replace(/^https?:\/\//, "").replace(/\/$/, ""), external: true as const }))
  ];
}

/**
 * The block's 「材料」: one button that opens a short list, on the day panel's block and on Today's next step alike. On the local edition
 * (the desktop window's bridge is there) a project with a result folder also gets 「打开项目文件夹」, opened by the bridge's `openFolder`.
 */
export function BlockMaterials({ detail }: { detail: TaskDetail }) {
  const t = useT();
  const shell = useDesktopShell();
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const links = blockMaterials(detail);
  const folders = shell ? detail.resultFolders ?? [] : [];
  const count = links.length + folders.length;
  return <div className="dq-materials">
    <button type="button" className="secondary" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
      {count ? t("材料 · {{count}}", { count }) : t("材料")}</button>
    {open && <ul className="dq-materials-list">
      {links.map((link) => <li key={link.href}>
        <a href={link.href} {...(link.external ? { target: "_blank", rel: "noreferrer" } : {})}>{link.name === "教程" ? t("教程") : link.name}</a></li>)}
      {folders.map((path) => <li key={path}>
        <button type="button" title={path} onClick={() => { setFailed(false); void shell!.openFolder(path).catch(() => setFailed(true)); }}>
          {t("打开项目文件夹")} <small className="muted">{path.split(/[\\/]/).filter(Boolean).at(-1) ?? path}</small></button></li>)}
      {!count && <li className="muted">{t("暂无材料。")} <a href={`/workbench/${encodeURIComponent(detail.id)}#materials`}>{t("打开任务")}</a></li>}
      {failed && <li role="status"><small>{t("未能打开文件夹")}</small></li>}
    </ul>}
  </div>;
}
