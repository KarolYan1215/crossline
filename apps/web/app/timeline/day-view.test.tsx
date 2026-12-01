import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import type { TimelineItem } from "./model";
import { DayTimeline } from "./views";

const item = (id: string, kind: TimelineItem["kind"], start: string, end: string): TimelineItem => ({ id, title: id, day: "2026-11-30", start, end, kind,
  source: kind === "activity" ? "实际记录" : "排程", readOnly: kind === "activity" });

test("screen activity is a quiet trace: no bars, no 「+N 项」, and it does not pull the day's first hour back before 07:00", () => {
  // The owner's morning of 2026-11-30: short records between 05:00 and 07:00 were stacks of grey bars with two 「+4 项」.
  const records = ["05:02-05:09", "05:15-05:22", "05:36-05:42", "05:43-05:49", "06:30-06:35", "06:37-06:42", "06:51-06:56", "06:59-07:05", "08:42-08:50"]
    .map((span, index) => { const [start, end] = span.split("-") as [string, string]; return item(`activity:${index}`, "activity", start, end); });
  const html = renderToStaticMarkup(<DayTimeline day="2026-11-30" items={[...records, item("calendar:ece", "calendar", "14:30", "15:45")]} deadlines={[]}
    nowMinute={undefined} labels={{}} />);
  expect(html).not.toContain("dv-more");
  expect(html).not.toContain("dv-bar");
  expect(html.match(/class="dv-actual"/g)).toHaveLength(2); // 07:00–07:05 and 08:42–08:50; the earlier ones fall before the drawn day
  expect(html).toContain(">07:00<");
  expect(html).not.toContain(">05:00<");
  expect(html).toContain("实际记录 · activity:8 08:42–08:50");
  expect(html).toContain("dv-block");
});
