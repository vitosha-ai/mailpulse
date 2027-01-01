import { getSetting } from "./db";

// Contact Vault: Vitosha's own copy of every person paid for in Apollo, held
// in a Supabase Postgres (schema: supabase/contact_vault.sql). Talked to over
// Supabase's REST layer (PostgREST) with plain fetch — no SDK dependency.
// The service key lives in MailPulse settings (Settings page), server-side only.

export class VaultError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function vaultConfigured(): boolean {
  return !!(getSetting("supabase_url") && getSetting("supabase_service_key"));
}

function cfg() {
  const url = (getSetting("supabase_url") || "").replace(/\/+$/, "");
  const key = getSetting("supabase_service_key") || "";
  if (!url || !key) throw new VaultError(503, "Contact Vault not configured (Settings → Supabase URL + service key).");
  if (!/^[!-~]+$/.test(key) || !/^https?:\/\/[!-~]+$/.test(url)) {
    throw new VaultError(503, "The saved Supabase URL or key contains invalid characters. Re-paste it on the Settings page using Supabase's copy button.");
  }
  return { url, key };
}

export async function rest<T = unknown>(
  path: string,
  init: { method?: string; body?: unknown; prefer?: string } = {},
): Promise<{ data: T; count: number | null }> {
  const { url, key } = cfg();
  const res = await fetch(`${url}/rest/v1/${path}`, {
    method: init.method ?? "GET",
    headers: {
      apikey: key,
      // Legacy service_role keys are JWTs and go in Authorization too; the
      // new sb_secret_* keys are not JWTs and are sent as apikey only.
      ...(key.startsWith("eyJ") ? { Authorization: `Bearer ${key}` } : {}),
      "Content-Type": "application/json",
      ...(init.prefer ? { Prefer: init.prefer } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    cache: "no-store",
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new VaultError(
      res.status,
      `Supabase ${init.method ?? "GET"} ${path.split("?")[0]} → ${res.status}: ${text.slice(0, 300)}`,
    );
  }
  const range = res.headers.get("content-range"); // "0-49/1234" or "*/1234"
  const count =
    range && range.includes("/") && range.split("/")[1] !== "*" ? Number(range.split("/")[1]) : null;
  const text = await res.text();
  return { data: (text ? JSON.parse(text) : null) as T, count };
}

// ---- writing ---------------------------------------------------------------

export type ContactIn = {
  email?: string | null;
  email_status?: string | null;
  unsubscribed?: boolean;
  first_name?: string | null;
  last_name?: string | null;
  title?: string | null;
  headline?: string | null;
  phone?: string | null;
  phones?: unknown;
  linkedin_url?: string | null;
  city?: string | null;
  state?: string | null;
  country?: string | null;
  company?: string | null;
  domain?: string | null;
  industry?: string | null;
  employees?: number | null;
  apollo_contact_id?: string | null;
  apollo_person_id?: string | null;
  apollo_org_id?: string | null;
  apollo_stage?: string | null;
  apollo_labels?: unknown;
  apollo_source?: string | null;
  apollo_owner?: string | null;
  apollo_created_at?: string | null;
  // provenance for this delivery
  source: "apollo" | "campaign" | "agent";
  campaign?: string | null;
  acquired_at?: string | null;
  credits_est?: number;
  detail?: string | null;
};

const CONTACT_COLS = new Set([
  "email_status", "unsubscribed", "first_name", "last_name", "title", "headline", "phone", "phones",
  "linkedin_url", "city", "state", "country", "company", "domain", "industry", "employees",
  "apollo_contact_id", "apollo_person_id", "apollo_org_id", "apollo_stage", "apollo_labels", "apollo_source",
  "apollo_owner", "apollo_created_at",
]);

// Postgres text columns reject NUL (\u0000); a few Apollo records carry one.
function stripNul(v: unknown): unknown {
  if (typeof v === "string") return v.replace(/\u0000/g, "");
  if (Array.isArray(v)) return v.map(stripNul);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, stripNul(x)]));
  return v;
}

export function keyFor(c: { email?: string | null; apollo_contact_id?: string | null; linkedin_url?: string | null }): string | null {
  const e = (c.email || "").trim().toLowerCase();
  if (e.includes("@")) return e;
  if (c.apollo_contact_id) return `apollo:${c.apollo_contact_id}`;
  // LinkedIn-sourced rows (e.g. the MSFT field-team pull) have neither an email
  // nor an Apollo id yet — key them by profile slug so re-pulls fold cleanly.
  const m = (c.linkedin_url || "").toLowerCase().match(/linkedin\.com\/in\/([^/?#]+)/);
  if (m) return `li:${decodeURIComponent(m[1])}`;
  return null;
}

// Upsert a batch (≤ 1,000). Only the columns a row actually carries are sent,
// so a campaign row (no phone) never blanks the phone Apollo gave us. Rows are
// grouped by column-set because PostgREST needs uniform keys per request.
export async function upsertContacts(
  rows: ContactIn[],
  // "linkedin-first": key by LinkedIn slug even when the row carries an email —
  // used by email enrichment so the email lands ON the existing li:* row
  // instead of spawning a duplicate row keyed by the email.
  keyMode: "email-first" | "linkedin-first" = "email-first",
): Promise<{ contacts: number; sources: number; skipped: number }> {
  type Rec = Record<string, unknown>;
  const groups = new Map<string, Rec[]>();
  const prov: {
    key: string; source: string; campaign: string; acquired_at: string | null; credits_est: number; detail: string | null;
  }[] = [];
  let skipped = 0;
  const seen = new Set<string>();
  for (const r of rows) {
    const li = (r.linkedin_url || "").toLowerCase().match(/linkedin\.com\/in\/([^/?#]+)/);
    const key = keyMode === "linkedin-first" && li ? `li:${decodeURIComponent(li[1])}` : keyFor(r);
    if (!key || seen.has(key)) { skipped++; continue; }
    seen.add(key);
    const rec: Rec = {
      key,
      first_source: r.source,
      first_campaign: r.campaign ?? "",
      first_seen: r.acquired_at ?? new Date().toISOString(),
    };
    if (key.includes("@")) rec.email = key;
    else if ((r.email || "").includes("@")) rec.email = r.email!.trim().toLowerCase();
    for (const [k, v] of Object.entries(r)) {
      if (CONTACT_COLS.has(k) && v !== undefined && v !== null && v !== "") rec[k] = stripNul(v);
    }
    const sig = Object.keys(rec).sort().join(",");
    let g = groups.get(sig);
    if (!g) { g = []; groups.set(sig, g); }
    g.push(rec);
    prov.push({
      key, source: r.source, campaign: r.campaign ?? "", acquired_at: r.acquired_at ?? null,
      credits_est: r.credits_est ?? 0, detail: r.detail ?? null,
    });
  }
  const ids = new Map<string, number>();
  const insert = async (recs: Rec[]) => {
    const { data } = await rest<{ id: number; key: string }[]>("contacts?on_conflict=key&select=id,key", {
      method: "POST",
      body: recs,
      prefer: "resolution=merge-duplicates,return=representation",
    });
    for (const d of data) ids.set(d.key, d.id);
  };
  for (const recs of groups.values()) {
    try {
      await insert(recs);
      continue;
    } catch (e) {
      if (!(e instanceof VaultError) || e.status !== 409 || !e.message.includes("apollo_contact_id")) throw e;
    }
    // 409 on contacts_apollo_contact_id_key: some rows' apollo_contact_id already
    // lives on a vault row with a DIFFERENT key (a li:* or apollo:* row from an
    // earlier pull whose contact has since gained an email). PATCH those rows in
    // place — keeping their key and first_* origin columns — and insert the rest.
    const existing = new Map<string, number>(); // apollo_contact_id -> contact id
    const apIds = recs.map((r) => r.apollo_contact_id).filter((x): x is string => typeof x === "string" && x.length > 0);
    for (let i = 0; i < apIds.length; i += 100) {
      const { data } = await rest<{ id: number; apollo_contact_id: string }[]>(
        `contacts?apollo_contact_id=in.(${apIds.slice(i, i + 100).join(",")})&select=id,apollo_contact_id`,
      );
      for (const d of data) existing.set(d.apollo_contact_id, d.id);
    }
    const clashes = recs.filter((r) => typeof r.apollo_contact_id === "string" && existing.has(r.apollo_contact_id));
    for (const r of clashes) {
      const { key, first_source: _s, first_campaign: _c, first_seen: _f, apollo_contact_id: apId, ...patch } = r;
      if (Object.keys(patch).length) {
        await rest(`contacts?apollo_contact_id=eq.${encodeURIComponent(String(apId))}`, {
          method: "PATCH",
          body: patch,
          prefer: "return=minimal",
        });
      }
      ids.set(String(key), existing.get(String(apId))!);
    }
    const rest_ = recs.filter((r) => !(typeof r.apollo_contact_id === "string" && existing.has(r.apollo_contact_id)));
    if (rest_.length) await insert(rest_);
  }
  const srcRows = prov
    .map((p) => ({
      contact_id: ids.get(p.key), source: p.source, campaign: p.campaign,
      acquired_at: p.acquired_at, credits_est: p.credits_est, detail: p.detail,
    }))
    .filter((s) => s.contact_id);
  if (srcRows.length) {
    await rest("contact_sources?on_conflict=contact_id,source,campaign", {
      method: "POST",
      body: srcRows,
      prefer: "resolution=merge-duplicates,return=minimal",
    });
  }
  return { contacts: ids.size, sources: srcRows.length, skipped };
}

// Remove identity-less stub rows from an aborted/superseded pull: only rows
// with NO email and NO linkedin_url (nothing a rep could act on) are touched.
export async function purgeStubs(campaignLike: string): Promise<number> {
  const like = encodeURIComponent(`*${campaignLike.replace(/[,.()"\\*]/g, " ").trim()}*`);
  const { data } = await rest<{ id: number }[]>(
    `contacts?first_campaign=ilike.${like}&linkedin_url=is.null&email=is.null&select=id`,
    { method: "DELETE", prefer: "return=representation" },
  );
  return data.length;
}

// Delete rows whose first_campaign EXACTLY equals the given value (used by the
// one-off msft-enrich-dupes cleanup; exact match so real msft-field rows stay).
export async function purgeExactCampaign(campaign: string): Promise<number> {
  const { data } = await rest<{ id: number }[]>(
    `contacts?first_campaign=eq.${encodeURIComponent(campaign)}&select=id`,
    { method: "DELETE", prefer: "return=representation" },
  );
  return data.length;
}

// Targeted delete of specific contacts by key (li:slug / email / apollo:id).
export async function deleteByKeys(keys: string[]): Promise<number> {
  const list = [...new Set(keys.map((k) => k.trim().toLowerCase()).filter(Boolean))];
  if (!list.length) return 0;
  const enc = list.map((k) => encodeURIComponent(`"${k.replace(/["()\\]/g, "")}"`)).join(",");
  const { data } = await rest<{ id: number }[]>(
    `contacts?key=in.(${enc})&select=id`,
    { method: "DELETE", prefer: "return=representation" },
  );
  return data.length;
}

// Which of these emails do we already own? (pulls/agents call this before spending a credit)
export async function knownEmails(emails: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const keys = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter((e) => e.includes("@")))];
  for (let i = 0; i < keys.length; i += 200) {
    const chunk = keys
      .slice(i, i + 200)
      .map((k) => `"${k.replace(/["()]/g, "")}"`)
      .join(",");
    const { data } = await rest<{ key: string }[]>(`contacts?select=key&key=in.(${encodeURIComponent(chunk)})`);
    for (const d of data) out.add(d.key);
  }
  return out;
}

// Same, by Apollo person id — the one thing a redacted Apollo search result
// does carry, so a pull can skip a person BEFORE paying to reveal them.
export async function knownPersonIds(ids: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const clean = [...new Set(ids.filter((i) => /^[a-f0-9]{24}$/.test(i)))];
  for (let i = 0; i < clean.length; i += 300) {
    const chunk = clean.slice(i, i + 300).join(",");
    const { data } = await rest<{ apollo_person_id: string }[]>(
      `contacts?select=apollo_person_id&apollo_person_id=in.(${chunk})`,
    );
    for (const d of data) out.add(d.apollo_person_id);
  }
  return out;
}

// ---- reading ---------------------------------------------------------------

export type SearchParams = {
  q?: string; title?: string; titles?: string; company?: string; domain?: string; country?: string; state?: string;
  source?: string; campaign?: string; email_status?: string; has_phone?: boolean; has_email?: boolean;
  // Multi-select variants: comma-separated lists (froms is |-separated tokens).
  froms?: string; email_statuses?: string; countries?: string; states?: string; industries?: string; campaigns?: string;
  // "1" → show ONLY the Microsoft field-team pull; otherwise that pull is hidden
  // from every normal view, so MSFT sellers never leak into SDR prospect lists.
  msft?: string;
  limit?: number; offset?: number;
};

export const CONTACT_SELECT =
  "id,email,email_status,unsubscribed,first_name,last_name,title,phone,linkedin_url,city,state,country,company,domain,industry,employees,first_source,first_campaign,first_seen,apollo_source,apollo_created_at";

// Strip the characters PostgREST treats as filter syntax before interpolating.
function esc(v: string) {
  return encodeURIComponent(v.replace(/[,.()"\\*]/g, " ").trim());
}

export function filterQuery(p: SearchParams): string[] {
  const f: string[] = [];
  const orGroups: string[] = [];
  if (p.q) {
    const s = esc(p.q);
    orGroups.push(`or(first_name.ilike.*${s}*,last_name.ilike.*${s}*,email.ilike.*${s}*,company.ilike.*${s}*,title.ilike.*${s}*)`);
  }
  if (p.titles) {
    // Preset title sets: comma-separated keywords, matched as an OR group.
    const parts = p.titles.split(",").map((t) => esc(t)).filter(Boolean);
    if (parts.length) orGroups.push(`or(${parts.map((t) => `title.ilike.*${t}*`).join(",")})`);
  }
  if (p.froms) {
    // Provenance chips: team-upload matches the campaign label, the rest match first_source.
    const conds = p.froms.split("|").map((t) => t.trim()).filter(Boolean).map((t) =>
      t === "team-upload" ? "first_campaign.ilike.*team-upload*" : `first_source.eq.${encodeURIComponent(t)}`);
    if (conds.length) orGroups.push(`or(${conds.join(",")})`);
  }
  if (p.industries) {
    const parts = p.industries.split(",").map((t) => esc(t)).filter(Boolean);
    if (parts.length) orGroups.push(`or(${parts.map((t) => `industry.ilike.*${t}*`).join(",")})`);
  }
  if (p.campaigns) {
    const parts = p.campaigns.split(",").map((t) => esc(t)).filter(Boolean);
    if (parts.length) orGroups.push(`or(${parts.map((t) => `first_campaign.ilike.*${t}*`).join(",")})`);
  }
  if (p.msft === "1") f.push("first_campaign=ilike.*msft-field*");
  else orGroups.push("or(first_campaign.is.null,first_campaign.not.ilike.*msft-field*)");
  // PostgREST: one or-group goes as ?or=, several must nest under ?and=.
  if (orGroups.length === 1) f.push(`or=${orGroups[0].slice(2)}`);
  else if (orGroups.length > 1) f.push(`and=(${orGroups.join(",")})`);
  const inList = (col: string, v?: string) => {
    if (!v) return;
    const parts = v.split(",").map((s) => s.trim()).filter(Boolean)
      .map((s) => encodeURIComponent(`"${s.replace(/["()\\]/g, "")}"`));
    if (parts.length) f.push(`${col}=in.(${parts.join(",")})`);
  };
  inList("country", p.countries);
  inList("state", p.states);
  inList("email_status", p.email_statuses);
  if (p.title) f.push(`title=ilike.*${esc(p.title)}*`);
  if (p.company) f.push(`company=ilike.*${esc(p.company)}*`);
  if (p.domain) f.push(`domain=ilike.*${esc(p.domain)}*`);
  if (p.country) f.push(`country=eq.${encodeURIComponent(p.country)}`);
  if (p.state) f.push(`state=eq.${encodeURIComponent(p.state)}`);
  if (p.source) f.push(`first_source=eq.${encodeURIComponent(p.source)}`);
  if (p.campaign) f.push(`first_campaign=ilike.*${esc(p.campaign)}*`);
  if (p.email_status) f.push(`email_status=eq.${encodeURIComponent(p.email_status)}`);
  if (p.has_phone) f.push("phone=not.is.null");
  if (p.has_email) f.push("email=not.is.null");
  return f;
}

export async function searchContacts(p: SearchParams) {
  const limit = Math.min(Math.max(p.limit ?? 50, 1), 1000);
  const offset = Math.max(p.offset ?? 0, 0);
  const qs = [
    `select=${CONTACT_SELECT}`,
    ...filterQuery(p),
    "order=first_seen.desc.nullslast,id.desc",
    `limit=${limit}`,
    `offset=${offset}`,
  ].join("&");
  // count=exact: estimated counts go badly stale after bulk loads (reported
  // 473 where the true count was 4,776), and recruiters size sends off this.
  const { data, count } = await rest<Record<string, unknown>[]>(`contacts?${qs}`, { prefer: "count=exact" });
  return { rows: data, total: count, limit, offset };
}

export async function stats() {
  // vault_stats is queried in two slices so Postgres can prune the aggregates
  // each request doesn't ask for: count(distinct domain) is the slow one and
  // gets its own statement-timeout budget (and may be skipped rather than
  // failing the whole stats call — at 500K+ rows it can exceed the timeout).
  const [s, companies, bySource, byCountry] = await Promise.all([
    rest<Record<string, number>[]>("vault_stats?select=total,with_email,verified,with_phone,unsubscribed"),
    rest<{ companies: number }[]>("vault_stats?select=companies").catch(() => null),
    rest<Record<string, unknown>[]>("vault_by_source?select=*"),
    rest<{ country: string; n: number }[]>("vault_by_country?select=*&limit=100"),
  ]);
  const totals = s.data[0] ? { ...s.data[0], companies: companies?.data[0]?.companies ?? null } : null;
  return { totals, by_source: bySource.data, by_country: byCountry.data };
}
