import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { upsertContacts, vaultConfigured, type ContactIn } from "@/lib/vault";
import { rqToContact } from "@/lib/vault-agents";

// POST /api/outbound/ingest — machine-to-machine intake for the Vitosha research
// agent (a separate Railway service). Protected by a bearer token, NOT the
// browser password gate (this path is exempted in proxy.ts). Idempotent:
// INSERT OR IGNORE on (queued_date, verified_email, trigger_detail).

const COLS = [
  "first_name", "last_name", "title", "verified_email", "linkedin",
  "company", "trigger_type", "trigger_detail", "trigger_date", "source_url",
  "bucket", "detected_stack", "pillar", "proof_point",
  "subject", "email_1", "followup_day_3", "followup_day_8", "breakup_day_15",
  "confidence", "status", "rep_notes",
  "size", "researched_at", "fit_reason", "research_trail", "market", "phone",
  "is_prime", "direct_phone", "call_script", "apollo_person_id",
  "linkedin_note",
] as const;

type Row = Partial<Record<(typeof COLS)[number], string>>;

const USAGE_COLS = [
  "apollo_enrichments", "apollo_reveals", "apollo_credits", "apollo_cost_usd",
  "anthropic_calls", "anthropic_input_tokens", "anthropic_output_tokens",
  "anthropic_cost_usd", "apify_runs", "apify_cost_usd",
  "brightdata_records", "brightdata_cost_usd", "total_cost_usd",
] as const;

type UsageRecord = Partial<Record<(typeof USAGE_COLS)[number], number>>;

export async function POST(request: NextRequest) {
  const token = process.env.OUTBOUND_INGEST_TOKEN;
  if (!token) {
    return NextResponse.json({ error: "ingest not configured" }, { status: 503 });
  }
  if (request.headers.get("authorization") !== `Bearer ${token}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = (await request.json()) as {
    queued_date?: string;
    rows?: Row[];
    usage?: UsageRecord | null;
    digest?: string | null; // optional plain-English run summary → learning log
  };
  const queuedDate = body.queued_date || new Date().toISOString().slice(0, 10);
  const rows = Array.isArray(body.rows) ? body.rows : [];

  const db = getDb();
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO research_queue
       (queued_date, ${COLS.join(", ")})
     VALUES (@queued_date, ${COLS.map((c) => "@" + c).join(", ")})`,
  );

  // Race fix 2026-08-26: an Apollo phone reveal often lands in phone_lookup
  // (via /api/phone-webhook) before this row is ever inserted — the webhook's
  // UPDATE matches nothing in that case. Backfill direct_phone here from the
  // durable lookup table so arrival order (webhook vs. ingest) doesn't matter.
  const lookupStmt = db.prepare("SELECT phone FROM phone_lookup WHERE person_id = ?");
  try {
    db.exec("ALTER TABLE research_queue ADD COLUMN direct_phone_verified_at TEXT");
  } catch {
    // column already exists
  }
  const verifyStmt = db.prepare(
    "UPDATE research_queue SET direct_phone_verified_at = datetime('now') WHERE apollo_person_id = ? AND direct_phone_verified_at IS NULL",
  );

  let inserted = 0;
  const insertMany = db.transaction((items: Row[]) => {
    for (const r of items) {
      const rec: Record<string, string> = { queued_date: queuedDate };
      for (const c of COLS) rec[c] = r[c] ?? "";
      if (!rec.status) rec.status = "Pending";
      if (!rec.market) rec.market = "us"; // rows from the pre-market US agent
      // Verified reveal beats the inline on-file number too (2026-12-17 —
      // same shadowing fix as the webhook's UPDATE).
      let verified = false;
      if (rec.apollo_person_id) {
        const hit = lookupStmt.get(rec.apollo_person_id) as { phone: string } | undefined;
        if (hit) {
          rec.direct_phone = hit.phone;
          verified = true;
        }
      }
      inserted += stmt.run(rec).changes;
      if (verified) {
        verifyStmt.run(rec.apollo_person_id);
      }
    }
  });
  insertMany(rows);

  // Prospect ledger auto-claim (pool segmentation, 2026-12-08): every lead an
  // agent delivers is owned by that agent's channel from this moment — the
  // campaign engine's pulls will skip it. First claim wins (INSERT OR IGNORE),
  // so a lead a campaign already owns is not stolen back.
  try {
    const claim = db.prepare(
      `INSERT OR IGNORE INTO prospect_ledger (email, apollo_id, company, channel, ref)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const claimMany = db.transaction((items: Row[]) => {
      for (const r of items) {
        const email = (r.verified_email ?? "").toLowerCase();
        if (!email) continue;
        const channel = (r.market ?? "us") === "gcc" ? "agent-gcc" : "agent-us";
        claim.run(email, r.apollo_person_id ?? null, r.company ?? null, channel, r.trigger_type ?? null);
      }
    });
    claimMany(rows);
  } catch (e) {
    console.error("ledger claim failed:", (e as Error).message);
  }

  // Mirror tonight's leads into the Contact Vault (Supabase) so the next
  // campaign pull or agent run can skip them before spending a credit.
  // Best-effort: a vault outage must never fail the agent's delivery.
  let vaulted = 0;
  if (vaultConfigured()) {
    try {
      const batch = rows
        .map((r) => rqToContact({
          first_name: r.first_name ?? null, last_name: r.last_name ?? null, title: r.title ?? null,
          verified_email: r.verified_email ?? null, linkedin: r.linkedin ?? null, company: r.company ?? null,
          size: r.size ?? null, market: r.market ?? null, trigger_type: r.trigger_type ?? null,
          queued_date: queuedDate, direct_phone: r.direct_phone ?? null, phone: r.phone ?? null,
          apollo_person_id: r.apollo_person_id ?? null,
        }))
        .filter((c): c is ContactIn => !!c);
      if (batch.length) vaulted = (await upsertContacts(batch)).contacts;
    } catch (e) {
      console.error("vault mirror failed:", (e as Error).message);
    }
  }

  // Optional per-run usage/cost record (appended, one row per agent run).
  let usageRecorded = false;
  if (body.usage && typeof body.usage === "object") {
    const u = body.usage as Record<string, unknown>;
    const rec: Record<string, number | string> = { run_date: queuedDate };
    for (const c of USAGE_COLS) rec[c] = Number(u[c] ?? 0) || 0;
    // market rides along as a string (numeric coercion would destroy it)
    rec.market = typeof u.market === "string" && u.market ? u.market : "us";
    db.prepare(
      `INSERT INTO agent_usage (run_date, market, ${USAGE_COLS.join(", ")})
       VALUES (@run_date, @market, ${USAGE_COLS.map((c) => "@" + c).join(", ")})`,
    ).run(rec);
    usageRecorded = true;
  }

  // Optional nightly digest → one kind='auto' learning-log entry. Market rides
  // on the usage record (or the first row) so US/GCC feeds stay separate.
  let digestRecorded = false;
  if (typeof body.digest === "string" && body.digest.trim()) {
    const market =
      (body.usage && typeof (body.usage as Record<string, unknown>).market === "string"
        ? String((body.usage as Record<string, unknown>).market)
        : "") ||
      rows[0]?.market ||
      "us";
    db.prepare(
      "INSERT INTO learning_log (date, market, kind, entry) VALUES (?, ?, 'auto', ?)",
    ).run(queuedDate, market, body.digest.trim().slice(0, 2000));
    digestRecorded = true;
  }

  return NextResponse.json({ ok: true, received: rows.length, inserted, vaulted, usageRecorded, digestRecorded });
}
