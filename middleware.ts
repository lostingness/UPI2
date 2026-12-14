// Route protection + security headers (port of bootstrap/app.php wiring).
// - /dashboard/* and /admin/* require a valid session cookie; /admin/*
//   additionally requires role=admin (the 900 s password-confirm gate is
//   enforced per-API-route in requireAdminConfirmed).
// - /api/v1/* auth is per-route (API keys), not here.
// - CSP (from SecurityHeaders middleware): default-src 'self'; script-src
//   'self'; style-src 'self' 'unsafe-inline' fonts.googleapis.com; font-src
//   'self' fonts.gstatic.com; img-src 'self' data:; connect-src 'self';
//   form-action 'self' + PG hosts (Paytm sandbox+prod, PhonePe api-preprod +
//   api.phonepe.com); frame-ancestors 'none'; base-uri 'self'; object-src 'none'.
//   Enforcing vs report-only via GATEWAY_CSP_ENFORCE. The matcher covers
//   /pay/:path* too — the public pay page (QR, deep links, UTR form) had no
//   CSP header at all before 2026-11-11 (verified live: /pay returned 200
//   with no content-security-policy while /dashboard had it). Round 4 added
//   "/" and "/login/:path*" — the landing page and login had no CSP either.
import { NextRequest, NextResponse } from "next/server";
import { jwtVerify } from "jose";
import { neon } from "@neondatabase/serverless";

const CSP = [
  "default-src 'self'",
  // 'unsafe-inline' is REQUIRED for script-src: Next.js App Router inlines
  // its RSC/flight bootstrap scripts (self.__next_r / self.__next_f) into
  // every document. Without it the browser blocks those scripts, the
  // request ID is never defined, hydration throws InvariantError and every
  // client interaction on the matched routes (/dashboard, /settings,
  // /orders, /accounts, /admin) is dead on a full page load — verified
  // live 2026-11-11: full-load /dashboard had 0 React fibers + the
  // invariant error, while client-side navigation from /login hydrated.
  // style-src already uses 'unsafe-inline'; React escapes rendered data,
  // so user content cannot inject script through the app.
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' fonts.googleapis.com",
  // Round 5: fonts.googleapis.com serves the Google Fonts CSS (a style)
  // and fonts.gstatic.com serves the woff2 files (fonts) — both must be
  // allowed or the runtime <link> in app/layout.tsx is blocked on
  // matcher routes. The old cdnfonts host stays listed (harmless, and
  // the directive is not weakened).
  "font-src 'self' fonts.googleapis.com fonts.gstatic.com https://fonts.cdnfonts.com",
  "img-src 'self' data: https://d2ol7oe51mr4n9.cloudfront.net https://images.higgs.ai",
  // Round 6: the Halden dark-split ship photo is served from
  // images.higgs.ai (see app/page.tsx SHIP_URL) — without this host the
  // image is CSP-blocked on the landing page.
  // Meridian hero video/poster host (video + poster must not be blocked on
  // matcher routes — the hero video is served from this CloudFront host).
  "media-src 'self' https://d2ol7oe51mr4n9.cloudfront.net",
  "connect-src 'self'",
  "form-action 'self' https://securestage.paytmpayments.com https://secure.paytmpayments.com https://api-preprod.phonepe.com https://api.phonepe.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'",
].join("; ");

function sessionSecret(): Uint8Array {
  const s = process.env.SESSION_SECRET;
  if (!s) {
    // Fail closed in production — no dev fallback is ever trusted there
    // (same rule as lib/auth.ts). Local dev keeps the fixed fallback.
    if (process.env.NODE_ENV === "production") throw new Error("SESSION_SECRET is not set");
    return new TextEncoder().encode("dev-only-session-secret-do-not-use-in-production");
  }
  return new TextEncoder().encode(s);
}

export async function middleware(req: NextRequest) {
  const headerName = process.env.GATEWAY_CSP_ENFORCE === "false" ? "Content-Security-Policy-Report-Only" : "Content-Security-Policy";
  // Every response the middleware returns — including the /login redirects
  // and the admin 403 — carries the CSP header, not just NextResponse.next().
  const withCsp = <T extends Response>(r: T): T => { r.headers.set(headerName, CSP); return r; };
  const res = withCsp(NextResponse.next());

  const path = req.nextUrl.pathname;
  const isDashboard = path.startsWith("/dashboard") || path.startsWith("/orders") || path.startsWith("/accounts") || path.startsWith("/settings") || path.startsWith("/subscription") || path.startsWith("/billing");
  const isAdmin = path.startsWith("/admin");
  if (!isDashboard && !isAdmin) return res;

  const token = req.cookies.get("upi-gateway-session")?.value;
  if (!token) {
    const login = new URL("/login", req.url);
    login.searchParams.set("next", path);
    return withCsp(NextResponse.redirect(login));
  }
  try {
    const { payload } = await jwtVerify(token, sessionSecret(), { algorithms: ["HS256"] });
    // Round 7 (L3): re-check role + is_active from the DB after jwtVerify.
    // The JWT is stateless (120-min lifetime), so a merchant demoted to a
    // different role — or disabled — after login would otherwise keep
    // authed access until the token expired. The DB is authoritative; the
    // JWT claims are only a fallback when the DB is unreachable (fail-open
    // to the previous behaviour rather than locking everyone out on a DB
    // blip — the per-route requireSession() in lib/auth.ts re-checks the
    // same fields from the DB on every API call, so this is defence in
    // depth for page renders, not the only gate).
    const fresh = await freshRoleAndActive(payload.sub as string | undefined);
    const role = fresh?.role ?? payload.role;
    const isActive = fresh ? fresh.isActive : true;
    if (!isActive) {
      const login = new URL("/login", req.url);
      login.searchParams.set("next", path);
      login.searchParams.set("disabled", "1");
      return withCsp(NextResponse.redirect(login));
    }
    if (isAdmin && role !== "admin") return withCsp(new Response("Forbidden", { status: 403 }));
  } catch {
    const login = new URL("/login", req.url);
    login.searchParams.set("next", path);
    return withCsp(NextResponse.redirect(login));
  }
  return res;
}

/** DB re-check for the middleware (L3). Returns null when the DB is not
 * configured, the user is gone, or the lookup fails — callers fall back to
 * the JWT claims in that case (see above). */
async function freshRoleAndActive(sub: string | undefined): Promise<{ role: string; isActive: boolean } | null> {
  if (!sub) return null;
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  try {
    const sql = neon(url);
    const rows = await sql`SELECT role, is_active FROM users WHERE id = ${Number(sub)}`;
    const row = (rows as { role: string; is_active: boolean }[])[0];
    if (!row) return null;
    return { role: String(row.role), isActive: row.is_active === true };
  } catch {
    return null;
  }
}

export const config = {
  // Round 4: "/" and "/login" added — the landing page and login had no CSP
  // header at all (only /dashboard, /admin, /orders, /accounts, /settings
  // and /pay/:path* were matched). Round 4 follow-up: "/register/:path*"
  // added too — the public register page served no CSP header at all
  // (verified live 2026-11-11). Directives unchanged: script-src 'self'
  // 'unsafe-inline' stays — Next.js inlines its RSC/flight bootstrap
  // scripts and hydration breaks without it.
  // Round 7 (L3): bare paths added — a matcher entry "/dashboard/:path*"
  // does NOT match the bare "/dashboard" URL, so the bare dashboard, admin,
  // orders, accounts and settings pages had NO auth gate in middleware at
  // all (the pages' own requireUser checks still applied, but the
  // middleware redirect + CSP were missing). "/sandbox/:path*" added too.
  // Round 7 (G8): CSP matcher extended to /setup, /sandbox, /docs,
  // /confirm-password and /logout (bare + subpaths). API routes keep no
  // CSP — JSON responses need none.
  matcher: ["/", "/login", "/login/:path*", "/register", "/register/:path*", "/dashboard", "/dashboard/:path*", "/admin", "/admin/:path*", "/orders", "/orders/:path*", "/accounts", "/accounts/:path*", "/settings", "/settings/:path*", "/subscription", "/subscription/:path*", "/billing", "/billing/:path*", "/contact", "/contact/:path*", "/pay/:path*", "/setup", "/setup/:path*", "/sandbox", "/sandbox/:path*", "/docs", "/docs/:path*", "/confirm-password", "/confirm-password/:path*", "/logout", "/logout/:path*"],
};
