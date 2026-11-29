import { beforeEach, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
const settings = new Map<string, string>();
const orders = [{ id: "w1", intent: "ECE 548 作业 5", state: "archived" }];
vi.mock("./crossline", () => ({
  getStore: () => ({
    getSetting: (_ws: string, key: string) => settings.get(key) ?? null,
    setSetting: (_ws: string, key: string, value: string) => { settings.set(key, value); },
    deleteSetting: (_ws: string, key: string) => { settings.delete(key); },
    listWorkOrders: () => orders
  }),
  effectiveSchedulePreferences: () => ({ preferences: { timeZone: "America/Chicago" } })
}));
const runCommand = vi.fn();
vi.mock("./commands", () => ({ runCommand: (...args: unknown[]) => runCommand(...args) }));

const ctx = { principalId: "o", workspaceId: "ws", role: "owner" as const, identity: { provider: "credential" as const, issuer: "t", subject: "o" },
  authMethod: "replica" as const, requestId: "r" };
const command = { ownerId: "o", workspaceId: "ws", clientCommandId: "cmd-1", clientSequence: 1, type: "work_order.complete",
  payload: { workOrderId: "w1", evidence: [] }, createdAt: "2026-11-28T20:00:00.000Z" };

beforeEach(() => { settings.clear(); runCommand.mockReset(); });

test("a refused offline action is one card on 待确认, saying what was done and what the site holds now", async () => {
  const { recordReplicaConflict, replicaConflictAsks } = await import("./replica-conflicts");
  recordReplicaConflict(ctx, command, "EXECUTION_NOT_ACTIVE");
  recordReplicaConflict(ctx, command, "EXECUTION_NOT_ACTIVE");
  const asks = replicaConflictAsks(ctx);
  expect(asks).toHaveLength(1);
  expect(asks[0]).toMatchObject({ id: "replica:cmd-1", kind: "replica_conflict", entityId: "cmd-1" });
  expect(asks[0]!.title).toContain("ECE 548 作业 5");
  expect(asks[0]!.why).toContain("已被丢弃或归档");
  expect(asks[0]!.options.map((option) => option.id)).toEqual(["retry", "drop"]);
});

test("不要了 drops it without running anything; 再试一次 runs it once and clears it, or keeps it on another 409", async () => {
  const { answerReplicaConflict, recordReplicaConflict, replicaConflictAsks } = await import("./replica-conflicts");
  recordReplicaConflict(ctx, command, "EXECUTION_NOT_ACTIVE");
  const ask = replicaConflictAsks(ctx)[0]!;
  runCommand.mockResolvedValueOnce({ status: 409, body: { code: "WORK_ORDER_ARCHIVED" } });
  expect(await answerReplicaConflict(ctx, ask, "retry")).toEqual({ ok: false, code: "WORK_ORDER_ARCHIVED" });
  expect(replicaConflictAsks(ctx)).toHaveLength(1);
  runCommand.mockResolvedValueOnce({ status: 200, body: { accepted: true } });
  expect(await answerReplicaConflict(ctx, ask, "retry")).toEqual({ ok: true });
  expect(replicaConflictAsks(ctx)).toHaveLength(0);
  expect(runCommand).toHaveBeenCalledTimes(2);

  recordReplicaConflict(ctx, command, "EXECUTION_NOT_ACTIVE");
  expect(await answerReplicaConflict(ctx, replicaConflictAsks(ctx)[0]!, "drop")).toEqual({ ok: true });
  expect(replicaConflictAsks(ctx)).toHaveLength(0);
  expect(runCommand).toHaveBeenCalledTimes(2);
});
