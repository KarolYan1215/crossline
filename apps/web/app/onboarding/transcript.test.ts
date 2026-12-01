import { expect, test } from "vitest";
import { answerLine, PROFILE_ITEMS, scaleAnswerLine, type ProfileCard } from "@crossline/core";
import { cardPrefixes, cardsOf, oneLine, openCard, pendingCards, repliesAfter, splitReply, wholeFold } from "./transcript";
import type { Message } from "./onboarding-types";

const user = (seq: number, text: string): Message => ({ seq, role: "user", content: { text }, createdAt: "" });
const turn = (seq: number, reply: string, insight = false): Message => ({ seq, role: "assistant", createdAt: "",
  content: { reply, questions: [], nextAction: "ask", coverage: [], ...(insight ? { insight: { text: "两件事连在一起", refs: [] } } : {}) } });

test("nothing folds while the interview runs; once finished, everything up to the end folds and later additions stay open", () => {
  const messages = [user(1, "开场"), turn(2, "第一轮。"), user(3, "答一"), turn(4, "第二轮。"), user(5, "周三的组会改到周四"), turn(6, "记下了。")];
  expect(wholeFold(messages, false)).toEqual({ folded: [], rest: messages });
  expect(wholeFold(messages, true, 4)).toEqual({ folded: messages.slice(0, 4), rest: messages.slice(4) });
  // An interview ended before the end was kept: the whole of it folds.
  expect(wholeFold(messages, true).folded).toHaveLength(6);
  expect(wholeFold([], true)).toEqual({ folded: [], rest: [] });
});

test("the waiting cards are listed in transcript order, the date batch last", () => {
  const keys = pendingCards({ insights: [{ seq: 4, index: 0, rated: false }, { seq: 2, index: 0, rated: false }, { seq: 2, index: 1, rated: true }],
    questionsSeq: 4, profileSeq: 4, dateBatchId: "b1" });
  expect(keys).toEqual(["insight:2:0", "insight:4:0", "questions:4", "profile:4", "dates:b1"]);
  expect(pendingCards({ insights: [] })).toEqual([]);
});

test("one waiting card is open: the person's choice while it waits, else the round's questions, else the first", () => {
  const keys = ["insight:2:0", "questions:4", "dates:b1"];
  expect(openCard(keys, undefined)).toBe("questions:4");
  expect(openCard(keys, "dates:b1")).toBe("dates:b1");
  // A card that no longer waits (rated, sent) gives way to the default.
  expect(openCard(keys, "insight:9:0")).toBe("questions:4");
  expect(openCard(["profile:4", "insight:2:0"], undefined)).toBe("profile:4");
  expect(openCard(["insight:2:0", "dates:b1"], undefined)).toBe("insight:2:0");
  expect(openCard([], "questions:4")).toBeUndefined();
});

test("a reply keeps what the person typed; the cards' answer lines become one-line records", () => {
  const questions = ["你现在每周能投入多少小时？", "哪几条主线有固定日程？"];
  const text = [answerLine(questions[0]!, ["20 小时左右"], "周末更多"), answerLine(questions[1]!, ["研究者", "学生"], ""), "另外，周四下午的组会改到了周五。"].join("\n");
  const split = splitReply(text, questions);
  expect(split.typed).toBe("另外，周四下午的组会改到了周五。");
  expect(split.answers).toEqual({ [questions[0]!]: "20 小时左右；周末更多", [questions[1]!]: "研究者；学生" });
  const english = splitReply(answerLine("How many hours?", ["About 20"], "", "en"), ["How many hours?"]);
  expect(english).toMatchObject({ typed: "", answers: { "How many hours?": "About 20" } });
  // A line that only looks like a card's is the person's own.
  expect(splitReply("【备注】这是我自己写的", questions).typed).toBe("【备注】这是我自己写的");
});

test("a profile card's taps and box are taken out of the bubble and marked answered", () => {
  const card: ProfileCard = { id: "c1", instrument: "twivi", title: "这个人像不像你", stage: "compass",
    items: PROFILE_ITEMS.filter((item) => item.instrument === "twivi").slice(0, 1) };
  const text = [scaleAnswerLine(card.items[0]!, 5), `${cardPrefixes([card])[1]}看场合`, "其余的下次说"].join("\n");
  expect(splitReply(text, [], cardPrefixes([card]))).toMatchObject({ typed: "其余的下次说", cardAnswered: true });
});

test("the replies to a round are the person's messages up to the next reply", () => {
  const messages = [turn(1, "一"), user(2, "a"), user(3, "b"), turn(4, "二"), user(5, "c")];
  expect(repliesAfter(messages, 1).map((message) => message.seq)).toEqual([2, 3]);
  expect(repliesAfter(messages, 4).map((message) => message.seq)).toEqual([5]);
  expect(repliesAfter(messages, 9)).toEqual([]);
});

test("a round's observation cards, and an observation cut to one line", () => {
  const several: Message = { seq: 1, role: "assistant", createdAt: "", content: { reply: "第一轮。", questions: [], nextAction: "ask", coverage: [],
    insight: { text: "卡一", refs: [] }, moreInsights: [{ text: "卡二", refs: [] }, { text: "", refs: [] }] } };
  expect(cardsOf(several.content as never).map((card) => card.text)).toEqual(["卡一", "卡二"]);
  expect(cardsOf(undefined)).toEqual([]);
  expect(oneLine("  两件事\n连在一起 ")).toBe("两件事 连在一起");
  expect([...oneLine("长".repeat(60))]).toHaveLength(48);
  expect(oneLine("长".repeat(60)).endsWith("…")).toBe(true);
});
