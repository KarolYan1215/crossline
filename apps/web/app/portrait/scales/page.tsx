import { AppShell } from "../../app-shell";
import { requireSessionContext } from "../../../lib/access-guard";
import { ScalePage } from "./scale-page";
import "../../onboarding/onboarding-v3.css";

export const dynamic = "force-dynamic";

/**
 * The scale on its own page (2026-12-01, the owner's complaint 10): reached from the portrait's 「做量表」 / 「补做量表」, never a step
 * before the interview. Every tap is saved at once (`/api/onboarding/scale`), so leaving and coming back picks it up where it stopped.
 */
export default async function ScalesPage() {
  await requireSessionContext();
  return <AppShell active={"画像"} className="subpage portrait-page"><div className="subpage-inner">
    <ScalePage />
  </div></AppShell>;
}
