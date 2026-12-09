import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// Password gate for the whole app (needed because the dashboard is exposed
// through a public tunnel). The password lives in .env.local; the cookie
// holds its SHA-256 so the raw password never sits in the browser.

async function sha256(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // DEV-ONLY preview bypass: when running `next dev` on the developer's own
  // machine (localhost), skip the password gate so the UI can be exercised
  // and screenshotted before deploys. Production builds (`next start` on
  // Railway) never take this branch — NODE_ENV is "production" there.
  const host = request.nextUrl.hostname;
  if (process.env.NODE_ENV === "development" && (host === "localhost" || host === "127.0.0.1")) {
    return NextResponse.next();
  }

  // Public paths: login screen, its API, framework assets, and the
  // machine-to-machine endpoints (each protected by its own bearer token):
  // ingest (nightly agents), feedback (Excel verdict import), and learning
  // POST (learned-lesson entries). The learning GET (the team's feed) stays
  // behind the password gate.
  if (
    pathname === "/login" ||
    pathname === "/api/login" ||
    pathname === "/api/outbound/ingest" ||
    pathname === "/api/vault/ingest" ||
    pathname === "/api/vault/check" ||
    pathname === "/api/phone-webhook" ||
    pathname === "/api/admin/reconcile-phones" ||
    pathname === "/api/admin/phone-stats" ||
    pathname === "/api/admin/placement-summary" ||
    pathname === "/api/admin/domain-placement" ||
    pathname === "/api/admin/fix-foreign-contacts" ||
    pathname === "/api/admin/purge-senders" ||
    pathname === "/api/admin/purge-orphan-domains" ||
    // SDR call portal: its own code-based auth (sdr_auth cookie), never the
    // admin password. The page + its API are public paths; /api/calls does
    // its own auth and serves only that SDR's limited fields.
    pathname === "/calls" ||
    pathname.startsWith("/api/calls") ||
    (pathname === "/api/outbound/companies" && request.method === "GET") ||
    pathname === "/api/outbound/feedback" ||
    (pathname === "/api/outbound/calls" && request.method === "POST") ||
    (pathname === "/api/outbound/learning" && request.method === "POST") ||
    (pathname === "/api/replies/ingest" && request.method === "POST") ||
    // Prospect ledger: Bearer-token auth in the route (campaign_pull + agents).
    (pathname === "/api/ledger" && request.method === "POST") ||
    // Domain states for the mailbox-allocator: Bearer-token auth in the route.
    (pathname === "/api/burnmap/states" && request.method === "GET") ||
    pathname.startsWith("/_next") ||
    pathname === "/favicon.ico"
  ) {
    return NextResponse.next();
  }

  const password = process.env.MAILPULSE_PASSWORD;
  if (!password) return NextResponse.next(); // gate disabled when no password configured

  const cookie = request.cookies.get("mp_auth")?.value;
  if (cookie && cookie === (await sha256(password))) {
    return NextResponse.next();
  }

  // APIs get a 401; pages get the login screen.
  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return NextResponse.redirect(new URL("/login", request.url));
}
