import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";

// Prospect ownership ledger (pool segmentation, owner GO 2026-12-08).
// Machine-to-machine, Bearer OUTBOUND_INGEST_TOKEN (same pattern as
// /api/replies/ingest), exempted from the browser password gate in proxy.ts.
//
// POST /api/ledger  {action:"check", emails?:[], apollo_ids?:[]}
//   -> {owned_emails:[], owned_apollo_ids:[]}  (who is already claimed)
// POST /api/ledger  {action:"claim", channel, ref?, rows:[{email, apollo_id?, company?, company_domain?}]}
//   -> {claimed, skipped}  (INSERT OR IGNORE — first claim wins, re-claims are no-ops)
// GET  /api/ledger  (browser, password-gated by proxy) -> per-channel counts

type ClaimRow = { email?: string; apollo_id?: string; company?: string; company_domain?: string };

export async function POST(request: NextRequest) {
  const token = process.env.OUTBOUND_INGEST_TOKEN;
  if (!token) return NextResponse.json({ error: "not configured" }, { status: 503 });
  if (request.headers.get("authorization") !== `Bearer ${token}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await request.json().catch(() => ({}))) as {
    action?: string;
    emails?: string[];
    apollo_ids?: string[];
    channel?: string;
    ref?: string;
    rows?: ClaimRow[];
  };
  const db = getDb();

  if (body.action === "check") {
    const emails = (body.emails ?? []).map((e) => e.toLowerCase()).filter(Boolean);
    const ids = (body.apollo_ids ?? []).filter(Boolean);
    const ownedEmails: string[] = [];
    const ownedIds: string[] = [];
    const byEmail = db.prepare("SELECT 1 FROM prospect_ledger WHERE email = ?");
    const byId = db.prepare("SELECT 1 FROM prospect_ledger WHERE apollo_id = ?");
    for (const e of emails) if (byEmail.get(e)) ownedEmails.push(e);
    for (const i of ids) if (byId.get(i)) ownedIds.push(i);
    return NextResponse.json({ owned_emails: ownedEmails, owned_apollo_ids: ownedIds });
  }

  if (body.action === "claim") {
    const channel = body.channel ?? "";
    if (!["campaign", "agent-us", "agent-gcc", "sdr"].includes(channel)) {
      return NextResponse.json({ error: "bad channel" }, { status: 400 });
    }
    const insert = db.prepare(
      `INSERT OR IGNORE INTO prospect_ledger (email, apollo_id, company, company_domain, channel, ref)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    let claimed = 0;
    let skipped = 0;
    const tx = db.transaction((rows: ClaimRow[]) => {
      for (const r of rows) {
        const email = (r.email ?? "").toLowerCase();
        if (!email) {
          skipped++;
          continue;
        }
        const res = insert.run(
          email,
          r.apollo_id ?? null,
          r.company ?? null,
          r.company_domain ?? null,
          channel,
          body.ref ?? null,
        );
        if (res.changes > 0) claimed++;
        else skipped++;
      }
    });
    tx(body.rows ?? []);
    return NextResponse.json({ claimed, skipped });
  }

  return NextResponse.json({ error: "unknown action" }, { status: 400 });
}

export async function GET() {
  const db = getDb();
  const counts = db
    .prepare("SELECT channel, COUNT(*) AS n FROM prospect_ledger GROUP BY channel")
    .all();
  const total = db.prepare("SELECT COUNT(*) AS n FROM prospect_ledger").get() as { n: number };
  return NextResponse.json({ total: total.n, counts });
}
