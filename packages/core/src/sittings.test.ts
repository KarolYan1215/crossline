import { describe, expect, test } from "vitest";
import { groupSittings, sittingKeyOfBlockId } from "./sittings";

const block = (id: string, start: string, end: string, day = "2026-12-01") => ({ id, day, start, end });

describe("one sitting of one piece of work", () => {
  test("a block id names its work and step; anything else is never folded", () => {
    expect(sittingKeyOfBlockId("scheduled:wo1:v2s3:2")).toBe("wo1|v2s3");
    expect(sittingKeyOfBlockId("scheduled:wo1:2")).toBe("wo1|");
    expect(sittingKeyOfBlockId("scheduled:wo1")).toBe("wo1|");
    expect(sittingKeyOfBlockId("graph_calendar:x")).toBeUndefined();
    expect(sittingKeyOfBlockId("proposed:wo1")).toBeUndefined();
  });

  test("sessions of one step a rest apart are one sitting with its rests", () => {
    const pieces = [block("scheduled:wo1:v1s1", "09:00", "10:30"), block("scheduled:wo1:v1s1:2", "10:40", "12:10"), block("scheduled:wo1:v1s1:3", "12:20", "13:00")];
    const sittings = groupSittings(pieces, (item) => sittingKeyOfBlockId(item.id));
    expect(sittings).toHaveLength(1);
    expect(sittings[0]!.members.map((item) => item.id)).toEqual(pieces.map((item) => item.id));
    expect(sittings[0]!.breaks).toEqual([{ start: "10:30", end: "10:40" }, { start: "12:10", end: "12:20" }]);
  });

  test("a longer gap, another day, another step or something in between keeps them apart", () => {
    const key = (item: { id: string }) => sittingKeyOfBlockId(item.id);
    expect(groupSittings([block("scheduled:wo1:v1s1", "09:00", "10:00"), block("scheduled:wo1:v1s1:2", "10:31", "11:00")], key)).toHaveLength(2);
    expect(groupSittings([block("scheduled:wo1:v1s1", "09:00", "10:00"), block("scheduled:wo1:v1s1:2", "10:10", "11:00", "2026-12-02")], key)).toHaveLength(2);
    expect(groupSittings([block("scheduled:wo1:v1s1", "09:00", "10:00"), block("scheduled:wo1:v1s2", "10:10", "11:00")], key)).toHaveLength(2);
    expect(groupSittings([block("scheduled:wo1:v1s1", "09:00", "10:00"), block("graph_calendar:call", "10:05", "10:15"),
      block("scheduled:wo1:v1s1:2", "10:20", "11:00")], key)).toHaveLength(3);
  });

  test("back to back is one sitting without a rest; unordered input comes back in time order", () => {
    const sittings = groupSittings([block("scheduled:wo1:2", "10:00", "11:00"), block("scheduled:wo1", "09:00", "10:00")], (item) => sittingKeyOfBlockId(item.id));
    expect(sittings).toHaveLength(1);
    expect(sittings[0]!.members.map((item) => item.start)).toEqual(["09:00", "10:00"]);
    expect(sittings[0]!.breaks).toEqual([]);
  });
});
