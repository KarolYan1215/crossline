"use client";

import { useState, type ReactNode } from "react";
import { DOMAIN_PACKS, LINE_DOMAINS, lineNounFor, type LineDomain } from "@crossline/identity-packs";
import { tFor, type Locale } from "../../lib/i18n";
import { useLocale } from "../locale-context";
import { withLink } from "./rich-text";
import { VoiceField } from "../ui/voice/voice-input";
import { MATERIALS_FIRST_REPLY, NO_MATERIALS_REPLY } from "./onboarding-types";
import { CalendarSetupStep } from "../connectors/calendar-setup-step";

/**
 * The preparation page before the interview (2026-11-22, the owner): first the main lines, then the material (the résumé first), then the
 * calendar, which can be skipped. Before that it was the interview's first message (docs/onboarding-v3.md, decided 2026-10-14): the premise
 * in plain words, then one card of fact questions answered together — the lines, the one that cannot move, and the ones with a fixed
 * schedule. It replaces
 * the old line-setup screen and the six-level lecture; the structure is shown at the end, drawn from what was said. Its answers are written
 * in code (lines) and sent as the first reply, so the interview quotes them like anything else said. The tone and the tier are no longer
 * asked (2026-11-12, decisions 10–11): the interview speaks plainly and has no tiers.
 *
 * The lite edition (decided 2026-10-19, docs/domain-lines.md) is asked first: 健康 and 财富 as domain lines plus, when there is one, the one
 * thing with a fixed schedule. It is not a mode: the answer only pre-fills the lines, and more can be added on the 主线 page at any time.
 */
const COMMON_LINES = ["研究者", "工程师", "创业者", "创作者", "投资者", "设计师", "教师", "职员", "自由职业者"];
const DOMAIN_NOUNS = LINE_DOMAINS.map((domain) => DOMAIN_PACKS[domain].noun);
const ALL_EQUAL = "几条并重";
const NO_FIXED = "都没有";
/** The lite edition's usual fixed-schedule things, as people say them; the line itself is named for a person (`lineNounFor`). */
const FIXED_ACTIVITIES = ["上班", "自由职业"];

export type Edition = "lite" | "full";
export type OpeningAnswer = { edition: Edition; lines: string[]; domains: Record<string, LineDomain>; base: string; fixed: string[];
  /** The lite edition: what the person typed for the fixed-schedule line, by the line it named (上班 for 职场人), so the interview can quote it. */
  said?: Record<string, string> };

const EDITION_LABEL: Record<Edition, { label: string; detail: string }> = {
  lite: { label: "极简", detail: "健康、财富，加一件有固定日程的事" },
  full: { label: "完整", detail: "自己选几条正在投入的身份" }
};

/** The domain a label on the card stands for: the domain lines' own nouns (健康管理者, 理财者), or their words on an English screen. */
const domainOf = (label: string, locale?: Locale): LineDomain | undefined =>
  LINE_DOMAINS.find((domain) => DOMAIN_PACKS[domain].noun === label || tFor(locale)(DOMAIN_PACKS[domain].noun) === label);
const domainsOf = (labels: string[], locale?: Locale) =>
  Object.fromEntries(labels.flatMap((label) => { const domain = domainOf(label, locale); return domain ? [[label, domain]] : []; }));
const shown = (label: string, locale?: Locale) => {
  const domain = domainOf(label, locale);
  return domain ? tFor(locale)("{{label}}（{{domain}}领域）", { label, domain: tFor(locale)(DOMAIN_PACKS[domain].label) }) : label;
};

/**
 * The first reply as the person "says" it, in the screen's own words, so every answer is a verbatim span to quote — in the language the
 * screen was in (the lines chosen on an English screen are already English words).
 */
export function openingReply(answer: OpeningAnswer, withMaterials: boolean, locale?: Locale): string {
  const t = tFor(locale);
  const list = (items: string[]) => items.join(locale === "en" ? ", " : "、");
  return [t("【版本】{{edition}}", { edition: t(EDITION_LABEL[answer.edition].label) }),
    t("【我的主线】{{lines}}", { lines: list(answer.lines.map((label) => shown(label, locale))) }),
    t("【未来 12–24 个月的底座】{{base}}", { base: answer.base || t(ALL_EQUAL) }),
    t("【有固定日程的主线】{{fixed}}", { fixed: answer.fixed.length ? list(answer.fixed) : t(NO_FIXED) }),
    ...Object.entries(answer.said ?? {}).filter(([label, said]) => said && said !== label).map(([label, said]) => t("【有固定日程的事】{{said}}（主线：{{line}}）", { said, line: label })),
    t(withMaterials ? MATERIALS_FIRST_REPLY : NO_MATERIALS_REPLY)].join("\n");
}

export function OpeningCard({ linesKnown, knownLines, busy, hasMaterials, needsConnection = false, onStart, onAddFiles, calendarSlot, calendarGuide }: {
  /** The lines are already set (an account from before this card): nothing is asked, the card only starts the interview. */
  linesKnown: boolean; knownLines: string[]; busy: boolean; hasMaterials: boolean;
  /** No model connection yet: the card can be filled in, but the first round cannot run until the step above it is done. */
  needsConnection?: boolean;
  onStart: (answer: OpeningAnswer) => void;
  /** Files picked in the material step, handed to the page's own upload. */
  onAddFiles?: (files: FileList) => void;
  /** The calendar step's own component (connecting a calendar, skippable); until there is one, the step only says it can wait. */
  calendarSlot?: ReactNode;
  /** The subscription guide to open first, guessed from the sign-in address (`guessSubscriptionGuide`). */
  calendarGuide?: string | undefined;
}) {
  const locale = useLocale();
  const t = tFor(locale);
  // On an English screen the common lines are offered, and saved, as English words: the person chose them in that language.
  const common = COMMON_LINES.map((label) => t(label));
  const allEqual = t(ALL_EQUAL), noFixed = t(NO_FIXED);
  const domainNouns = DOMAIN_NOUNS.map((label) => t(label));
  const activities = FIXED_ACTIVITIES.map((label) => t(label));
  const [edition, setEdition] = useState<Edition>("full");
  const [lines, setLines] = useState<string[]>(linesKnown ? knownLines : []);
  const [liteDomains, setLiteDomains] = useState<string[]>(() => DOMAIN_NOUNS.map((label) => tFor(locale)(label)));
  const [hardName, setHardName] = useState("");
  // The line's name, once the person changed it; until then it follows what they typed (上班 → 职场人).
  const [lineName, setLineName] = useState<string | undefined>(undefined);
  const [custom, setCustom] = useState("");
  const [base, setBase] = useState("");
  const [fixed, setFixed] = useState<string[]>([]);
  const toggle = (label: string) => setLines((list) => list.includes(label) ? list.filter((item) => item !== label) : list.length >= 5 ? list : [...list, label]);
  const addCustom = () => {
    const label = custom.trim().slice(0, 20);
    if (label && !lines.includes(label) && lines.length < 5) setLines((list) => [...list, label]);
    setCustom("");
  };
  // Lite: the named fixed-schedule line first (it is the hard constraint), then the domain lines kept ticked. It is named for a person
  // (职场人, not 上班), since its goal is composed as 「成为 A 的<line>」 (the owner's decision of 2026-10-20).
  const said = hardName.trim().slice(0, 20);
  // A chip picked on an English screen is the English word for one of the usual activities: its person noun is the translated one.
  const activity = FIXED_ACTIVITIES.find((label) => t(label) === said);
  const derived = activity ? { noun: t(lineNounFor(activity).noun), certain: true } : lineNounFor(said);
  const hard = said ? (lineName ?? derived.noun).trim().slice(0, 20) : "";
  const pickActivity = (text: string) => { setHardName(text); setLineName(undefined); };
  const chosen = linesKnown || edition === "full" ? lines : [...(hard && !domainNouns.includes(hard) ? [hard] : []), ...liteDomains];
  const chosenBase = chosen.includes(base) ? base : edition === "lite" && hard && chosen.includes(hard) ? hard : "";
  const chosenFixed = edition === "lite" ? (hard && chosen.includes(hard) ? [hard] : []) : fixed.filter((label) => chosen.includes(label));
  const offered = [...common, ...domainNouns, ...lines.filter((label) => !common.includes(label) && !domainNouns.includes(label))];

  return <section className="ob-opening ob-voice" aria-label={t("开始访谈")}>
    <div className="ob-opening-intro">
      {/* The owner's own note, word for word (2026-10-16); the only signed text in the app. Folded since 2026-10-28: unfolded it pushed the
          questions below the first screen; the plan and the time it takes stay in view. */}
      <details className="ob-opening-note" aria-label={t("开发者的话")}>
        <summary><b>{t("开发者的话")}</b><small>{t("为什么做 Crossline，约 1 分钟读完")}</small></summary>
        <p>{t("AI把一个人能做的事放大了好几倍。查资料、写代码、做内容、跑分析，都不再需要一整个团队。在这个时代，一个人同时做研究、创业、写东西、投资，第一次变得现实。")}</p>
        <p>{t("但精力没有随着能力放大。一天里真正清醒的时间还是有限的，想做的许多事南辕北辙，哪怕交给AI也只是完成任务，却无法替你成长：读懂一篇论文、想清楚一个产品、练成一门手艺，都需要人类活动的参与。")}</p>
        <p>{t("现在的personal agent专注于解放劳动力，告诉你哪些事Agent可以代劳，解构后却没有建构，不告诉你什么时候做什么比较好，怎么做才能提升自我，怎样让不同成果相辅相成。")}{t("界面也不是照着人的注意力设计的。")}{t("Crossline 则更关注人类该关注什么：基于你的精力节律和每条主线真实进度，再决定哪些交给 AI、哪些留给你，并把留给你的事放进你状态最好的时段。")}</p>
        <p>{t("同时推进几条线的人，缺的往往不是计划，而是一张能同时看见所有主线和自己精力的图：哪条线在消耗你，哪条线的产出能喂给另一条，一天里哪几个小时适合深度工作。")}{t("这次访谈就是来画这张图的。")}{t("画好之后，AI 按它把各条线实时排进同一张日历。")}</p>
        <p>{t("做完之后，开始任务之前，你会得到一份独属于你的报告，欢迎诸君，在AI时代夺回属于人类的部分。")}</p>
        <p className="ob-opening-sign">——Y.K.</p>
      </details>
      {/* The preparation, in the order the owner set: the calendar first (2026-11-28: what it holds is no longer asked about), then the
          lines and the material (2026-11-22). */}
      <ol className="ob-opening-plan">
        <li><b>{t("连接日历")}</b><span>{t("课表和固定安排从日历里读，访谈少问几轮。可以跳过，之后在设置里连接。")}</span></li>
        <li><b>{t("列出主线")}</b><span>{t("你正在投入的几条主线。访谈中随时可以改。")}</span></li>
        <li><b>{t("放入材料")}</b><span>{t("先放简历，再放计划、作品、日程这类文件。访谈先读材料，只问材料里没有的。")}</span></li>
      </ol>
      <p className="ob-opening-time">{t("访谈从你的材料和回答出发：经历和处境、在意什么、精力怎么起落，再到每条主线五年后的样子、里程碑和第一批任务。不限时长，最多 1000 轮；开始使用所需的几项问清之后，随时可以按「结束并出报告」。")}</p>
    </div>

    <fieldset className="ob-question">
      <legend>{t("日历")}<small>{t("可跳过")}</small></legend>
      {calendarSlot ?? <CalendarSetupStep suggested={calendarGuide} />}
    </fieldset>

    {!linesKnown && <>
      <fieldset className="ob-question">
        <legend>{t("从哪一版开始？")}<small>{t("之后随时可以在主线页加主线")}</small></legend>
        <div className="ob-chips" role="radiogroup">
          {(["lite", "full"] as const).map((id) => <button key={id} type="button" role="radio" aria-checked={edition === id} data-picked={edition === id}
            onClick={() => setEdition(id)}>{t(EDITION_LABEL[id].label)}<small>{t(EDITION_LABEL[id].detail)}</small></button>)}
        </div>
      </fieldset>
      {edition === "lite" ? <>
        <fieldset className="ob-question">
          <legend>{t("要规划的方面")}<small>{t("至少留一个")}</small></legend>
          <div className="ob-chips" role="group">
            {domainNouns.map((label) => <button key={label} type="button" role="checkbox" aria-checked={liteDomains.includes(label)} data-picked={liteDomains.includes(label)}
              onClick={() => setLiteDomains((list) => list.includes(label) ? (list.length > 1 ? list.filter((item) => item !== label) : list) : [...list, label])}>{shown(label, locale)}</button>)}
          </div>
        </fieldset>
        <fieldset className="ob-question">
          <legend>{t("有没有固定日程、不能挪的事？")}<small>{t("选一个或自己写；没有就不选")}</small></legend>
          <div className="ob-chips" role="radiogroup">
            {activities.map((label) => <button key={label} type="button" role="radio" aria-checked={said === label} data-picked={said === label}
              onClick={() => pickActivity(said === label ? "" : label)}>{label}</button>)}
          </div>
          <div className="ob-add">
            <VoiceField kind="form"><input value={hardName} maxLength={20} onChange={(event) => pickActivity(event.target.value)} placeholder={t("其他，例如：带娃、轮班")} aria-label={t("有固定日程的事")} /></VoiceField>
          </div>
          {said && <div className="ob-add ob-line-name">
            <label>{t("这条线叫")}
              <input value={hard} maxLength={20} onChange={(event) => setLineName(event.target.value)} aria-label={t("这条线的名称")} />
            </label>
            <small className="ob-muted">{lineName === undefined && !derived.certain
              ? t("请改成指人的称呼，例如职场人、自由职业者")
              : t("长期目标会写成「成为……的{{line}}」，可以改", { line: hard || "……" })}</small>
          </div>}
        </fieldset>
      </> : <fieldset className="ob-question">
        <legend>{t("你正在投入的身份有哪些？")}<small>{t("写成身份名词，2–5 个")}</small></legend>
        <div className="ob-chips" role="group">
          {offered.map((label) => <button key={label} type="button" role="checkbox" aria-checked={lines.includes(label)} data-picked={lines.includes(label)}
            onClick={() => toggle(label)}>{shown(label, locale)}</button>)}
        </div>
        <form className="ob-add" onSubmit={(event) => { event.preventDefault(); addCustom(); }}>
          <VoiceField kind="form"><input value={custom} maxLength={20} onChange={(event) => setCustom(event.target.value)} placeholder={t("其他身份，例如：播客主")} aria-label={t("其他身份")} /></VoiceField>
          <button type="submit" className="ob-btn ob-quiet" disabled={!custom.trim()}>{t("添加")}</button>
        </form>
      </fieldset>}
      {chosen.length > 1 && <fieldset className="ob-question">
        <legend>{t("未来 12–24 个月，哪一条是不能动摇的底座？")}</legend>
        <div className="ob-chips" role="radiogroup">
          {[...chosen, allEqual].map((label) => <button key={label} type="button" role="radio" aria-checked={(chosenBase || allEqual) === label}
            data-picked={(chosenBase || allEqual) === label} onClick={() => setBase(label === allEqual ? "" : label)}>{label}</button>)}
        </div>
      </fieldset>}
      {edition === "full" && lines.length > 0 && <fieldset className="ob-question">
        <legend>{t("哪些有固定日程、不能挪？")}<small>{t("最多两条；固定日程是一周的骨架，其余时间围绕它安排")}</small></legend>
        <div className="ob-chips" role="group">
          {lines.map((label) => <button key={label} type="button" role="checkbox" aria-checked={chosenFixed.includes(label)} data-picked={chosenFixed.includes(label)}
            onClick={() => setFixed((list) => list.includes(label) ? list.filter((item) => item !== label) : list.length >= 2 ? list : [...list, label])}>{label}</button>)}
          <button type="button" role="checkbox" aria-checked={chosenFixed.length === 0} data-picked={chosenFixed.length === 0} onClick={() => setFixed([])}>{noFixed}</button>
        </div>
      </fieldset>}
    </>}

    <fieldset className="ob-question">
      <legend>{t("材料")}<small>{t("简历放第一份")}</small></legend>
      {hasMaterials && <p className="ob-muted">{t("已经放入的材料在左侧，访谈会先读。")}</p>}
      {onAddFiles && <label className="ob-file-button">
        <input type="file" multiple hidden onChange={(event) => { if (event.target.files?.length) onAddFiles(event.target.files); event.target.value = ""; }} />
        {t("添加文件")}
      </label>}
    </fieldset>

    <div className="ob-opening-go">
      <button type="button" className="ob-btn ob-primary" disabled={busy || !chosen.length || needsConnection}
        onClick={() => onStart({ edition: linesKnown ? "full" : edition, lines: chosen, domains: domainsOf(chosen, locale), base: chosenBase, fixed: chosenFixed,
          ...(edition === "lite" && hard && said ? { said: { [hard]: said } } : {}) })}>
        {hasMaterials ? t("读完材料，开始访谈") : t("开始访谈")}</button>
      {!chosen.length ? <small className="ob-muted">{t("先选至少一个身份")}</small>
        : needsConnection && <small className="ob-muted">{withLink(t("先<a>连接模型（ChatGPT 或 API）</a>"), (inner) => <a href="/connect?next=/onboarding">{inner}</a>)}</small>}
    </div>
  </section>;
}
