import { NextResponse, type NextRequest } from "next/server";
import { devicePrimaryUrl, replicaLive, staysLocal } from "./lib/device-mode";
import { contentSecurityPolicy, newNonce, sendsSecurityHeaders } from "./lib/csp";

/**
 * Device mode (docs/device-mode.md): when this install is linked as a device of a hosted account, its pages are the hosted site's — every
 * page goes there, path and query kept — except `/device` (the link and this machine's own switches), signing in to reach it, the API
 * routes and static files — until the computer is a live replica (docs/plans/realtime-sync-1128.md §2.2), whose pages render here.
 * Unlinked, nothing changes.
 *
 * Every page also gets its Content Security Policy here, with a nonce of its own (lib/csp.ts): on the request, where Next reads it to
 * mark its own scripts, and on the response.
 */
export function proxy(request: NextRequest) {
  const primary = devicePrimaryUrl();
  // A live replica renders here, from its own copy, and forwards its writes (lib/replica.ts); until then pages go to the site.
  if (primary && !replicaLive() && !staysLocal(request.nextUrl.pathname)) {
    return NextResponse.redirect(new URL(`${request.nextUrl.pathname}${request.nextUrl.search}`, primary), 307);
  }
  const headers = new Headers(request.headers);
  // The page asked for, so a page that needs a session sends the person to sign in and back here (lib/access-guard.ts).
  headers.set("x-crossline-path", `${request.nextUrl.pathname}${request.nextUrl.search}`);
  if (!sendsSecurityHeaders()) return NextResponse.next({ request: { headers } });
  const nonce = newNonce();
  const policy = contentSecurityPolicy(nonce);
  headers.set("x-nonce", nonce);
  headers.set("content-security-policy", policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("content-security-policy", policy);
  return response;
}

export const config = {
  matcher: ["/((?!api|_next/static|_next/image|favicon.ico|sw.js).*)"]
};
