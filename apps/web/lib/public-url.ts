import "server-only";
import { devicePrimaryUrl } from "./device-mode";

/**
 * The address to put in a link the person takes elsewhere — a calendar subscription, a mail, an invitation (owner, 2026-11-29: 「连上后，
 * 本机页面生成的所有链接都用托管站地址」). A linked computer names the hosted site, whose ledger it mirrors; otherwise this install's own
 * public address. The app's own identity (Better Auth's base, the MCP issuer) stays `CROSSLINE_WEB_BASE_URL`.
 */
export function publicBaseUrl(): string {
  return (devicePrimaryUrl() || process.env.CROSSLINE_WEB_BASE_URL || "http://127.0.0.1:3210").replace(/\/+$/, "");
}
