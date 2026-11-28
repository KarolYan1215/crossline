/**
 * The shape every authenticated request carries once identity is real. Kept here rather than in
 * `packages/auth` so a package that only needs the *shape* (a route handler, a Skill wire contract)
 * never has to depend on the auth library that produces it — the same reason Skill contracts live here.
 */
import type { Locale } from "./i18n";

export type AccessRole = "viewer" | "member" | "owner";

export type AccessContext = {
  principalId: string;
  workspaceId: string;
  role: AccessRole;
  identity: {
    provider: "credential" | "google" | "tailscale" | "entra";
    issuer: string;
    subject: string;
    tenantId?: string;
    objectId?: string;
  };
  /** `device-token`: a phone shortcut's bearer token, scoped to one kind of write (docs/energy-and-ecosystem.md §5). */
  /** `mcp`: an outside agent (Claude, ChatGPT, Codex) calling the MCP server with a token the person made for it (docs/mcp-server.md). */
  /** `replica`: a write the person made on a linked computer's own page, forwarded by its worker with the device token (docs/plans/realtime-sync-1128.md §2.2). */
  authMethod: "session" | "tailscale-binding" | "system-job" | "device-token" | "mcp" | "replica";
  requestId: string;
  /** With `authMethod: "mcp"`: the name the person gave the token (「Claude Code」), recorded on every change made through it. */
  via?: string;
  /**
   * The language this request is served in (docs/i18n.md): the browser's cookie, else the workspace's setting, else Chinese. Absent on
   * contexts made by jobs; readers fall back to the workspace's setting (`localeFor` in the web, `readLocale` in the worker).
   */
  locale?: Locale;
};

const ROLE_RANK: Record<AccessRole, number> = { viewer: 0, member: 1, owner: 2 };

/**
 * Fail closed: an unrecognised role is not known to be sufficient, the same principle
 * `requiredApproval` already applies to unknown actions.
 */
export function requireRole(ctx: AccessContext, minimum: AccessRole): boolean {
  const actual = ROLE_RANK[ctx.role];
  const required = ROLE_RANK[minimum];
  if (actual === undefined || required === undefined) return false;
  return actual >= required;
}
