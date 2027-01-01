import { getSetting, setSetting } from "./db";
import { upsertContacts, vaultConfigured, type ContactIn } from "./vault";

// Weekly Apollo -> Contact Vault catch-up. The one-time full-account sync
// (apollo-sync-2026-12) copied every contact created up to 2026-12-30; the
// nightly agents keep adding a trickle, so this walks contacts/search newest-
// first until it passes the stored high-water mark and upserts the delta.
// Free: contacts/search reads the team's own records and spends no credits.

function toRow(c: Record<string, unknown>): ContactIn {
  const org = (c.organization ?? {}) as Record<string, unknown>;
  const phones = (c.phone_numbers ?? []) as { sanitized_number?: string }[];
  const row: Record<string, unknown> = {
    email: c.email,
    email_status: c.email_status,
    first_name: c.first_name,
    last_name: c.last_name,
    title: c.title,
    headline: c.headline,
    phone: phones[0]?.sanitized_number,
    linkedin_url: c.linkedin_url,
    city: c.city,
    state: c.state,
    country: c.country,
    company: c.organization_name ?? org.name,
    domain: org.primary_domain,
    apollo_contact_id: c.id,
    apollo_person_id: c.person_id,
    apollo_org_id: c.organization_id,
    apollo_stage: c.contact_stage_id,
    apollo_owner: c.owner_id,
    apollo_created_at: c.created_at,
    source: "apollo",
    campaign: "apollo-weekly-catchup",
    acquired_at: c.created_at,
    credits_est: c.email ? 1 : 0,
  };
  for (const k of Object.keys(row)) if (row[k] == null || row[k] === "") delete row[k];
  return row as ContactIn;
}

export async function runVaultCatchup(): Promise<{ pulled: number; contacts: number; sources: number; skipped: number }> {
  const key = process.env.APOLLO_API_KEY;
  if (!key || !vaultConfigured()) return { pulled: 0, contacts: 0, sources: 0, skipped: 0 };
  // High-water mark = created_at of the newest contact copied so far; seeded
  // with the full sync's cutoff. ISO strings compare correctly as text.
  const since = getSetting("vault_apollo_synced_until") || "2026-12-30T20:09:00";
  const rows: ContactIn[] = [];
  let newest = since;
  // 50 pages x 100 = 5,000 new contacts max per run — far above a week's drift.
  for (let page = 1; page <= 50; page++) {
    const res = await fetch("https://api.apollo.io/api/v1/contacts/search", {
      method: "POST",
      headers: { "X-Api-Key": key, "Content-Type": "application/json" },
      body: JSON.stringify({ per_page: 100, page, sort_by_field: "contact_created_at", sort_ascending: false }),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`Apollo contacts/search -> ${res.status}`);
    const contacts = (((await res.json()) as { contacts?: Record<string, unknown>[] }).contacts ?? []);
    let done = contacts.length === 0;
    for (const c of contacts) {
      const created = String(c.created_at ?? "");
      if (!created || created <= since) { done = true; break; }
      if (created > newest) newest = created;
      rows.push(toRow(c));
    }
    if (done) break;
  }
  let contacts = 0, sources = 0, skipped = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const r = await upsertContacts(rows.slice(i, i + 500));
    contacts += r.contacts; sources += r.sources; skipped += r.skipped;
  }
  if (rows.length) setSetting("vault_apollo_synced_until", newest);
  return { pulled: rows.length, contacts, sources, skipped };
}
