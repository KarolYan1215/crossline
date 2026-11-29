import { GateGoalCard } from "./gate-goal-card";
import { gateGoal } from "../../lib/gates";
import { BIRTH_DATE_SETTING, BIRTH_YEAR_SETTING, readSelfCheck, SELF_CHECK_SETTING, ACTIVITY_HOURLY, BRIEF_TIME_SETTING, DEFAULT_QUIET, QUIET_HOURS_SETTING, atComputerByHour, type ActivityHour, AGENT_HISTORY_CONSENT, AGENT_HISTORY_SUMMARY, activityCategoryLabel, SLEEP_TRACKING_CONSENT, TELEMETRY_ENABLED_SETTING, type ActivityCategory, type AgentHistorySummary } from "@crossline/core";
import { assistantAvailable, nodeShellHost } from "@crossline/db";
import { AppShell } from "../app-shell";
import { LocalActivityToggle } from "./local-activity-toggle";
import { AgentHistoryCard } from "./agent-history-card";
import { RecordingCard } from "./recording-card";
import { ServerRecordingCard } from "./server-recording-card";
import { recordingOverview } from "../../lib/recordings";
import { TelemetryCard } from "./telemetry-card";
import { AutostartCard } from "./autostart-card";
import { DeviceCard } from "./device-card";
import { McpCard } from "./mcp-card";
import { autostartAvailable, readAutostart } from "../../lib/autostart";
import { isLocalInstall } from "../../lib/install-mode";
import { devicePrimaryUrl } from "../../lib/device-mode";
import { MachineTag } from "../ui/tag";
import { isHostedBeta } from "../../lib/hosting";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getAuth, isEmailAuthConfigured } from "../../lib/auth";
import { PasswordCard } from "./password-card";
import { DeleteAccountCard } from "./delete-account-card";
import { ResetAccountCard } from "./reset-account-card";
import { deletionRefused } from "../../lib/account-deletion";
import { EnergyCard, type EnergyStatus } from "./energy-card";
import { HEALTH_TOKEN_SETTING, energyModel, phoneDailyLatest, phoneHealthOn } from "../../lib/energy";
import { UsageCard } from "./usage-card";
import { ModelChoiceCard } from "./model-choice-card";
import { QuotaCard } from "./quota-card";
import { readQuota } from "../../lib/quota";
import { NotifyLevel, NotifyTimes } from "./notify-level";
import { TravelCard } from "./travel-card";
import { DeviceLocationCard } from "./device-location-card";
import { BirthDateCard } from "./birth-date-card";
import { deviceLocationState } from "../../lib/device-location";
import { PhonePush } from "./phone-push";
import { EffectivenessCard } from "./effectiveness-card";
import { SelfCheckCard } from "./self-check-card";
import { DesignCard } from "./design-card";
import { InstructionsCard } from "./instructions-card";
import { designView } from "../../lib/personal-design";
import { instructionsView } from "../../lib/instructions";
import { BackgroundModule } from "./background-module";
import { backgroundOverview } from "../../lib/background";
import { SettingsBrowser, type SettingsSection } from "./settings-browser";
import { SettingsStatus } from "./settings-status";
import { connectionStatus, interviewSetupDone, setupSteps } from "../../lib/settings-status";
import { ModuleSteps, SetupWizard } from "./setup-wizard";
import { NODE_TOKEN_SETTING } from "@crossline/core";
import { PersonalizationModule } from "./personalization";
import { ApplyCard } from "./apply-card";
import { loadApplyCard } from "../../lib/apply-profile";
import { MovedToAutomation } from "./moved-to-automation";
import { loadPreferences } from "../../lib/preferences";
import { CalendarModule, ConnectionsSection } from "../connectors/connections";
import { loadEffectiveness } from "../../lib/effectiveness";
import {
  ACTIVITY_BLACKLIST, ACTIVITY_DETAIL_CONSENT, ACTIVITY_PAUSED_UNTIL, dataDirectory, effectiveSchedulePreferences, getStore, LOCAL_ACTIVITY_CONSENT, planToday, readAvailability, toZonedInstant, travelStateOf
} from "../../lib/crossline";
import { requireSessionContext } from "../../lib/access-guard";
import { lineLabels } from "../../lib/lines";
import { OutputsMoved } from "./outputs-moved";
import { MailAccounts } from "../connectors/mail-accounts";
import { ImportCard } from "../connectors/import-card";
import { interviewStatus } from "../../lib/interview-status";
import { timed, timedSync } from "../../lib/sections";
import { memoForAsync } from "../../lib/ledger-memo";
import { localeFor } from "../../lib/locale";
import { tFor } from "../../lib/i18n";
import { LanguageCard } from "./language-card";
import { VoiceCard } from "./voice-card";
import { voicePreferences } from "../../lib/voice";

export const dynamic = "force-dynamic";
const USAGE_DAYS = 7;

/**
 * Everything configured rather than done, as modules under a left-hand index (a strip of tabs on a phone). When the person is free
 * and how the schedule is packed are set on the plan page, next to the schedule they change; what waits for a decision is on 待确认.
 */
export default async function SettingsPage({ searchParams }: { searchParams?: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await requireSessionContext();
  // The workflows moved to 自动化 (2026-11-10): an old 「去登录」 or 「查看风险」 link (`?login=` / `?flow=`) lands on that workflow's page.
  const asked = await searchParams;
  const moved = [asked?.login, asked?.flow].find((value): value is string => typeof value === "string" && value.length > 0);
  if (moved) redirect(`/automation/${encodeURIComponent(moved)}${asked?.login ? "?login=1" : ""}`);
  const locale = localeFor(ctx);
  const t = tFor(locale);
  const interview = timedSync("settings.interview", () => interviewStatus(ctx));
  const store = getStore();
  const setting = (key: string) => store.getSetting(ctx.workspaceId, key);
  const level = (value: string | null | undefined) => value === "granted" || value === "denied" ? value : "unasked";
  const consent = level(setting(LOCAL_ACTIVITY_CONSENT));
  const detail = level(setting(ACTIVITY_DETAIL_CONSENT));
  let blacklist: string[] = [];
  try { const parsed = JSON.parse(setting(ACTIVITY_BLACKLIST) ?? "[]") as unknown; if (Array.isArray(parsed)) blacklist = parsed.filter((word): word is string => typeof word === "string"); } catch { /* unreadable counts as empty */ }

  // Today's activity, drawn only at the detailed level the person chose; segments carry no window titles.
  const zone = effectiveSchedulePreferences(ctx).preferences.timeZone;
  const hours = Array.from({ length: 24 }, () => 0);
  const byCategory = new Map<string, number>();
  if (detail === "granted") {
    const since = toZonedInstant(planToday(ctx), "00:00", zone);
    const hourOf = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", hourCycle: "h23" });
    for (const segment of store.listActivitySegments(ctx.workspaceId, since)) {
      if (segment.idle) continue;
      for (let at = Math.max(Date.parse(segment.start), Date.parse(since)); at < Date.parse(segment.end); at += 60_000) {
        hours[Number(hourOf.format(new Date(at))) % 24]! += 1;
        byCategory.set(segment.category, (byCategory.get(segment.category) ?? 0) + 1);
      }
    }
  }

  const since = new Date(Date.now() - USAGE_DAYS * 86_400_000).toISOString();
  const host = process.env.CROSSLINE_TAILSCALE_HOSTNAME?.trim();
  const hosted = isHostedBeta();
  const deviceLinked = hosted && Boolean(store.getSetting(ctx.workspaceId, "device.token.sha256"));
  // 删除账号 is offered on the hosted beta to every account but the machine owner's; 清空数据重新开始 to every signed-in account,
  // an installed copy's included (lib/account-deletion.ts).
  // The signed-in account's email, also said on the mailbox card: mailboxes belong to the account they were connected under.
  const sessionEmail = await (async () => { try { return (await getAuth().api.getSession({ headers: await headers() }))?.user.email; } catch { return undefined; } })();
  const accountEmail = hosted || isLocalInstall() ? sessionEmail : undefined;
  const deletable = accountEmail && hosted && !deletionRefused(store, ctx.workspaceId) ? accountEmail : undefined;
  // On the hosted beta the app already is a web address; elsewhere the phone reaches this machine over the private network.
  const phoneUrl = hosted ? process.env.CROSSLINE_WEB_BASE_URL?.trim() || undefined
    : process.env.CROSSLINE_DEPLOYMENT_MODE === "private" && host ? `https://${host}` : undefined;
  // 精力: what the model reads now, and from how many nights and reports (docs/one-input.md §5).
  const energy = timedSync("settings.energy", () => energyModel(ctx, readAvailability(ctx)));
  const fortnight = new Date(Date.now() - 14 * 86_400_000).toISOString();
  const recentNights = energy.episodes.filter((episode) => episode.wakeAt >= fortnight);
  const phoneDaily = phoneDailyLatest(ctx.workspaceId);
  const energyStatus: EnergyStatus = { now: energy.predict(new Date().toISOString()),
    nights: { screen: recentNights.filter((episode) => episode.source === "screen").length, phone: recentNights.filter((episode) => episode.source !== "screen").length },
    reports: energy.calibration.reports, agreement: energy.calibration.agreement, phoneConnected: Boolean(store.getSetting(ctx.workspaceId, HEALTH_TOKEN_SETTING)),
    sleepTracking: store.getSetting(ctx.workspaceId, SLEEP_TRACKING_CONSENT) === "granted",
    inputRhythm: store.getSetting(ctx.workspaceId, "activity.inputRhythm") === "granted",
    camera: store.getSetting(ctx.workspaceId, "energy.camera") === "granted",
    phoneHealth: phoneHealthOn(ctx.workspaceId), ...(phoneDaily ? { phoneDaily } : {}),
    signals: energy.covariates.map(({ id, label, use, evaluated, hitsWith, hitsWithout, enabled }) => ({ id, label, use, evaluated, hitsWith, hitsWithout, enabled })) };

  // This computer's own readings (folders, screen, idle stretches, coding agents' logs) are the machine owner's only.
  const machine = assistantAvailable(store, ctx.workspaceId);
  // The account's own compute node with the shell allowed on it: the assistant runs commands there (docs/compute-node.md P3).
  const shellNode = machine ? undefined : nodeShellHost(store, ctx.workspaceId);
  // 报名资料卡 and the registrations filled from it: the machine owner's only (docs/opportunity-agent.md §0).
  const apply = loadApplyCard(ctx.workspaceId);
  // When the person is at the computer, hour by hour (activity.hourly, under the activity consent).
  const recordings = recordingOverview(store, ctx.workspaceId, dataDirectory(), zone);
  const usualDay = (() => { try { return atComputerByHour(JSON.parse(setting(ACTIVITY_HOURLY) ?? "[]") as ActivityHour[], zone); } catch { return undefined; } })();
  const autostart = autostartAvailable() ? await readAutostart() : undefined;
  // The quota is read once, for the status overview and for 用量与体检.
  const quota = await timed("settings.quota", () => memoForAsync(`quota:${ctx.workspaceId}`, 60_000, () => readQuota(ctx)));
  const connections = connectionStatus(ctx, quota, { machine, phoneUrl: Boolean(phoneUrl) });
  // 设置向导: every step of a complete setup, done or not (2026-11-06).
  const steps = setupSteps(t, { rows: connections, modelConnected: quota.available, interviewDone: interviewSetupDone(interview), hosted,
    computerLinked: deviceLinked || Boolean(setting(NODE_TOKEN_SETTING)) });
  const stepsIn = (module: string) => steps.filter((step) => step.module === module);
  const alertsIn = (hrefs: string[]) => connections.filter((row) => row.state === "warn" && hrefs.includes(row.action.href)).length;
  // The index, one module at a time (2026-10-28 redesign): each module with its icon, the cards of a long one under it, and how many of its
  // connections need the person. Connections come second: they are what the person most often comes here for.
  const sections: SettingsSection[] = [
    { id: "general", label: t("通用"), alerts: alertsIn(["#phone"]), parts: [{ id: "phone", label: t("手机访问与推送") }, ...(hosted || isLocalInstall() ? [{ id: "device", label: t("这台电脑") }] : [])] },
    { id: "calendar", label: t("日历与连接"), alerts: alertsIn(["#calendar", "#calendar-subscriptions", "#mail", "#model"]),
      parts: [{ id: "calendar-subscriptions", label: t("订阅日历") }, { id: "mail", label: t("邮箱") }, { id: "import", label: t("从其他工具导入") }, { id: "mcp", label: t("在其他 AI 里用 Crossline") }, { id: "model", label: t("模型连接") }, { id: "model-choice", label: t("模型与思考强度") }] },
    { id: "notify", label: t("时间与提醒"), parts: [{ id: "travel", label: t("出行") }] },
    { id: "automation", label: t("自动化与助手"), parts: [{ id: "outputs", label: t("助手产出") }] },
    { id: "background", label: t("后台任务") },
    { id: "personal", label: t("个性化") },
    { id: "design", label: t("规则与指令") },
    ...(apply ? [{ id: "apply", label: t("报名资料卡") }] : []),
    { id: "privacy", label: t("隐私与屏幕活动") },
    { id: "energy", label: t("精力与手机健康"), alerts: alertsIn(["#energy"]) },
    ...(machine || recordings.server ? [{ id: "recordings", label: t("录音转写") }] : []),
    { id: "usage", label: t("用量与体检") }
  ];

  // `active` names the view in the frame's own table (i18n-ignore on the next line), not shown text.
  return <AppShell active="设置" className="subpage settings-page"><div className="subpage-inner">
    {/* Workflows, line skills, the opportunity agent and what the assistant may do moved to 自动化 (2026-11-10); old links follow. */}
    <MovedToAutomation />
    <SettingsBrowser title={t("设置")} sub={isLocalInstall() ? t("每项改动即时保存，保存失败会还原。标「这台电脑」的只管这台电脑，其余设置属于账号，网页版和这里一样") : t("每项改动即时保存，保存失败会还原")} sections={sections} status={<SettingsStatus rows={connections} />}
      tools={<SetupWizard steps={steps} />}>
        <section id="general" className="st-section" aria-labelledby="st-general"><h2 id="st-general" className="ds-serif">{t("通用")}</h2>
          <ModuleSteps steps={stepsIn("general")} />
          <div className="st-modules">
            <LanguageCard />
            <VoiceCard initial={voicePreferences(ctx)} />
            {!isLocalInstall() && isEmailAuthConfigured() && <PasswordCard />}
            <section className="st-card" aria-label={t("个人情况")}>
              <header><h3>{t("个人情况")}</h3><small>{t("主线、项目、日期与长期目标的来源")}</small></header>
              <div className="st-row"><span className="st-row-label">{t("访谈")}<small>{!interview.started ? t("尚未开始")
                : interview.complete ? t("已完成；补充或修改后，里程碑草稿按新情况重新设计")
                  : [interview.ended ? t("访谈已结束") : t("未完成"),
                    ...(interview.ended ? [] : [t("第 {{stage}}/{{stages}} 阶段", { stage: interview.stageIndex, stages: interview.stageCount })]),
                    ...(interview.openQuestions ? [t("待答 {{count}} 题", { count: interview.openQuestions })] : []),
                    ...(interview.parked ? [t("问题已列在待决事项")] : [])].join(" · ")}</small></span>
                <a className="secondary-button" href="/onboarding">{interview.started && !interview.complete ? t("继续访谈") : t("打开访谈")}</a></div>
            </section>
            <section className="st-card" aria-label={t("手机访问")} id="phone">
              <header><h3>{t("手机访问")}</h3><small>{hosted ? t("手机与电脑用同一个账号、同一本账") : t("与电脑同一账本；本机需保持运行")}</small></header>
              {phoneUrl ? <>
                <div className="st-row"><span className="st-row-label">{t("地址")}<small>{hosted ? t("在手机浏览器打开并登录，添加到主屏幕") : t("手机连接同一私有网络后打开，添加到主屏幕")}</small></span><a href={phoneUrl}><b>{phoneUrl}</b></a></div>
                <PhonePush privateNetwork={!hosted} />
              </> : <p className="muted">{t("手机访问未开启。")}</p>}
            </section>
            {hosted && <DeviceCard siteUrl={process.env.CROSSLINE_WEB_BASE_URL?.trim() || null} />}
            {/* The installed copy's way to the link page (owner, 2026-11-29: 「在本地版里找不到地方输入设备令牌」): inside the app, no address to type. */}
            {isLocalInstall() && <section className="st-card" aria-label={t("这台电脑")} id="device">
              <header><h3>{t("这台电脑")}</h3><MachineTag /><small>{devicePrimaryUrl()
                ? t("已连接网页版 {{site}}：这里显示和网页版同一本账，改动直接写到网页版", { site: devicePrimaryUrl()!.replace(/^https?:\/\//, "") })
                : t("把这台电脑连上网页版账号：两边用同一本账，这台电脑另外负责读屏幕活动、文件夹、录音和本机浏览器")}</small></header>
              <div className="st-row"><span className="st-row-label">{t("连接、令牌与本机开关")}<small>{t("设备令牌在网页版「设置 → 通用 → 这台电脑」生成")}</small></span>
                <a className="primary-button" href="/device">{devicePrimaryUrl() ? t("打开设备页") : t("连接网页版")}</a></div>
            </section>}
            {autostart !== undefined && <AutostartCard on={autostart} />}
            {accountEmail && <ResetAccountCard email={accountEmail} />}
            {deletable && <DeleteAccountCard email={deletable} />}
          </div>
        </section>

        <section id="calendar" className="st-section" aria-labelledby="st-calendar"><h2 id="st-calendar" className="ds-serif">{t("日历与连接")}</h2>
          <ModuleSteps steps={stepsIn("calendar")} />
          <CalendarModule ctx={ctx} />
          <div className="st-modules"><div id="mail"><MailAccounts accountEmail={sessionEmail} /></div><div id="import"><ImportCard /></div><McpCard /></div>
          <ConnectionsSection />
          <div className="st-modules"><div id="model-choice"><ModelChoiceCard locale={locale} /></div></div>
        </section>

        <section id="notify" className="st-section" aria-labelledby="st-notify"><h2 id="st-notify" className="ds-serif">{t("时间与提醒")}</h2>
          <div className="st-modules">
            <section className="st-card" aria-label={t("通知")}>
              <header><h3>{t("通知")}</h3><small>{store.getSetting(ctx.workspaceId, "calendar.write.account")
                ? t("工作块开始前 10 分钟、等待项到期日和截止前 2 天的提醒写在 Crossline 日历上")
                : t("工作块开始、等待项到期和临近截止时提醒到桌面与手机")}</small></header>
              <NotifyLevel level={setting("notify.level") ?? "normal"} />
              <NotifyTimes quiet={setting(QUIET_HOURS_SETTING) ?? `${DEFAULT_QUIET.from}-${DEFAULT_QUIET.to}`} brief={setting(BRIEF_TIME_SETTING) ?? ""} />
              <div className="st-row"><span className="st-row-label">{t("可用时段、排程参数与重要性")}<small>{t("在「计划」页设置，修改前预览影响")}</small></span>
                <a className="secondary-button" href="/plan#why">{t("打开计划")}</a></div>
              {/* The weekly grid is the plan page's; here only the consents that feed the energy reading (2026-10-28, scenarios.md §3-7). */}
              <div className="st-row"><span className="st-row-label">{t("精力信号的同意")}<small>{t("摄像头、键鼠节律、作息记录与手机健康数据，各自单独开关")}</small></span>
                <a className="secondary-button" href="#energy">{t("精力与手机健康")}</a></div>
            </section>
            <TravelCard initial={travelStateOf(ctx).settings} />
            <DeviceLocationCard initial={deviceLocationState(ctx)} />
            <BirthDateCard initial={setting(BIRTH_DATE_SETTING) || null} legacyYear={setting(BIRTH_YEAR_SETTING) || null} />
          </div>
        </section>

        <section id="automation" className="st-section" aria-labelledby="st-automation"><h2 id="st-automation" className="ds-serif">{t("自动化与助手")}</h2>
          {/* The shell assistant runs as this machine's user (decided 2026-10-10); every other account's works through Crossline's functions. */}
          {shellNode && <p className="muted">{t("助手在本账号的节点电脑「{{host}}」上执行命令：每条命令先经过同一套检查，发送、报名和付款的最后一步留给本人。", { host: shellNode })}</p>}
          {!machine && !shellNode && <p className="muted">{hosted
            ? t("网页版的助手通过 Crossline 自己的功能工作：读写和整理文件、查网页、读已接入的邮箱、把待办放进收件箱、按时或按条件跑自动化；不在电脑上执行命令。")
            : t("这个账号的助手通过 Crossline 自己的功能工作（读写整理文件、查网页、读邮箱、跑自动化）；能在电脑上执行命令的助手只为电脑主人工作。")}</p>}
          <div className="st-modules"><section className="st-card" aria-label={t("自动化")}><header><h3>{t("自动化")}</h3>
            <small>{t("工作流、主线 skill、机会代理和助手能做的事都在「自动化」页")}</small></header>
            <p><a className="secondary-button" href="/automation">{t("打开自动化")}</a></p></section>
            <div id="outputs"><OutputsMoved /></div></div>
        </section>

        <section id="background" className="st-section" aria-labelledby="st-background"><h2 id="st-background" className="ds-serif">{t("后台任务")}</h2>
          <BackgroundModule overview={backgroundOverview(ctx)} />
        </section>

        {apply && <section id="apply" className="st-section" aria-labelledby="st-apply"><h2 id="st-apply" className="ds-serif">{t("报名资料卡")}</h2>
          <div className="st-modules"><ApplyCard items={apply.items} runs={apply.runs} screen={apply.screen} kit={apply.kit} logins={apply.logins} /></div>
        </section>}

        <section id="personal" className="st-section" aria-labelledby="st-personal"><h2 id="st-personal" className="ds-serif">{t("个性化")}</h2>
          <PersonalizationModule {...loadPreferences(ctx)} />
        </section>

        <section id="design" className="st-section" aria-labelledby="st-design"><h2 id="st-design" className="ds-serif">{t("规则与指令")}</h2>
          <InstructionsCard view={instructionsView(ctx)} />
          <GateGoalCard initial={gateGoal(ctx)} />
          <DesignCard {...designView(ctx)} />
        </section>

        <section id="privacy" className="st-section" aria-labelledby="st-privacy"><h2 id="st-privacy" className="ds-serif">{t("隐私与屏幕活动")}</h2>
          {!machine && <p className="muted">{hosted
            ? deviceLinked
              ? t("屏幕活动、作息记录、键鼠节律、Codex 使用记录和录音自动转写由「这台电脑」读取，开关在那台电脑的设备页；读到的结果在这里使用。")
              : t("屏幕活动、作息记录、键鼠节律、Codex 使用记录和录音自动转写要读本人电脑，网页版不提供；在「通用 → 这台电脑」连接本人电脑后可用。精力按本人自评和手机记录推算。")
            : t("屏幕活动、作息记录、键鼠节律、Codex 使用记录和录音自动转写读的是运行 Crossline 的那台电脑，只对它的主人开放。")}</p>}
          {machine && <LocalActivityToggle consent={consent} detail={detail} pausedUntil={setting(ACTIVITY_PAUSED_UNTIL) || null} blacklist={blacklist}
            hours={hours} categories={[...byCategory].sort((a, b) => b[1] - a[1])
              .map(([category, minutes]) => ({ label: activityCategoryLabel(category, locale), minutes }))} />}
          {machine && <AgentHistoryCard on={setting(AGENT_HISTORY_CONSENT) === "on"} summary={(() => { try { return JSON.parse(setting(AGENT_HISTORY_SUMMARY) ?? "null") as AgentHistorySummary | null; } catch { return null; } })()} />}
          {(machine || deviceLinked) && usualDay && <section className="st-card" aria-label={t("电脑前的一天")}>
            <header><h3>{t("电脑前的一天")}</h3><small>{t("近 {{days}} 天按小时的平均活跃分钟；只记分钟，供访谈与画像了解作息，不用于排程", { days: usualDay.days })}</small></header>
            <div className="st-hours" role="img" aria-label={t("每小时平均活跃分钟")}>{usualDay.active.map((minutes, hour) =>
              <span key={hour} title={t("{{from}}:00–{{to}}:00 · 平均 {{minutes}} 分钟，{{pct}}% 的日子在电脑前", { from: hour, to: hour + 1, minutes, pct: Math.round(usualDay.present[hour]! * 100) })}><i style={{ height: `${(minutes / 60) * 100}%` }} /></span>)}</div>
            <div className="st-hours-axis" aria-hidden="true"><span>0</span><span>6</span><span>12</span><span>18</span><span>24</span></div>
          </section>}
          {isLocalInstall() && <TelemetryCard on={setting(TELEMETRY_ENABLED_SETTING) !== "0"} />}
        </section>

        <section id="energy" className="st-section" aria-labelledby="st-energy"><h2 id="st-energy" className="ds-serif">{t("精力与手机健康")}</h2>
          <ModuleSteps steps={stepsIn("energy")} />
          <EnergyCard status={energyStatus} phoneUrl={phoneUrl ?? null} hostSignals={machine} privateNetwork={!hosted} />
        </section>

        {(machine || recordings.server) && <section id="recordings" className="st-section" aria-labelledby="st-recordings"><h2 id="st-recordings" className="ds-serif">{t("录音转写")}</h2>
          <div className="st-section-cards">
            {machine && <RecordingCard overview={recordings} />}
            {recordings.server && <ServerRecordingCard server={recordings.server} done={recordings.done} />}
          </div>
        </section>}

        <section id="usage" className="st-section" aria-labelledby="st-usage"><h2 id="st-usage" className="ds-serif">{t("用量与体检")}</h2>
          <div className="st-modules">
            <section className="st-card" aria-label={t("系统体检")}><header><h3>{t("系统体检")}</h3><small>{t("每日从账本计算")}</small></header>
              <EffectivenessCard locale={locale} data={await timed("settings.effectiveness", () => memoForAsync(`effectiveness:${ctx.workspaceId}`, 5 * 60_000, () => loadEffectiveness(ctx)))} labels={lineLabels(ctx)} />
              <SelfCheckCard record={readSelfCheck(store.getSetting(ctx.workspaceId, SELF_CHECK_SETTING))} />
            </section>
            <section className="st-card" aria-label={t("模型额度")}><header><h3>{t("模型额度")}</h3><small>{t("账号的剩余额度与重置时间")}</small></header>
              <QuotaCard locale={locale} signal={quota} now={new Date()} timeZone={zone} />
            </section>
            <section className="st-card" aria-label={t("模型用量")}><header><h3>{t("模型用量")}</h3><small>{t("近 {{days}} 天，悬停查看次数与耗时", { days: USAGE_DAYS })}</small></header>
              <UsageCard locale={locale} summary={store.summarizeModelUsage(ctx.workspaceId, since)} daily={store.dailyModelUsage(ctx.workspaceId, since)} days={USAGE_DAYS} />
            </section>
          </div>
        </section>
    </SettingsBrowser>
  </div></AppShell>;
}
