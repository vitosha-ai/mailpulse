import { NextRequest, NextResponse } from "next/server";
import { purgeStubs, upsertContacts, vaultConfigured, VaultError, type ContactIn } from "@/lib/vault";

// POST /api/vault/ingest  { rows: ContactIn[] }  (≤ 1,000 per call)
// Machine-to-machine (bearer OUTBOUND_INGEST_TOKEN; exempt from the password
// gate). Used by the one-time loaders (Apollo backfill, campaign CSVs) and by
// campaign_pull.py after each reveal batch. Idempotent: upsert on email.
export async function POST(request: NextRequest) {
  const token = process.env.OUTBOUND_INGEST_TOKEN;
  if (!token) return NextResponse.json({ error: "not configured" }, { status: 503 });
  if (request.headers.get("authorization") !== `Bearer ${token}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!vaultConfigured()) return NextResponse.json({ error: "Contact Vault not configured" }, { status: 503 });
  const body = (await request.json()) as { rows?: ContactIn[]; purge_campaign?: string; key_mode?: "email-first" | "linkedin-first"; cleanup?: string; keys?: string[] };
  if (body.cleanup === "delete-keys") {
    // Targeted removal of specific contacts by key (e.g. rows whose real
    // employer turned out not to match the campaign's company).
    const keys = Array.isArray(body.keys) ? body.keys.slice(0, 100) : [];
    if (!keys.length) return NextResponse.json({ deleted: 0 });
    try {
      const { deleteByKeys } = await import("@/lib/vault");
      return NextResponse.json({ deleted: await deleteByKeys(keys) });
    } catch (e) {
      const status = e instanceof VaultError ? e.status : 500;
      return NextResponse.json({ error: (e as Error).message }, { status });
    }
  }
  if (body.cleanup === "msft-enrich-dupes") {
    // One-off: while the linkedin-first deploy was pending, enrichment emails
    // landed as NEW email-keyed rows (first_campaign "msft-field-enrich").
    // Correct enrichment only UPDATES li:* rows (the set-once trigger keeps
    // their original campaign), so rows with that exact first_campaign are
    // precisely the duplicates.
    try {
      const { purgeExactCampaign } = await import("@/lib/vault");
      return NextResponse.json({ purged: await purgeExactCampaign("msft-field-enrich") });
    } catch (e) {
      const status = e instanceof VaultError ? e.status : 500;
      return NextResponse.json({ error: (e as Error).message }, { status });
    }
  }
  if (body.purge_campaign) {
    // Maintenance: drop identity-less stubs (no email, no LinkedIn) of a
    // superseded pull, e.g. the redacted first pass of the MSFT field list.
    try {
      return NextResponse.json({ purged: await purgeStubs(body.purge_campaign) });
    } catch (e) {
      const status = e instanceof VaultError ? e.status : 500;
      return NextResponse.json({ error: (e as Error).message }, { status });
    }
  }
  const rows = Array.isArray(body.rows) ? body.rows.slice(0, 1000) : [];
  if (!rows.length) return NextResponse.json({ contacts: 0, sources: 0, skipped: 0 });
  try {
    return NextResponse.json(await upsertContacts(rows, body.key_mode === "linkedin-first" ? "linkedin-first" : "email-first"));
  } catch (e) {
    const status = e instanceof VaultError ? e.status : 500;
    return NextResponse.json({ error: (e as Error).message }, { status });
  }
}
