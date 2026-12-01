import { afterEach, expect, test } from "vitest";
import { agentLanguageLine, runLocale, schemaForLocale, setLocaleProvider, STYLE_INSTRUCTIONS, styleInstructions } from "./style";

afterEach(() => setLocaleProvider(undefined));

test("a run writes in its workspace's language, and an explicit language (the interview's) wins", () => {
  expect(runLocale(undefined, "ws")).toBe("zh");
  setLocaleProvider((workspaceId) => workspaceId === "ws-en" ? "en" : undefined);
  expect(runLocale(undefined, "ws-en")).toBe("en");
  expect(runLocale(undefined, "ws-zh")).toBe("zh");
  expect(runLocale("zh", "ws-en")).toBe("zh");
  setLocaleProvider(() => { throw new Error("ledger closed"); });
  expect(runLocale(undefined, "ws-en")).toBe("zh");
});

test("the English block overrides the Skills' Chinese wording and keeps the fixed vocabulary", () => {
  expect(styleInstructions(undefined)).toBe(STYLE_INSTRUCTIONS);
  expect(styleInstructions("zh")).toContain("Output language: Simplified Chinese");
  const english = styleInstructions("en");
  expect(english).toContain("Output language: English");
  expect(english).toContain("overrides any instruction elsewhere to write in Chinese");
  expect(english).toContain("Track (主线)");
  expect(agentLanguageLine("en")).toContain("English");
});

test("an English answer gets room: string limits widen, everything else is the same schema", () => {
  const schema = { type: "object", properties: { title: { type: "string", maxLength: 24 }, items: { type: "array", maxItems: 3, items: { type: "string", maxLength: 80 } } } };
  expect(schemaForLocale(schema, "zh")).toBe(schema);
  expect(schemaForLocale(schema, "en")).toEqual({ type: "object", properties: { title: { type: "string", maxLength: 60 },
    items: { type: "array", maxItems: 3, items: { type: "string", maxLength: 200 } } } });
  expect(schema.properties.title.maxLength).toBe(24);
});

test("fields a Skill writes to the person are named in the style, so its 你 and the shared third-person rule never contradict", () => {
  const plain = styleInstructions("zh");
  expect(plain).toContain("Do not address the reader as 你/您");
  const interview = styleInstructions("zh", ["reply", "questions"]);
  expect(interview).toContain("`reply`, `questions` speak to the person as 你 (never 您)");
  expect(interview).not.toContain("Do not address the reader as 你/您");
  expect(styleInstructions("en", ["reply"])).toContain("`reply` speak to the person as \"you\"");
});

test("the interview and the assistant keep their own voice: only the language, no ids and no invented facts are added to their runs", () => {
  for (const skill of ["crossline:crossline-onboarding", "crossline:crossline-concierge"]) {
    const own = styleInstructions("zh", ["reply"], skill);
    expect(own).toContain("Output language: Simplified Chinese");
    expect(own).toContain("not ids");
    expect(own).toContain("Never invent facts");
    expect(own).not.toContain("noun phrases");
    expect(own).not.toContain("Plain voice");
    expect(own).not.toContain("never chatty");
    expect(styleInstructions("en", [], skill)).toContain("Output language: English");
  }
  // The portrait's 人生叙事 speaks to the person as 你; the report's other modes keep the dashboard voice (2026-12-01).
  expect(styleInstructions("zh", [], "crossline:crossline-portrait:narrative")).not.toContain("Do not address the reader as 你/您");
  expect(styleInstructions("zh", [], "crossline:crossline-portrait:report")).toContain("Do not address the reader as 你/您");
  // A dashboard Skill keeps the dashboard voice.
  expect(styleInstructions("zh", [], "crossline:crossline-task-planner")).toContain("Plain voice");
  expect(styleInstructions("zh", [], "crossline:crossline-task-planner:steps")).toContain("noun phrases");
});

test("a contrast is allowed when it is the finding and its evidence is stated; dashes, metaphors and rhetorical reveals stay banned", () => {
  const zh = styleInstructions("zh");
  expect(zh).toContain("only when the contrast is the finding itself");
  expect(zh).toContain("no 点破");
  expect(zh).toContain("「说明你……」 is fine when what precedes it is the evidence");
  expect(zh).toMatch(/dash/i);
  expect(zh).toContain("No figures of speech");
});
