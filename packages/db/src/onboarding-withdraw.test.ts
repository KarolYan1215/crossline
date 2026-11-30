import { afterEach, beforeEach, expect, test } from "vitest";
import { CrosslineStore } from "./index";

let store: CrosslineStore;
let workspaceId: string;
const now = "2026-11-29T12:00:00.000Z";

beforeEach(() => {
  store = new CrosslineStore(":memory:");
  workspaceId = store.createPrincipalWithWorkspace("user-1", "个人 workspace").workspace.id;
});
afterEach(() => store.close());

const say = (role: "user" | "assistant", text: string) => store.appendOnboardingMessage({ sessionId: "s", workspaceId, role, content: role === "user" ? { text } : { reply: text }, createdAt: now });

test("withdrawn messages leave the conversation but keep their numbers spent, so a reply id is never given twice", () => {
  say("user", "第一句。"); say("assistant", "好。"); say("user", "撤回这句。"); say("assistant", "收到。");
  const { messages } = store.withdrawOnboardingMessages(workspaceId, "s", 3, now);
  expect(messages.map((message) => message.seq)).toEqual([3, 4]);
  expect(store.listOnboardingMessages(workspaceId, "s").map((message) => message.seq)).toEqual([1, 2]);
  expect(say("user", "新的一句。")).toBe(5);
  // Nothing of the withdrawn words is kept in the row that holds the number.
  expect(store.listOnboardingMessages(workspaceId, "s").map((message) => (message.content as { text?: string }).text ?? "")).not.toContain("撤回这句。");
});

test("the withdrawn reply's sentences are retired and blanked, and no fact or answer points at them any more", () => {
  say("user", "第一句。");
  say("assistant", "好。");
  say("user", "截止是周五。导师是王老师。");
  const kept = store.ensureEvidence(workspaceId, "reply", "s#1", "第一句。");
  const gone = store.ensureEvidence(workspaceId, "reply", "s#3", "截止是周五。导师是王老师。");
  store.upsertProfileFact({ workspaceId, identityId: "research", projectId: "", slot: "deadline", value: "周五", status: "confirmed", sourceRef: "reply-3",
    sourceQuote: "截止是周五。", sourceSentences: [kept[0]!.id, gone[0]!.id], updatedAt: now });
  const asked = store.recordQuestion(workspaceId, { kind: "interview", key: "iq:s:2:q1", text: "截止是哪天？", status: "open", at: now });
  const gap = store.recordQuestion(workspaceId, { kind: "interview", key: "gap:deadline", text: "截止？", status: "pending", at: now });
  store.answerQuestion(workspaceId, asked, { text: "周五", sentences: [gone[0]!.id], at: now });
  store.answerQuestion(workspaceId, gap, { text: "周五", sentences: [gone[0]!.id], at: now });

  const { sentences } = store.withdrawOnboardingMessages(workspaceId, "s", 3, now);
  expect(sentences.sort()).toEqual(gone.map((sentence) => sentence.id).sort());
  expect(store.sentencesOf(workspaceId, "reply", "s#3")).toEqual([]);
  expect(store.sentencesById(workspaceId, sentences).every((sentence) => sentence.text === "")).toBe(true);
  expect(store.listProfileFacts(workspaceId)[0]!.sourceSentences).toEqual([kept[0]!.id]);

  // Answers are never undone, but for this: a withdrawn reply's answer is taken back and the question waits again.
  store.reopenQuestions(workspaceId, [asked, gap], now);
  expect(store.questionByKey(workspaceId, "iq:s:2:q1")).toMatchObject({ status: "open", answer: "", answerSentences: [] });
  expect(store.questionByKey(workspaceId, "gap:deadline")).toMatchObject({ status: "pending", answer: "" });
});

test("a helper line and its reply are the only conversation messages ever deleted, and only this account's", () => {
  const conversation = store.conversationFor(workspaceId, "2026-11-29");
  const line = store.appendConversationMessage({ id: "m1", workspaceId, conversationId: conversation.id, role: "person", text: "明天下午开会", payload: {} });
  const reply = store.appendConversationMessage({ id: "m2", workspaceId, conversationId: conversation.id, role: "assistant", text: "好", payload: {} });
  expect(store.deleteConversationMessages("other", [line.id])).toBe(0);
  expect(store.deleteConversationMessages(workspaceId, [line.id, reply.id])).toBe(2);
  expect(store.listConversationMessages(workspaceId, conversation.id)).toEqual([]);
});
