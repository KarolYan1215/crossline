import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import type { Ask } from "@crossline/core";
import { AskList } from "./ask-list";
import { deckOrder } from "./asks/ask-drawer";
import { NeedsCard, TODAY_ASKS, needRows, openHref } from "./today/needs-card";

const ask = (id: string, title: string): Ask => ({ id, kind: "backplan_input", entityId: "m", title, why: "自动倒推时发现缺数据。", urgency: "now",
  dueDay: "2026-10-09", raisedAt: "", fingerprint: "f", line: "research", options: [
    { id: "have", label: "我有，现在给你", fields: [{ id: "text", label: "内容或存放位置", kind: "longtext", required: true }] },
    { id: "ask_first", label: "还没要，就按第一步去要", recommended: true },
    { id: "look", label: "去看看", href: "/milestones" }] });

// The week's urgent decisions on Today are the same drawer of cards 待确认 shows (item 7, 2026-12-01).
test("Today's 「需要处理」 is a deck: the top card open, the next as an edge, 「剩 N 张」, 换一张, and reminders as links", () => {
  const html = renderToStaticMarkup(<NeedsCard asks={[ask("a", "第一条"), { ...ask("b", "第二条"), urgency: "soon" }]}
    reminders={[{ id: "r", text: "三条邮件要在银行 App 里核对", href: "/settings#mail", line: "research" }]} labels={{ research: "科研" }} today="2026-10-08" />);
  expect(html).toContain("3 件需要处理");
  expect(html).toContain("剩 2 张");
  // The top card is open and answerable in place; the second is an edge that brings it up.
  expect(html.match(/class="[^"]*ask-card/g)).toHaveLength(1);
  expect(html).toContain("自动倒推时发现缺数据。");
  expect(html).toMatch(/<button type="button" class="ask-peek" data-depth="1"[^>]*>第二条<\/button>/);
  expect(html).toContain("还不确定，换一张");
  expect(html).toContain('href="/approvals?ask=a#asks"');
  // Reminders are rows that link to where they are dealt with.
  expect(html).toContain('href="/settings#mail"');
  expect(html).toContain("科研");
  // The link out names what it opens: all of 待确认, at the foot.
  expect(html).toMatch(/<p class="nd-foot"><a href="\/approvals#asks" class="pending-total-link"[^>]*>全部待确认 →<\/a>/);
  // One card left: nothing to switch to.
  expect(renderToStaticMarkup(<NeedsCard asks={[ask("a", "第一条")]} reminders={[]} labels={{}} today="2026-10-08" />)).not.toContain("换一张");
});

test("「换一张」 moves a card to the back for this visit, keeping the rest in their order", () => {
  const deck = [{ id: "a" }, { id: "b" }, { id: "c" }];
  expect(deckOrder(deck, []).map((card) => card.id)).toEqual(["a", "b", "c"]);
  expect(deckOrder(deck, ["a"]).map((card) => card.id)).toEqual(["b", "c", "a"]);
  expect(deckOrder(deck, ["a", "b"]).map((card) => card.id)).toEqual(["c", "a", "b"]);
  // A passed-over card that was answered meanwhile is simply gone.
  expect(deckOrder(deck.slice(1), ["a", "b"]).map((card) => card.id)).toEqual(["c", "b"]);
});

test("the order: yesterday's blocks as one row, then today's questions, then the week's, at most four, then reminders", () => {
  const missed: Ask = { ...ask("missed:batch:x", "昨天排好的 2 项工作没开始"), kind: "missed_block", entityId: "batch",
    items: [{ id: "w1", title: "甲" }, { id: "w2", title: "乙" }], options: [{ id: "roll", label: "都顺延", recommended: true }, { id: "split", label: "逐个处理" }] };
  const rows = needRows({ asks: [{ ...ask("s", "这周"), urgency: "soon" }, ask("n", "今天"), { ...ask("l", "不急"), urgency: "later" }, missed,
    ...Array.from({ length: 5 }, (_, index) => ask(`x${index}`, "更多"))], reminders: [{ id: "r", text: "提醒", href: "/" }] });
  expect(rows.map((row) => row.key)).toEqual(["missed:missed:batch:x", "ask:n", "ask:x0", "ask:x1", "ask:x2", "reminder:r"]);
  expect(rows.filter((row) => row.kind === "ask")).toHaveLength(TODAY_ASKS);
  const first = rows[0]!;
  expect(first.kind === "missed" && first.count).toBe(2);
  // 「逐个处理」 opens yesterday's wrap-up.
  if (first.kind === "missed") expect(openHref(first, "2026-10-08")).toBe("/wrap?day=2026-10-07");
  // Work due today the calendar cannot hold all of comes before everything (W-293).
  expect(needRows({ asks: [missed, ask("n", "今天")], reminders: [{ id: "r", text: "提醒", href: "/" }, { id: "due", text: "今天截止", href: "/", urgent: true }] })
    .map((row) => row.key)).toEqual(["reminder:due", "missed:missed:batch:x", "ask:n", "reminder:r"]);
});

test("asks whose decision can wait stay out of this week's list and are listed apart with the day they come up", () => {
  const later = { ...ask("z", "下个月的事"), urgency: "later" as const, entersOn: "2026-10-20", importance: 80 };
  expect(renderToStaticMarkup(<NeedsCard asks={[ask("a", "第一条"), later]} reminders={[]} labels={{}} today="2026-10-08" />)).not.toContain("下个月的事");
  expect(renderToStaticMarkup(<AskList initial={[ask("a", "第一条"), later]} />)).not.toContain("下个月的事");
  const apart = renderToStaticMarkup(<AskList scope="later" heading="以后再定" initial={[ask("a", "第一条"), later]} />);
  expect(apart).toContain("以后再定 · 1");
  expect(apart).toContain("10-20 起列入本周");
  expect(apart).toContain("里程碑重要性 80");
  expect(apart).not.toContain("第一条");
});
