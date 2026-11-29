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
export function withSkillBody(skill: string): { skillBody?: string } {
  if (!read.has(skill)) {
    let body: string | null = null;
    try { body = readFileSync(path.join(SKILLS, skill, "SKILL.md"), "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim() || null; } catch { body = null; }
    read.set(skill, body);
  }
  const body = read.get(skill);
  return body ? { skillBody: body } : {};
}
