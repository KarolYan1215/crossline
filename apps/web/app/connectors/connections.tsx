import { CodexAccountControl } from "./codex-account-control";
import { InvitePanel } from "../connect/invite-panel";
import { ModelProviderCard } from "../settings/model-provider-card";
import { CalendarSources } from "./calendar-sources";
import { CalendarApps } from "./calendar-apps";
import { CalendarSubscriptions } from "./calendar-subscriptions";
import { SourceFolders } from "./source-folders";
import { TailscaleTrust } from "./tailscale-trust";
import { DeviceLeases } from "./device-leases";
import { effectiveSchedulePreferences, getStore, loadCalendarConnectorState } from "../../lib/crossline";
import { publishStatus } from "../../lib/calendar-publish";
import { CalendarWriteLogin } from "./calendar-write-login";
import { CALENDAR_FEED_TOKEN_SETTING, CALENDAR_IMIP_RECIPIENT_SETTING, localStamp, type AccessContext } from "@crossline/core";
import { CalendarWritePaths } from "./calendar-write-paths";
import { writePathStatuses } from "../../lib/calendar-write";
import { Tag } from "../ui/tag";
import { graphConfigured, isHostedBeta } from "../../lib/hosting";
import { tOf } from "../../lib/locale";
import { publicBaseUrl } from "../../lib/public-url";
import { outlookReadStatus } from "../../lib/device";
import { devicePrimaryUrl } from "../../lib/device-mode";

/**
 * The calendar as one module (it was two cards that did not mention each other): which calendars are read, the last sync, and
 * whether the Crossline calendar has an account to write to. Settings → 连接.
 */
export function CalendarModule({ ctx }: { ctx: AccessContext }) {
  const t = tOf(ctx);
  const calendar = loadCalendarConnectorState(ctx);
  const publish = publishStatus(ctx);
  const zone = effectiveSchedulePreferences(ctx).preferences.timeZone;
  // A failure older than the last write that went through is over.
  const failure = publish.failure && (!publish.last || publish.failure.at > publish.last.at) ? publish.failure : undefined;
  // The Microsoft calendar (read sync, the writer's sign-in, the calendar list) needs an Entra app this install may not have: the
  // hosted beta has none, and there its cards only offered a sign-in that could not work and a list that answered 404.
  const graph = graphConfigured() || !isHostedBeta();
  const store = getStore();
  const token = store.getSetting(ctx.workspaceId, CALENDAR_FEED_TOKEN_SETTING);
  const base = publicBaseUrl();
  // Who reads Outlook (docs/device-mode.md 「Outlook 日历」): the hosted site with the account's own Microsoft sign-in there, and the
  // linked computer for any account the site does not read. The read sign-in is offered where the site's worker answers it: on the
  // site, and on a linked computer, whose page forwards it there.
  const outlook = outlookReadStatus(ctx.workspaceId);
  const readLogin = isHostedBeta() || Boolean(devicePrimaryUrl());
  return <div className="st-modules">
    <div id="calendar-write"><CalendarWritePaths initial={writePathStatuses(ctx)} feedUrl={token ? `${base}/api/calendar/feed/${token}.ics` : ""}
      recipient={store.getSetting(ctx.workspaceId, CALENDAR_IMIP_RECIPIENT_SETTING) ?? ""} graphAvailable={graph} /></div>
    {graph && <section className="st-card" aria-label={t("日历状态")}>
      <header><h3>{t("日历")}</h3></header>
      <div className="st-row"><span className="st-row-label">{t("读取")}<small>{calendar.synced
        ? [t("今日导入 {{count}} 个日程", { count: calendar.importedBlocks }), calendar.lastChangeAt
          ? t("最近变化 {{when}}（{{count}} 项）", { when: localStamp(calendar.lastChangeAt, zone), count: calendar.lastChangeCount }) : t("无变化")].join(" · ")
        : t("尚未完成首次同步")}</small></span>
        <Tag tone={calendar.synced ? "ok" : "warn"}>{calendar.synced ? t("只读同步中") : t("未连接")}</Tag></div>
      {outlook.hosted.length > 0 && <div className="st-row"><span className="st-row-label">{t("Outlook 由网页版读取")}<small>{outlook.hosted.join(" / ")}{
        t("。网页版用这个账号自己的微软登录只读；电脑关机时照常更新，手机上也能改读哪些日历。")}</small></span><Tag tone="ok">{t("只读")}</Tag></div>}
      <div className="st-row"><span className="st-row-label">{t("写入 Crossline 日历")}<small>{t("只写入名为 Crossline 的日历，只改动本应用创建且未被手动修改的日程")}</small></span>
        <Tag tone={!publish.account ? "neutral" : failure ? "warn" : "ok"}>{!publish.account ? t("未设置账户") : failure ? t("写入未完成") : t("自动写入中")}</Tag></div>
      {publish.account && <div className="st-row"><span className="st-row-label">{t("最近一次写入")}<small>{[publish.last
        ? `${localStamp(publish.last.at, zone)} · ${t("新增 {{created}}、调整 {{updated}}、移除 {{deleted}}、不变 {{unchanged}}", publish.last)}`
        : t("尚未写入"), ...(publish.last?.keptAsEdited ? [t("{{count}} 条按本人修改处理，保持原样", { count: publish.last.keptAsEdited })] : [])].join(" · ")
        }{t("。计划变化后约 2 分钟内写入，最迟 10 分钟。")}</small></span></div>}
      <CalendarWriteLogin relogin={publish.account} />
      {failure && <div className="st-row"><span className="st-row-label">{t("写入未完成")}<small>{localStamp(failure.at, zone)} · {failure.text}{failure.relogin
        ? t("。用上面的「获取登录代码」重新登录后会自动重试") : ""}{t("。其他日历未受影响。")}</small></span>
        <a href="/approvals#asks">{t("去处理")}</a></div>}
    </section>}
    {outlook.computer && <section className="st-card" aria-label={t("Outlook 日历")}>
      <header><h3>{t("Outlook 日历")}</h3></header>
      <div className="st-row"><span className="st-row-label">{t("由这台电脑读取")}<small>{[
        t("{{calendars}}：{{count}} 个日程", { calendars: outlook.computer.calendars.join(" / "), count: outlook.computer.events }),
        t("最近读取 {{when}}", { when: localStamp(outlook.computer.readAt, zone) })].join(" · ")}{t("。电脑用它自己的微软登录只读，不写入；电脑关机时保留最近一次读到的日程。在下面「读取的日历」里用同一个微软账号登录后改由网页版读取，电脑随后停止读取。")}</small></span>
        <Tag tone="ok">{t("只读")}</Tag></div>
    </section>}
    <CalendarApps />
    <div id="calendar-subscriptions"><CalendarSubscriptions /></div>
    <SourceFolders />
    {graph && <CalendarSources readLogin={readLogin} />}
  </div>;
}

/** Translated where the panel shows it (`InvitePanel` runs `t` on its lead). */
const INVITE_LEAD = "申请内测：用开发者提供的模型（邮件审批），或填入收到的邀请码。";

/** The model service and provider (settings → 高级, 2026-12-01). */
export function ModelConnections() {
  return <div className="st-modules">
    <div id="model"><CodexAccountControl /></div>
    <ModelProviderCard local={!isHostedBeta()} />
  </div>;
}

/** Access and devices (settings → 账户与设备, 2026-12-01): the invite, the private network identity, devices allowed to queue offline. */
export function DeviceConnections() {
  return <div className="st-modules">
    <InvitePanel lead={INVITE_LEAD} />
    {!isHostedBeta() && <TailscaleTrust />}
    <DeviceLeases />
  </div>;
}
