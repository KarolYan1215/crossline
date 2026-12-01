import { AppShell } from "../app-shell";
import { OnboardingWorkspace } from "./onboarding-workspace";
import "./onboarding-v3.css";
import { requireSessionContext } from "../../lib/access-guard";
import { tOf } from "../../lib/locale";
import { startReadiness } from "../../lib/start-gate";
import { headers } from "next/headers";
import { guessSubscriptionGuide } from "@crossline/core";
import { getAuth } from "../../lib/auth";

export const dynamic = "force-dynamic";

/**
 * Learning who someone is, before anything is planned (docs/onboarding-v3.md): materials and decisions on the left, the conversation in the
 * middle, and on the right what the answers are building. Until the start standard stands, the frame offers nothing else to go to.
 */
export default async function OnboardingPage({ searchParams }: { searchParams: Promise<{ line?: string }> }) {
  const ctx = await requireSessionContext();
  const { line } = await searchParams;
  const valid = line && /^[a-z0-9-]{1,40}$/.test(line) ? line : undefined;
  // The frame opens once the person can use every page: the start standard stands and they confirmed it.
  const focus = !valid && !startReadiness(ctx).ready;
  const t = tOf(ctx);
  // The calendar step opens the guide for the sign-in address's provider; only the guess goes to the page, not the address.
  const email = await (async () => { try { return (await getAuth().api.getSession({ headers: await headers() }))?.user.email; } catch { return undefined; } })();
  // The side bar's 访谈 entry (2026-12-01); `active` names the view in the frame's own table, not shown text.
  return <AppShell active={"访谈"} className="ob-page" focus={focus} corner={false}>
    <h1 className="sr-only">{t("访谈")}</h1>
    <OnboardingWorkspace line={valid} calendarGuide={guessSubscriptionGuide(email)} />
  </AppShell>;
}
