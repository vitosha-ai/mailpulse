import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";

// GET /api/burnmap/states — machine-to-machine domain states for the
// mailbox-allocator (Bearer OUTBOUND_INGEST_TOKEN, exempted from the browser
// password gate in proxy.ts). The allocator excludes every mailbox whose
// sending domain is not ACTIVE before attaching boxes to a campaign.
export async function GET(request: NextRequest) {
  const token = process.env.OUTBOUND_INGEST_TOKEN;
  if (!token) return NextResponse.json({ error: "not configured" }, { status: 503 });
  if (request.headers.get("authorization") !== `Bearer ${token}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const rows = getDb()
    .prepare("SELECT domain, state, spam_rejects_30d, conn_rejects_30d FROM domain_health")
    .all() as { domain: string; state: string; spam_rejects_30d: number; conn_rejects_30d: number }[];
  const states: Record<string, string> = {};
  for (const r of rows) {
    // Connection-refused-heavy domains are a soft "throttled" tier the
    // allocator halves caps for; they stay 'active' in domain_health.
    states[r.domain] =
      r.state === "active" && r.conn_rejects_30d >= 5 ? "throttled" : r.state;
  }
  return NextResponse.json({ states, generated_at: new Date().toISOString() });
}
