"use client";
import type { ReactNode } from "react";
import { authClient } from "./auth-client";
import { clearOfflineData, currentWorkspaceId } from "./offline-queue";
import { useT } from "./locale-context";

/**
 * Clears this browser's offline Dexie database and remembered workspace/device id before signing out —
 * the next person to use this browser must start from nothing, not read the previous account's queued
 * captures and in-flight work-order actions. Order matters: the workspace id has to be read *before*
 * `signOut()` clears the session, since nothing server-side can tell this browser which workspace it
 * was using afterward. `signedOut=1` keeps an installed copy's sign-in page from walking straight back in on the Codex login it still
 * holds (local-login.tsx).
 */
export async function signOutHere(): Promise<void> {
  const workspaceId = currentWorkspaceId();
  if (workspaceId) await clearOfflineData(workspaceId).catch(() => undefined);
  await authClient.signOut();
  location.href = "/login?signedOut=1";
}

/** `icon`: the side bar's form, the icon before the words. */
export function SignOutButton({ icon }: { icon?: ReactNode }) {
  const t = useT();
  return <button type="button" className="sign-out-button" onClick={() => { void signOutHere(); }}>{icon}{t("退出登录")}</button>;
}
