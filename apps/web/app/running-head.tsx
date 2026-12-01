"use client";
import { Ellipsis, UserRound } from "lucide-react";
import { NAV_ITEMS, PHONE_MORE, SIDE_ITEMS } from "./nav-items";
import { PendingBadge } from "./pending-badge";
import { UndoCenter } from "./undo-center";
import { SignOutButton, signOutHere } from "./sign-out-button";
import { LocaleSwitch } from "./locale-switch";
import { NoticeBell } from "./notice-bell";
import { TopSearch } from "./top-search";
import { useT } from "./locale-context";
import { NavLink } from "./ui/nav-link";
import { MenuButton } from "./ui/controls";
import { ICON } from "./ui/icon-button";
import { HelperFace, useHelper } from "./helper-state";
import { layoutMenuItems } from "./ui/layout-sync";

/**
 * The header every signed-in page shares (from `AppShell`); a client component so its labels follow the page's language (docs/i18n.md).
 * Under 1025px it is the whole navigation (the name, the four views, 待确认 and 设置). On a wider screen the side bar navigates and this
 * is only the cluster at the top right: search, undo, the bell, the language and the account menu (shell.css).
 */
/** The side bar's pages the row above does not show: everything in the phone's 「更多」 but 计划与复盘 (in the row) and 设置 (beside it). */
const MORE_ITEMS = PHONE_MORE.filter((item) => item.href !== "/plan" && item.href !== "/settings");

export function RunningHead({ active, focus }: { active?: string | undefined; focus: boolean }) {
  const t = useT();
  const go = (href: string) => () => { location.href = href; };
  // The account's face is the 小帮手's figure (2026-10-31, the owner), the plain icon until one is drawn or picked.
  const { avatar } = useHelper();
  return <header className="running-head" data-focus={focus || undefined}>
    <NavLink className="wordmark" href="/">Crossline</NavLink>
    <nav aria-label={t("主导航")}>{(focus ? [] : NAV_ITEMS).map((item) =>
      <NavLink href={item.href} key={item.label} className={item.label === active ? "active" : ""} aria-current={item.label === active ? "page" : undefined}>{t(item.short ?? item.label)}</NavLink>)}
      {/* Without the side bar the pages it alone listed (记账本, Agent 产出, 自动化, 画像, 导入) had no way in under 1025px (2026-11-11). */}
      {!focus && <MenuButton label={t("更多")} icon={<Ellipsis {...ICON} />} items={[...MORE_ITEMS.map((item) => ({ label: t(item.label), onSelect: go(item.href) })), ...layoutMenuItems(t)]} />}</nav>
    <div className="system-state">
      {(focus ? SIDE_ITEMS.filter((item) => item.href === "/settings") : SIDE_ITEMS).map((item) => <NavLink href={item.href} key={item.label} className={item.label === active ? "active" : ""} aria-current={item.label === active ? "page" : undefined}>
        {t(item.label)}{item.badge && <PendingBadge />}</NavLink>)}
      {!focus && <TopSearch />}
      <UndoCenter />
      {!focus && <NoticeBell />}
      <LocaleSwitch sync />
      <SignOutButton />
      {!focus && <span className="account-menu"><MenuButton label={t("账号")} icon={avatar ? <HelperFace src={avatar} size="reply" /> : <UserRound {...ICON} />} items={[
        { label: t("设置"), onSelect: go("/settings") },
        { label: t("画像"), onSelect: go("/portrait") },
        // Text size and 恢复默认布局 (ui/layout-model.ts): kept for the account, per device class.
        ...layoutMenuItems(t),
        { label: t("退出登录"), onSelect: () => { void signOutHere(); } }
      ]} /></span>}
    </div>
  </header>;
}
