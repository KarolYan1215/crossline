"use client";
import { PHONE_MORE, PHONE_TABS } from "./nav-items";
import { PendingBadge } from "./pending-badge";
import { useT } from "./locale-context";
import { NavLink } from "./ui/nav-link";
import { SignOutButton } from "./sign-out-button";
import { layoutMenuItems } from "./ui/layout-sync";

// The tab bar is what a thumb reaches most: Today, the lines, the tasks and 待确认 (with its count, 2026-10-29: it had been behind 「更多」).
// 计划与复盘, 记账本, the portrait, the agent pages, imports and the settings sit behind a fifth tab (2026-11-10). A native disclosure needs no client script to open.
export function BottomNav({ active }: { active?: string | undefined }) {
  const t = useT();
  return <nav className="bottom-nav" aria-label={t("主导航（移动端）")}>
    {PHONE_TABS.map((item) => <NavLink key={item.label} href={item.href} className={item.label === active ? "active" : ""}
      aria-current={item.label === active ? "page" : undefined}>{t(item.label)}{item.badge && <PendingBadge />}</NavLink>)}
    <details className="bottom-nav-more">
      <summary>{t("更多")}</summary>
      <div className="bottom-nav-more-panel">
        {PHONE_MORE.map((item) => <NavLink key={item.label} href={item.href} className={item.label === active ? "active" : ""}>{t(item.label)}</NavLink>)}
        {/* Text size and 恢复默认布局, for this phone's layout (ui/layout-model.ts). */}
        {layoutMenuItems(t).map((item) => <button key={item.label} type="button" className="bottom-nav-more-action" onClick={item.onSelect}>{item.label}</button>)}
        {/* On a phone signing out lives here, so the header's controls stay on one row (2026-10-28). */}
        <SignOutButton />
      </div>
    </details>
  </nav>;
}
