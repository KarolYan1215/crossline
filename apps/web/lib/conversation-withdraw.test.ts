import { afterEach, expect, test, vi } from "vitest";
import { CrosslineStore, NOTES_SESSION, recordPersonNote } from "@crossline/db";
vi.mock("server-only", () => ({}));
vi.mock("./codex-runtime", () => ({ requestCodexSupervisor: vi.fn(async () => ({ told: true })), CodexSupervisorRequestError: class extends Error {} }));
import { archiveWorkOrder } from "./crossline";
import { requestCodexSupervisor } from "./codex-runtime";
import type { Card } from "./conversation";
import { withdrawLine } from "./conversation-withdraw";
import { TEST_CTX } from "./test-support";
import { withUndo } from "./undo";

afterEach(() => { globalThis.crosslineStore?.close(); globalThis.crosslineStore = undefined; vi.mocked(requestCodexSupervisor).mockClear(); });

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

test("撤回 of a line in the middle undoes what its reply did, takes the two out, keeps the lines after it and tells the same thread", async () => {
  const { store, conversation, say } = setup();
  say("m0", "person", "早上好");
  say("m0r", "assistant", "早");
  const done = await withUndo(TEST_CTX, "归档：整理实验数据", () => archiveWorkOrder(TEST_CTX, "w1", ""));
  say("m1", "person", "把整理实验数据归档");
  say("m1r", "assistant", "已归档。", cardOf([{ state: "done", opId: done.op!.id }, { state: "pending" }]));
  recordPersonNote(store, ws, TEST_CTX.principalId, { text: "整理实验数据这件事其实已经交给师兄做了，不用再管", about: "在输入框里说的", source: { kind: "conversation", id: "m1" } });
  say("m2", "person", "明天几点开会？");
  say("m2r", "assistant", "十点。");
  expect(store.listWorkOrders(ws)[0]?.state).toBe("archived");

  expect(await withdrawLine(TEST_CTX, "m1")).toEqual({ ok: true, text: "把整理实验数据归档", undone: ["归档：整理实验数据"] });
  expect(store.listWorkOrders(ws)[0]?.state).toBe("ready_for_human");
  // The exchange is gone, its pending item with its card; the lines before and after it stay.
  expect(store.listConversationMessages(ws, conversation.id).map((message) => message.id)).toEqual(["m0", "m0r", "m2", "m2r"]);
  // The thread is kept and told natively, by the worker, what was withdrawn.
  expect(store.getConversation(ws, conversation.id)?.codexThreadId).toBe("thread-1");
  expect(vi.mocked(requestCodexSupervisor)).toHaveBeenCalledWith(TEST_CTX, "/v1/conversation/withdrawn", expect.objectContaining({ method: "POST" }));
  const sent = JSON.parse(String(vi.mocked(requestCodexSupervisor).mock.calls[0]![2]!.body));
  expect(sent).toEqual({ conversationId: conversation.id, said: "把整理实验数据归档", replied: "已归档。" });
  // The line kept for the extraction is taken back from it too.
  expect(store.listOnboardingMessages(ws, NOTES_SESSION)).toEqual([]);
});

test("when the thread cannot be told, the next turn starts a new one from what the conversation still holds", async () => {
  const { store, conversation, say } = setup();
  say("m1", "person", "第一句");
  say("m1r", "assistant", "好。");
  vi.mocked(requestCodexSupervisor).mockResolvedValueOnce({ told: false });
  expect(await withdrawLine(TEST_CTX, "m1")).toMatchObject({ ok: true });
  expect(store.getConversation(ws, conversation.id)?.codexThreadId).toBeUndefined();
});

test("a reply that did something that cannot be undone is refused whole, with the list, and nothing changes", async () => {
  const { store, conversation, say } = setup();
  const done = await withUndo(TEST_CTX, "归档：整理实验数据", () => archiveWorkOrder(TEST_CTX, "w1", ""));
  say("m1", "person", "归档并发邮件");
  say("m1r", "assistant", "好。", cardOf([{ state: "done", opId: done.op!.id }, { state: "done" }]));
  say("m2", "person", "下一句");
  say("m2r", "assistant", "嗯。");
  const outcome = await withdrawLine(TEST_CTX, "m1");
  expect(outcome).toMatchObject({ ok: false, code: "WITHDRAW_NOT_UNDOABLE", blocking: [expect.stringContaining("归档：整理实验数据")] });
  expect(store.listWorkOrders(ws)[0]?.state).toBe("archived");
  expect(store.listConversationMessages(ws, conversation.id)).toHaveLength(4);
  expect(store.getConversation(ws, conversation.id)?.codexThreadId).toBe("thread-1");
  expect(vi.mocked(requestCodexSupervisor)).not.toHaveBeenCalled();
});

test("any line, but never while its own reply is written or looked at again", async () => {
  const { say } = setup();
  say("m1", "person", "第一句");
  say("m1r", "assistant", "", cardOf([], { reviewing: true }));
  say("m2", "person", "第二句");
  const reply = say("m2r", "assistant", "好。");
  expect(await withdrawLine(TEST_CTX, "m1")).toEqual({ ok: false, code: "WITHDRAW_RUNNING" });
  expect(await withdrawLine(TEST_CTX, reply.id)).toEqual({ ok: false, code: "LINE_NOT_FOUND" });
  expect(await withdrawLine(TEST_CTX, "m2")).toMatchObject({ ok: true, text: "第二句" });
});
