/**
 * Font sizes and line heights in rem, so the one text-scale value on <html> (apps/web/app/ui/layout-model.ts) enlarges every text
 * (the owner's item 16 of 2026-12-01). At the browser's own 16px a rem is the px it replaces, so nothing moves until the person scales.
 *
 *   pnpm exec tsx scripts/css-px-to-rem.ts          rewrite every stylesheet under apps/web/app
 *   pnpm exec tsx scripts/css-px-to-rem.ts --check  list what is still in px and exit 1 if anything is (no write)
 *
 * Idempotent. It rewrites `font-size: Npx`, `line-height: Npx` and the size (and `/line-height`) of a `font:` shorthand; everything
 * else (paddings, widths, borders) stays in px — the layout keeps its shape and only text grows. When a merge conflicts on one of these
 * lines, take either side and run this again.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..", "apps", "web", "app");
const check = process.argv.includes("--check");

const rem = (px: string) => `${Number((Number(px) / 16).toFixed(5))}rem`;

export function toRem(css: string): string {
  return css
    .replace(/(font-size\s*:\s*)(\d+(?:\.\d+)?)px\b/g, (_, head: string, px: string) => head + rem(px))
    .replace(/(line-height\s*:\s*)(\d+(?:\.\d+)?)px\b/g, (_, head: string, px: string) => head + rem(px))
    // `font: [style] [weight] SIZE[/LINE] family`: the first length is the size.
    .replace(/(\bfont\s*:\s*(?:[a-z0-9-]+\s+)*?)(\d+(?:\.\d+)?)px(?:\s*\/\s*(\d+(?:\.\d+)?)px)?/g,
      (_, head: string, size: string, line: string | undefined) => `${head}${rem(size)}${line ? `/${rem(line)}` : ""}`);
}

function stylesheets(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? stylesheets(full) : name.endsWith(".css") ? [full] : [];
  });
}

if (process.argv[1] && import.meta.filename === path.resolve(process.argv[1])) {
  const left: string[] = [];
  for (const file of stylesheets(ROOT)) {
    const before = readFileSync(file, "utf8");
    const after = toRem(before);
    if (after === before) continue;
    if (check) left.push(path.relative(ROOT, file));
    else writeFileSync(file, after);
  }
  if (check && left.length) { console.log(`still in px: ${left.join(", ")}`); process.exit(1); }
  if (!check) console.log("font sizes and line heights are in rem");
}
