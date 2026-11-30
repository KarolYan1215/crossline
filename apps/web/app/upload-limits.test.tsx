import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { UploadSurface } from "@crossline/core";
import { LocaleProvider } from "./locale-context";
import { UploadLimitsProvider, useUploadCheck } from "./upload-limits";

const MB = 1024 * 1024;
const sized = (name: string, mb: number, type = "") => new File([new Uint8Array(Math.round(mb * MB))], name, { type });

/** What a surface's pick would keep and say, rendered the way the page renders it. */
function Probe({ surface, files, each }: { surface: UploadSurface; files: File[]; each?: File[] }) {
  const { files: kept, refusal } = useUploadCheck(surface)(files, each);
  return <p data-kept={kept.map((file) => file.name).join(",")}>{refusal}</p>;
}
const render = (hosted: boolean | undefined, surface: UploadSurface, files: File[], locale: "zh" | "en" = "zh", each?: File[]) => {
  const probe = <Probe surface={surface} files={files} {...(each ? { each } : {})} />;
  return renderToStaticMarkup(<LocaleProvider locale={locale}>{hosted === undefined ? probe : <UploadLimitsProvider hosted={hosted}>{probe}</UploadLimitsProvider>}</LocaleProvider>);
};

test("on the hosted site the page leaves a file over 50 MB out, names it, and says where it goes instead; the installed app takes it", () => {
  const files = [sized("talk.m4a", 60, "audio/mp4"), sized("notes.md", 0.01)];
  const hosted = render(true, "conversation", files);
  expect(hosted).toContain('data-kept="notes.md"');
  expect(hosted).toContain("talk.m4a 超过大小上限（50MB）。 大文件请在电脑上的 Crossline 里加");
  // Without the layout's provider (a page in a test, a development copy): the installed app's limits.
  for (const html of [render(false, "conversation", files), render(undefined, "conversation", files)]) {
    expect(html).toContain('data-kept="talk.m4a,notes.md"');
    expect(html).not.toContain("超过");
  }
});

test("too many or too large together, nothing of the send goes, in the page's language", () => {
  const seven = Array.from({ length: 7 }, (_, index) => sized(`${index}.md`, 0.01));
  expect(render(true, "conversation", seven, "en")).toContain("At most 6 files at a time");
  expect(render(true, "conversation", seven, "en")).toContain('data-kept=""');
  const five = Array.from({ length: 5 }, (_, index) => sized(`${index}.pdf`, 24, "application/pdf"));
  expect(render(true, "sources", five)).toContain("一次上传的文件合计超过 100MB");
  expect(render(false, "sources", five)).toContain('data-kept="0.pdf,1.pdf,2.pdf,3.pdf,4.pdf"');
});

test("each surface keeps its own limits: completion evidence 10 MB a file and 5 files, the helper's picture 8 MB", () => {
  expect(render(false, "evidence", [sized("scan.png", 12, "image/png")])).toContain("scan.png 超过大小上限（10MB）。");
  expect(render(true, "evidence", [sized("scan.png", 12, "image/png")])).not.toContain("电脑上");
  expect(render(false, "evidence", Array.from({ length: 6 }, (_, index) => sized(`${index}.png`, 0.01, "image/png")))).toContain("一次最多 5 个文件");
  expect(render(true, "figure", [sized("me.png", 9, "image/png")])).toContain("me.png 超过大小上限（8MB）。");
});

test("the interview's folder files go one a request: only their own size counts, not how many", () => {
  const folder = Array.from({ length: 15 }, (_, index) => sized(`${index}.md`, 0.01));
  const html = render(true, "sources", [sized("cv.pdf", 1, "application/pdf")], "zh", folder);
  expect(html).toContain(`data-kept="cv.pdf,${folder.map((file) => file.name).join(",")}"`);
  expect(html).not.toContain("一次最多");
});
