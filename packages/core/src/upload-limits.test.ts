import { expect, test } from "vitest";
import "@crossline/i18n/catalog/web";
import { tFor } from "./i18n";
import { checkUpload, sendProblem, uploadFileLimit, uploadProblemText, uploadRules, UPLOAD_LIMITS } from "./upload-limits";
import { SOURCE_SIZE_LIMIT } from "./source-kinds";

const MB = 1024 * 1024;
const zh = tFor("zh");
const file = (name: string, mb: number, type = "") => ({ name, size: Math.round(mb * MB), type });

test("on the hosted site one file over 50 MB is left out and named, the rest go on", () => {
  const { accepted, problems } = checkUpload([file("talk.m4a", 60), file("notes.pdf", 2)], "sources", true);
  expect(accepted.map((item) => item.name)).toEqual(["notes.pdf"]);
  expect(problems).toEqual([{ kind: "file", name: "talk.m4a", limitBytes: 50 * MB, onComputer: true }]);
  const text = uploadProblemText(problems, zh);
  expect(text).toContain("talk.m4a 超过大小上限（50MB）");
  expect(text).toContain("电脑上的 Crossline");
});

test("a file's kind still caps it below the set's ceiling, and the installed app keeps today's per-kind limits", () => {
  expect(uploadFileLimit("sources", true, "scan.pdf")).toBe(SOURCE_SIZE_LIMIT.pdf);
  expect(uploadFileLimit("sources", false, "talk.m4a")).toBe(SOURCE_SIZE_LIMIT.audio);
  expect(uploadFileLimit("sources", false, "conversations.json")).toBe(200 * MB);
  expect(uploadFileLimit("sources", true, "conversations.json")).toBe(50 * MB);
  // Installed: no word about the computer, which this already is.
  const { problems } = checkUpload([file("talk.m4a", 120)], "sources", false);
  expect(problems).toEqual([{ kind: "file", name: "talk.m4a", limitBytes: SOURCE_SIZE_LIMIT.audio, onComputer: false }]);
  expect(uploadProblemText(problems, zh)).not.toContain("电脑上");
});

test("files that together pass the send's total go nowhere, and the message says the total", () => {
  const files = Array.from({ length: 3 }, (_, index) => file(`part-${index}.m4a`, 40));
  const { accepted, problems } = checkUpload(files, "sources", true);
  expect(accepted).toEqual([]);
  expect(problems).toEqual([{ kind: "send", limitBytes: UPLOAD_LIMITS.hosted.sendBytes, single: false, onComputer: true }]);
  expect(uploadProblemText(problems, zh)).toContain("合计超过 100MB");
  // The installed app takes the same three.
  expect(checkUpload(files, "sources", false).problems).toEqual([]);
});

test("too many files in one send go nowhere: the surface's own count and the set's, whichever is fewer", () => {
  expect(uploadRules("sources", true).maxFiles).toBe(10);
  expect(uploadRules("sources", false).maxFiles).toBe(12);
  expect(uploadRules("evidence", true).maxFiles).toBe(5);
  const eleven = Array.from({ length: 11 }, (_, index) => file(`${index}.txt`, 0.01));
  const hosted = checkUpload(eleven, "sources", true);
  expect(hosted.accepted).toEqual([]);
  expect(hosted.problems).toEqual([{ kind: "count", max: 10 }]);
  expect(uploadProblemText(hosted.problems, zh)).toBe("一次最多 10 个文件，请分几次上传。");
  expect(uploadProblemText(hosted.problems, tFor("en"))).toBe("At most 10 files at a time; upload them in a few goes.");
  expect(checkUpload(eleven, "sources", false).accepted).toHaveLength(11);
});

test("a folder's files, sent one a request, are held only to their own size, and the hint is said once", () => {
  const folder = [...Array.from({ length: 30 }, (_, index) => file(`${index}.md`, 0.01)), file("a.m4a", 60), file("b.m4a", 70)];
  const { accepted, problems } = checkUpload([file("cv.pdf", 1)], "sources", true, folder);
  expect(accepted.map((item) => item.name)).toEqual(["cv.pdf", ...Array.from({ length: 30 }, (_, index) => `${index}.md`)]);
  expect(problems.map((problem) => problem.kind)).toEqual(["file", "file"]);
  expect(uploadProblemText(problems, zh).match(/电脑上的 Crossline/g)).toHaveLength(1);
});

test("an attachment surface keeps its own 10 MB per file and sends no one to the computer; a one-file surface's send is that file", () => {
  expect(checkUpload([file("photo.png", 12, "image/png")], "evidence", true).problems).toMatchObject([{ kind: "file", limitBytes: 10 * MB, onComputer: false }]);
  expect(uploadRules("evidence", true).sendBytes).toBe(50 * MB);
  expect(uploadRules("figure", true).sendBytes).toBe(8 * MB);
  expect(uploadRules("voiceprint", true).sendBytes).toBe(50 * MB);
  expect(uploadProblemText([sendProblem("voiceprint", true)], zh)).toBe("文件超过大小上限（50MB）。");
  expect(uploadProblemText([sendProblem("conversation", true)], tFor("en")))
    .toBe("The files in one upload add up to more than 100 MB; upload them in a few goes. Add large files in Crossline on your computer: it transcribes and reads them there and uploads only the text.");
});
