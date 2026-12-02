import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * A Skill's SKILL.md without its front matter, for `SkillRunOptions.skillBody` (the owner's decision of 2026-11-28, B in
 * docs/plans/root-fixes-1128.md): injected by the runtime it comes after the input, so none of it is cached once the input changes — on
 * 2026-11-28 the extraction's 56 KB and the source digest's 17 KB went uncached on every run. The file is the repository's own, the one
 * the worker installs into the runtime; read once per Skill. Missing (a stripped package): `{}`, and the runtime injects it as before.
 */
const SKILLS = path.resolve(import.meta.dirname, "../../../skills/marketplace/plugins/crossline/skills");
const read = new Map<string, string | null>();
/**
 * `mode`: a merged Skill's run sends only its own mode's section (`## \`mode: "<mode>"\``, up to the next mode's heading), so a mail sorting
 * run no longer carries the import mode's text (2026-12-01). A mode with no such section sends the whole body.
 */
export function withSkillBody(skill: string, mode?: string): { skillBody?: string } {
  const key = mode ? `${skill}#${mode}` : skill;
  if (!read.has(key)) {
    let body: string | null = null;
    try { body = readFileSync(path.join(SKILLS, skill, "SKILL.md"), "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim() || null; } catch { body = null; }
    if (body && mode) body = modeSection(body, mode) ?? body;
    read.set(key, body);
  }
  const body = read.get(key);
  return body ? { skillBody: body } : {};
}

/** One mode's section of a merged Skill's body (`mode:`, or research's `purpose:`), or undefined when it has none. */
export function modeSection(body: string, mode: string): string | undefined {
  const field = ["mode", "purpose"].find((name) => body.includes(`## \`${name}: "${mode}"\``));
  if (!field) return undefined;
  const start = body.indexOf(`## \`${field}: "${mode}"\``);
  const next = body.indexOf(`\n## \`${field}: `, start + 1);
  return body.slice(start, next < 0 ? undefined : next).trim();
}
