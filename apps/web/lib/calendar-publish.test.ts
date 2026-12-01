import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const store = {
  listWaitingItems: () => [{ id: "wait-1", who: "师兄", title: "真实测量数据", followUpAt: "2099-01-08", state: "open" }],
  listMilestones: () => [{ id: "m1", status: "approved", title: "西湖合作论文已投出" }, { id: "m2", status: "draft", title: "草稿" }],
  listMilestoneAnchors: () => [{ milestoneId: "m1", deadline: "2099-01-31" }, { milestoneId: "m2", deadline: "2099-01-20" }]
};
vi.mock("./crossline", () => ({
  getStore: () => store,
  planToday: () => "2099-01-01",
  effectiveSchedulePreferences: () => ({ preferences: { timeZone: "America/Chicago" } }),
  toZonedInstant: (day: string, time: string) => `${day}T${time}:00.000Z`,
  loadCurrentPlan: async () => ({
    blocks: [
      { id: "scheduled:research-starter-work-order", title: "示例", day: "2099-01-01", start: "09:00", end: "10:00" },
      { id: "scheduled:real-order-1", title: "真实任务", day: "2099-01-01", start: "11:00", end: "12:00" },
      { id: "scheduled:finished-order", title: "已结束", day: "2097-12-31", start: "11:00", end: "12:00" },
      { id: "proposed:waiting-order", title: "待批准", day: "2099-01-01", start: "13:00", end: "14:00" },
      { id: "optional:off-hours-order", title: "预排", day: "2099-01-01", start: "22:00", end: "23:00" },
      { id: "graph_calendar:abc", title: "上课", day: "2099-01-01", start: "14:00", end: "15:00" }
    ]
  })
}));

import { blocksToPublish, sittingBlocks } from "./calendar-publish";

describe("blocksToPublish", () => {
  // The write boundary that remains once the plan takes effect by default: only the scheduler's future blocks for real work, never a
  // preview, a pencilled-in block, a demo order or the person's own calendar.
  it("publishes only the scheduler's future blocks for real work orders, never previews, pencilled-in blocks, demo orders or the person's calendar", async () => {
    const result = await blocksToPublish({} as never, new Date("2098-01-01T00:00:00Z"));
    expect(result.blocks.map((block) => block.id).filter((id) => !id.startsWith("followup:") && !id.startsWith("deadline:"))).toEqual(["scheduled:real-order-1"]);
    expect(result.blocks.find((block) => block.id === "scheduled:real-order-1")?.reminderMinutes).toBe(10);
  });

  // The waiting item's day and two days before an approved deadline become reminder markers; a draft's deadline does not.
  it("adds follow-up and deadline markers that remind at their start", async () => {
    const result = await blocksToPublish({} as never, new Date("2098-01-01T00:00:00Z"));
    const markers = result.blocks.filter((block) => !block.id.startsWith("scheduled:"));
    expect(markers.map((block) => [block.id, block.title, block.start.slice(0, 10), block.reminderMinutes])).toEqual([
      ["followup:wait-1", "跟进：师兄的真实测量数据到了吗？", "2099-01-08", 0],
      ["deadline:m1", "2 天后到期：西湖合作论文已投出", "2099-01-29", 0]
    ]);
  });
});

describe("one event per sitting (item 17, 2026-12-01)", () => {
  const t = ((text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, key: string) => String(values?.[key] ?? ""))) as never;
  const at = (day: string, start: string, end: string, id: string) => ({ id, title: "作业 3", day, start, end });
  it("folds a long task's sessions into one event under the first session's id, with the rests in the note and every session kept", () => {
    const blocks = sittingBlocks([at("2099-01-01", "09:00", "10:30", "scheduled:wo1:v1s1"), at("2099-01-01", "10:40", "12:10", "scheduled:wo1:v1s1:2"),
      at("2099-01-01", "12:20", "13:00", "scheduled:wo1:v1s1:3"), at("2099-01-01", "14:00", "15:00", "scheduled:wo2")], "UTC", new Date("2098-01-01T00:00:00Z"), t);
    expect(blocks.map((block) => [block.id, block.start, block.end])).toEqual([
      ["scheduled:wo1:v1s1", "2099-01-01T09:00:00.000Z", "2099-01-01T13:00:00.000Z"], ["scheduled:wo2", "2099-01-01T14:00:00.000Z", "2099-01-01T15:00:00.000Z"]]);
    expect(blocks[0]).toMatchObject({ reminderMinutes: 10, note: "中间休息：10:30–10:40、12:10–12:20" });
    expect(blocks[0]!.members?.map((member) => member.id)).toEqual(["scheduled:wo1:v1s1", "scheduled:wo1:v1s1:2", "scheduled:wo1:v1s1:3"]);
    expect(blocks[1]).not.toHaveProperty("note");
    expect(blocks[1]).not.toHaveProperty("members");
  });

  it("an event of the person's in a rest keeps the sessions as separate events; a sitting under way stays whole", () => {
    const apart = sittingBlocks([at("2099-01-01", "09:00", "10:00", "scheduled:wo1"), { id: "graph_calendar:call", title: "电话", day: "2099-01-01", start: "10:02", end: "10:08" },
      at("2099-01-01", "10:10", "11:00", "scheduled:wo1:2")], "UTC", new Date("2098-01-01T00:00:00Z"), t);
    expect(apart.map((block) => block.id)).toEqual(["scheduled:wo1", "scheduled:wo1:2"]);
    const underWay = sittingBlocks([at("2099-01-01", "09:00", "10:00", "scheduled:wo1"), at("2099-01-01", "10:10", "11:00", "scheduled:wo1:2")],
      "UTC", new Date("2099-01-01T10:05:00Z"), t);
    expect(underWay.map((block) => [block.id, block.start])).toEqual([["scheduled:wo1", "2099-01-01T09:00:00.000Z"]]);
  });
});
