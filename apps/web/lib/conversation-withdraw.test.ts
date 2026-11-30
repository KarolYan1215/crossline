import { afterEach, expect, test, vi } from "vitest";
import { CrosslineStore, NOTES_SESSION, recordPersonNote } from "@crossline/db";
vi.mock("server-only", () => ({}));
vi.mock("./codex-runtime", () => ({ requestCodexSupervisor: vi.fn(async () => ({})), CodexSupervisorRequestError: class extends Error {} }));
import { archiveWorkOrder } from "./crossline";
import type { Card } from "./conversation";
import { withdrawLine } from "./conversation-withdraw";
import { TEST_CTX } from "./test-support";
import { withUndo } from "./undo";

afterEach(() => { globalThis.crosslineStore?.close(); globalThis.crosslineStore = undefined; });

const ws = TEST_CTX.workspaceId;
const estimate = { p25Minutes: 30, p50Minutes: 60, p85Minutes: 120, source: "llm_prior" as const, observationCount: 0, confidence: "low" as const };
const archive = { action: "task.op" as const, summary: "归档：整理实验数据", args: { workOrderId: "w1", type: "archive" } } as unknown as Card["actions"][number];
const cardOf = (items: Card["items"], over: Partial<Card> = {}): Card => ({ actions: items.map(() => archive), items, clarify: { question: "", options: [] }, confidence: "high", ...over });

function setup() {
  const store = globalThis.crosslineStore = new CrosslineStore(":memory:");
  store.saveWorkOrder({ id: "w1", ownerId: TEST_CTX.principalId, workspaceId: ws, identityId: "research", projectId: "p", milestoneId: "", intent: "整理实验数据",
    state: "ready_for_human", riskTier: "routine", estimate, payload: { materialContract: [], evidenceContract: [], dueDate: "2026-10-20" } });
  const conversation = store.conversationFor(ws, "2026-11-29");
  store.setConversationThread(ws, conversation.id, "thread-1");
  const say = (id: string, role: "person" | "assistant", text: string, card?: Card) =>
    store.appendConversationMessage({ id, workspaceId: ws, conversationId: conversation.id, role, text, payload: card ? { card } : {} });
  return { store, conversation, say };
}

test("撤回 undoes what the reply did, takes the line and its reply out and starts the next turn on a fresh thread", async () => {
  const { store, conversation, say } = setup();
  say("m0", "person", "早上好");
  say("m0r", "assistant", "早");
  const done = await withUndo(TEST_CTX, "归档：整理实验数据", () => archiveWorkOrder(TEST_CTX, "w1", ""));
  say("m1", "person", "把整理实验数据归档");
  say("m1r", "assistant", "已归档。", cardOf([{ state: "done", opId: done.op!.id }]));
  recordPersonNote(store, ws, TEST_CTX.principalId, { text: "整理实验数据这件事其实已经交给师兄做了，不用再管", about: "在输入框里说的", source: { kind: "conversation", id: "m1" } });
  expect(store.listWorkOrders(ws)[0]?.state).toBe("archived");

  expect(withdrawLine(TEST_CTX, "m1")).toEqual({ ok: true, text: "把整理实验数据归档", undone: ["归档：整理实验数据"] });
  expect(store.listWorkOrders(ws)[0]?.state).toBe("ready_for_human");
  expect(store.listConversationMessages(ws, conversation.id).map((message) => message.id)).toEqual(["m0", "m0r"]);
  expect(store.getConversation(ws, conversation.id)?.codexThreadId).toBeUndefined();
  // The line kept for the extraction is taken back from it too.
  expect(store.listOnboardingMessages(ws, NOTES_SESSION)).toEqual([]);
});

test("a reply that did something that cannot be undone is refused whole, with the list, and nothing changes", async () => {
  const { store, conversation, say } = setup();
  const done = await withUndo(TEST_CTX, "归档：整理实验数据", () => archiveWorkOrder(TEST_CTX, "w1", ""));
  say("m1", "person", "归档并发邮件");
  say("m1r", "assistant", "好。", cardOf([{ state: "done", opId: done.op!.id }, { state: "done" }]));
  const outcome = withdrawLine(TEST_CTX, "m1");
  expect(outcome).toMatchObject({ ok: false, code: "WITHDRAW_NOT_UNDOABLE", blocking: [expect.stringContaining("归档：整理实验数据")] });
  expect(store.listWorkOrders(ws)[0]?.state).toBe("archived");
  expect(store.listConversationMessages(ws, conversation.id)).toHaveLength(2);
  expect(store.getConversation(ws, conversation.id)?.codexThreadId).toBe("thread-1");
});

test("only the last line, and never while its reply is written or looked at again", () => {
  const { say } = setup();
  say("m1", "person", "第一句");
  say("m1r", "assistant", "好。");
  say("m2", "person", "第二句");
  const reply = say("m2r", "assistant", "", cardOf([], { reviewing: true }));
  expect(withdrawLine(TEST_CTX, "m1")).toEqual({ ok: false, code: "WITHDRAW_NOT_LAST" });
  expect(withdrawLine(TEST_CTX, "m2")).toEqual({ ok: false, code: "WITHDRAW_RUNNING" });
  expect(withdrawLine(TEST_CTX, reply.id)).toEqual({ ok: false, code: "LINE_NOT_FOUND" });
});
