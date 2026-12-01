import { afterEach, expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
const settings = new Map<string, string>();
vi.mock("./crossline", () => ({
  getStore: () => ({
    listWorkspaces: () => [{ id: "ws" }, { id: "no-account" }],
    getWorkspaceOwnerId: () => "owner",
    getSetting: (ws: string, key: string) => key === "calendar.write.account" ? (ws === "ws" ? "acct" : undefined) : settings.get(`${ws}:${key}`),
    setSetting: (ws: string, key: string, value: string) => settings.set(`${ws}:${key}`, value)
  })
}));
const BLOCKS = [{ id: "scheduled:a", title: "画图", start: "2099-01-01T09:00:00Z", end: "2099-01-01T10:00:00Z", reminderMinutes: 10 }];
const blocksToPublish = vi.fn(async (..._args: unknown[]): Promise<{ blocks: typeof BLOCKS; pending?: true }> => ({ blocks: BLOCKS }));
vi.mock("./calendar-publish", () => ({ blocksToPublish: (...args: unknown[]) => blocksToPublish(...args) }));
const requestCodexSupervisor = vi.fn(async (..._args: unknown[]) => ({ state: "published" }));
vi.mock("./codex-runtime", () => ({ requestCodexSupervisor: (...args: unknown[]) => (requestCodexSupervisor as (...a: unknown[]) => unknown)(...args) }));
let linked: string | undefined;
vi.mock("./device-mode", () => ({ devicePrimaryUrl: () => linked }));
const optimalListeners = vi.hoisted(() => [] as Array<(workspaceId: string) => void>);
vi.mock("./optimal-schedule", () => ({ onOptimalWritten: (listener: (workspaceId: string) => void) => optimalListeners.push(listener), optimalSettled: () => true }));
import { autoPublishPass, publishNow } from "./auto-publish";

afterEach(() => { settings.clear(); requestCodexSupervisor.mockClear(); blocksToPublish.mockClear(); linked = undefined; });

test("while the optimal plan is being solved nothing is written; once it is, publishNow writes it at once", async () => {
  blocksToPublish.mockResolvedValueOnce({ blocks: [], pending: true });
  expect(await autoPublishPass(new Date("2098-12-31T12:00:00Z"))).toEqual([{ workspaceId: "ws", state: "pending" }]);
  expect(requestCodexSupervisor).not.toHaveBeenCalled();
  expect(blocksToPublish.mock.calls[0]![2]).toEqual({ waitForOptimal: true });
  expect(await publishNow("ws")).toBe("published");
  expect(requestCodexSupervisor).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String((requestCodexSupervisor.mock.calls[0]![2] as { body: string }).body))).toEqual({ blocks: BLOCKS });
});

test("publishes a changed schedule once, as a system job, and skips a workspace with no calendar account", async () => {
  expect(await autoPublishPass(new Date("2098-12-31T12:00:00Z"))).toEqual([{ workspaceId: "ws", state: "published" }]);
  expect(requestCodexSupervisor).toHaveBeenCalledTimes(1);
  expect(requestCodexSupervisor.mock.calls[0]![0]).toMatchObject({ workspaceId: "ws", authMethod: "system-job" });
  expect(await autoPublishPass(new Date("2098-12-31T12:10:00Z"))).toEqual([{ workspaceId: "ws", state: "unchanged" }]);
  expect(requestCodexSupervisor).toHaveBeenCalledTimes(1);
});

test("a Microsoft-path failure is cleared once that path is no longer on, so its ask does not stand forever (2026-11-30)", async () => {
  settings.set("no-account:calendar.publish.failure", JSON.stringify({ code: "DEVICE_MODE", message: "x", at: "2026-11-29T08:10:28.329Z" }));
  await autoPublishPass(new Date("2098-12-31T12:00:00Z"));
  expect(settings.get("no-account:calendar.publish.failure")).toBe("");
});

test("a linked computer does not publish when its replica solves the optimal plan: the hosted site does", async () => {
  linked = "https://app.crossline.lol";
  for (const listener of optimalListeners) listener("ws");
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(requestCodexSupervisor).not.toHaveBeenCalled();
  linked = undefined;
  for (const listener of optimalListeners) listener("ws");
  await vi.waitFor(() => expect(requestCodexSupervisor).toHaveBeenCalledTimes(1));
});
