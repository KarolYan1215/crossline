import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { toRem } from "../../../../scripts/css-px-to-rem";
import { clampPanel, clampScale, deviceClassFor, firstPaintScript, LAYOUT_VERSION, layoutVars, parseLayout, PANEL_MIN, SEAMS, withClass } from "./layout-model";

describe("the layout record", () => {
  test("anything that is not a record of this version reads as empty", () => {
    for (const raw of [null, "", "not json", "[]", JSON.stringify({ v: 0, desktop: { scale: 1.2 } })]) expect(parseLayout(raw)).toEqual({ v: LAYOUT_VERSION });
  });

  test("values are held to their limits and unknown parts are dropped", () => {
    const layout = parseLayout(JSON.stringify({ v: LAYOUT_VERSION, desktop: { scale: 3, seams: { side: 9999, todaySide: 10, nope: 300 }, dock: { right: 20.4, bottom: "x" },
      panel: { right: 10, bottom: 10, width: 100, height: 900 } }, tablet: { scale: 1.2 } }));
    expect(layout).toEqual({ v: LAYOUT_VERSION, desktop: { scale: 1.5, seams: { side: SEAMS.side.max, todaySide: SEAMS.todaySide.min },
      panel: { right: 10, bottom: 10, width: PANEL_MIN.width, height: 900 } } });
  });

  test("one class changes, the other stays; null gives the defaults back", () => {
    const both = withClass(withClass({ v: LAYOUT_VERSION }, "desktop", { scale: 1.2 }), "phone", { scale: 1.3 });
    expect(both).toEqual({ v: LAYOUT_VERSION, desktop: { scale: 1.2 }, phone: { scale: 1.3 } });
    expect(withClass(both, "desktop", null)).toEqual({ v: LAYOUT_VERSION, phone: { scale: 1.3 } });
  });

  test("a phone is up to the tab bar's width; the scale never goes under 100%", () => {
    expect(deviceClassFor(375)).toBe("phone");
    expect(deviceClassFor(680)).toBe("phone");
    expect(deviceClassFor(681)).toBe("desktop");
    expect(clampScale(0.8)).toBe(1);
    expect(clampScale(1.23456)).toBe(1.23);
  });

  test("only what was changed becomes a variable, so an untouched panel keeps its own width", () => {
    expect(layoutVars(undefined)).toEqual({});
    expect(layoutVars({ scale: 1 })).toEqual({});
    expect(layoutVars({ scale: 1.2, seams: { side: 240 } })).toEqual({ "--ui-scale": "1.2", "--seam-side": "240px" });
  });

  test("the open panel stays on screen in a window smaller than it", () => {
    expect(clampPanel({ right: -50, bottom: 2000, width: 900, height: 900 }, { width: 800, height: 600 }))
      .toEqual({ right: 8, bottom: 8, width: 784, height: 584 });
  });

  test("the first-paint script is plain text that sets the variables from the browser's copy", () => {
    const style = new Map<string, string>();
    const window = { innerWidth: 1400 };
    const localStorage = { getItem: () => JSON.stringify({ v: LAYOUT_VERSION, desktop: { scale: 1.2, seams: { side: 250 } } }) };
    const document = { documentElement: { style: { setProperty: (name: string, value: string) => style.set(name, value) } } };
    new Function("window", "localStorage", "document", firstPaintScript())(window, localStorage, document);
    expect(Object.fromEntries(style)).toEqual({ "--ui-scale": "1.2", "--seam-side": "250px" });
  });
});

/** Every stylesheet sets its text in rem, or the text scale would leave it behind (scripts/css-px-to-rem.ts converts one). */
test("no font size or line height in px in any stylesheet", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? files(full) : name.endsWith(".css") ? [full] : [];
  });
  const left = files(root).filter((file) => { const css = readFileSync(file, "utf8"); return toRem(css) !== css; }).map((file) => path.relative(root, file));
  expect(left, "run `pnpm exec tsx scripts/css-px-to-rem.ts`").toEqual([]);
});
