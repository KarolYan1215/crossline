"use client";

import { useState } from "react";
import { useT } from "../locale-context";

/** The explainer's run (`POST /api/plan/explain`), which the button starts; exported for its test. */
export const requestExplanation = () => fetch("/api/plan/explain", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
  .catch(() => undefined);

/**
 * Asks for a written account of the current ordering and reloads once the run has started; the text lands as a `plan.explained`
 * event the page reads back. The ordering itself is shown above it from the scheduler's own result, so this is optional.
 */
export function PlanExplainButton({ hasExplanation, stale = false }: { hasExplanation: boolean;
  /** The plan changed since the text was written: said beside the button, with what 更新 costs. */
  stale?: boolean }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    await requestExplanation();
    setTimeout(() => location.reload(), 4000);
  };
  return <>
    {stale && !busy && <small className="muted" role="status">{t("说明写成后计划又有改动，可能已过时。更新会用模型额度，约一分钟。")}</small>}
    <button type="button" className="plan-sync" disabled={busy} onClick={run}>
      {busy ? t("生成中…") : hasExplanation ? t("更新文字说明") : t("生成文字说明")}
    </button>
  </>;
}
