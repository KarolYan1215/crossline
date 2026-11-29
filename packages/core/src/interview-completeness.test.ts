import { describe, expect, it } from "vitest";
import { COMPLETENESS_PARTS, HYPOTHESES_WANTED, interviewCompleteness } from "./interview-completeness";

const allDimensions = ["D0", "D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8", "D9"].map((id) => ({ id, evidenced: true }));

describe("interviewCompleteness", () => {
  it("is off below the lower bound and says what the start standard lacks", () => {
    const result = interviewCompleteness({ lowerBound: false, lowerMissing: ["学生线的每周可用时间"], stagesSeen: [...COMPLETENESS_PARTS], dimensions: allDimensions });
    expect(result).toEqual({ lowerBound: false, score: 0, full: false, missing: ["学生线的每周可用时间"] });
  });

  it("keeps its fill while the last replies are read, and names no missing item then (hosted beta, 2026-11-28)", () => {
    const result = interviewCompleteness({ lowerBound: false, settling: true, stagesSeen: [...COMPLETENESS_PARTS], dimensions: allDimensions });
    expect(result).toMatchObject({ lowerBound: false, settling: true, missing: [] });
    expect(result.score).toBeGreaterThan(0.5);
  });

  it("fills with parts walked, dimensions evidenced, hypotheses settled and a career with a trial, and is full only when all are", () => {
    const partial = interviewCompleteness({ lowerBound: true, stagesSeen: ["narrative", "compass"], dimensions: allDimensions.slice(0, 5),
      hypotheses: [{ status: "open" }, { status: "supported" }] });
    expect(partial.full).toBe(false);
    expect(partial.score).toBeGreaterThan(0);
    expect(partial.score).toBeLessThan(1);
    expect(partial.missing).toContain("还没谈到「能量」");
    // The parts by the progress bar's names: `lines` is 「主线」 there (hosted beta, 2026-11-28).
    expect(partial.missing).toContain("还没谈到「主线」");
    expect(partial.missing).toContain(`验证或推翻的推断还不到 ${HYPOTHESES_WANTED} 条（现有 1 条）`);
    expect(partial.missing).toContain("还没有带试做的职业方向");

    const full = interviewCompleteness({ lowerBound: true, stagesSeen: [...COMPLETENESS_PARTS], dimensions: allDimensions,
      hypotheses: Array.from({ length: HYPOTHESES_WANTED }, (_, index) => ({ status: index % 2 ? "refuted" : "undecided" })),
      careers: [{ trial: { task: "四周内复现一篇论文的性能模型" } }] });
    expect(full).toEqual({ lowerBound: true, score: 1, full: true, missing: [] });
  });

  it("counts hypotheses settled, so open ones added later do not hold it below full", () => {
    const many = [...Array.from({ length: 12 }, () => ({ status: "supported" })), ...Array.from({ length: 13 }, () => ({ status: "open" }))];
    const result = interviewCompleteness({ lowerBound: true, stagesSeen: [...COMPLETENESS_PARTS], dimensions: allDimensions, hypotheses: many,
      careers: [{ trial: { task: "两周内写一篇财经短稿" } }] });
    expect(result).toEqual({ lowerBound: true, score: 1, full: true, missing: [] });
  });

  it("counts 「日程」 walked once the start standard stands: its facts are asked inside the other parts, never in a round of their own", () => {
    // The owner's interview, 2026-11-28: the week checked, every part but `orientation` marked, 「还没谈到「日程」」 for 24 rounds.
    const walked = COMPLETENESS_PARTS.filter((part) => part !== "orientation");
    const standing = interviewCompleteness({ lowerBound: true, stagesSeen: walked, dimensions: allDimensions });
    expect(standing.missing.some((item) => item.includes("日程"))).toBe(false);
    // Below the start standard the part is not walked: `missing` is the start standard's own items then.
    const below = interviewCompleteness({ lowerBound: false, lowerMissing: ["每周可用时间"], stagesSeen: walked, dimensions: allDimensions });
    expect(below.missing).toEqual(["每周可用时间"]);
  });

  it("never reads full on the lower bound alone", () => {
    const result = interviewCompleteness({ lowerBound: true, stagesSeen: [] });
    expect(result.full).toBe(false);
    // Only 「日程」, which the start standard itself walks.
    expect(result.score).toBe(0.05);
  });
});
