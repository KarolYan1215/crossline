import { describe, expect, test } from "vitest";
import { blockMaterials } from "./block-materials";

describe("a block's materials", () => {
  test("lists the person's files, the tutorial, prepared files, the assistant's results and the mail's links, each with its link", () => {
    const links = blockMaterials({
      id: "wo 1", sources: [{ id: "d1", fileName: "syllabus.pdf" }],
      preparedMaterials: [{ id: "m1", uri: "materials/wo/manual.md", fileName: "manual.md", mediaType: "text/markdown" },
        { id: "m2", uri: "materials/wo/nodes/a/task.md", fileName: "task.md", mediaType: "text/markdown" },
        { id: "m3", uri: "materials/wo/reading.pdf", fileName: "reading.pdf", mediaType: "application/pdf" }],
      agentOutputs: [{ taskId: "t1", title: "", status: "accepted", stepId: "v1s1", files: [{ path: "out/outline.md", name: "outline.md" }, { path: "run.py", name: "run.py" }] },
        { taskId: "t2", title: "", status: "failed", stepId: "v1s2", files: [{ path: "bad.md", name: "bad.md" }] }],
      mailLinks: ["https://example.edu/apply/"]
    });
    expect(links.map((link) => link.href)).toEqual([
      "/workbench/wo%201/material?doc=d1",
      "/materials/wo%201",
      "/api/work-orders/wo%201/materials?uri=materials%2Fwo%2Freading.pdf",
      "/api/agent/tasks/t1/file?path=out%2Foutline.md",
      "https://example.edu/apply/"
    ]);
    expect(links.at(-1)?.name).toBe("example.edu/apply");
  });

  test("a task with nothing has no materials", () => {
    expect(blockMaterials({ id: "x", sources: [], preparedMaterials: [], agentOutputs: [] })).toEqual([]);
  });
});
