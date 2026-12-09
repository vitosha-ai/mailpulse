import { getSetting } from "./db";

// Smartlead API client. Docs: https://api.smartlead.ai
// Auth: api_key query parameter. Rate limit is tight (~10 req / 2 s) — we
// only make a handful of paged list calls, well within it.
const BASE = "https://server.smartlead.ai/api/v1";

export class SmartleadError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function apiKey(): string {
  const key = getSetting("smartlead_api_key");
  if (!key) throw new SmartleadError(0, "Smartlead API key not configured (Settings page).");
  return key;
}

async function call<T>(
  path: string,
  params: Record<string, string> = {},
  body?: unknown,
  attempt = 0,
): Promise<T> {
  const qs = new URLSearchParams({ ...params, api_key: apiKey() });
  const method = body === undefined ? "GET" : "POST";
  const res = await fetch(`${BASE}${path}?${qs}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 429 && attempt < 4) {
    await new Promise((r) => setTimeout(r, 2500 * (attempt + 1)));
    return call<T>(path, params, body, attempt + 1);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new SmartleadError(res.status, `Smartlead ${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

// Sets the campaign sending limit. 0 = effectively paused (verified live:
// this is how the Spamhaus-domain senders were stopped).
export async function setMaxEmailsPerDay(accountId: string, maxPerDay: number) {
  return call(`/email-accounts/${accountId}`, {}, { max_email_per_day: maxPerDay });
}

export type SmartleadCampaign = { id: string; name: string | null; status: string | null };

export async function listCampaigns(): Promise<SmartleadCampaign[]> {
  const data = await call<unknown>("/campaigns");
  const items = (Array.isArray(data) ? data : ((data as Record<string, unknown>).data ?? [])) as Record<
    string,
    unknown
  >[];
  return items
    .filter((c) => c.id != null)
    .map((c) => ({
      id: String(c.id),
      name: c.name != null ? String(c.name) : null,
      status: c.status != null ? String(c.status) : null,
    }));
}

// Emails of the sender accounts attached to a campaign.
export async function campaignAccountEmails(campaignId: string): Promise<string[]> {
  const data = await call<unknown>(`/campaigns/${campaignId}/email-accounts`);
  const items = (Array.isArray(data) ? data : ((data as Record<string, unknown>).data ?? [])) as Record<
    string,
    unknown
  >[];
  return items
    .map((a) => String(a.from_email ?? a.email ?? "").toLowerCase())
    .filter((e) => e.includes("@"));
}

// --- Burn-map support (2026-12-08): reply events, lead ids, message history ---

export type CampaignMeta = { id: string; name: string | null; status: string | null; createdAt: string };

export async function listCampaignsWithMeta(): Promise<CampaignMeta[]> {
  const data = await call<unknown>("/campaigns");
  const items = (Array.isArray(data) ? data : ((data as Record<string, unknown>).data ?? [])) as Record<
    string,
    unknown
  >[];
  return items
    .filter((c) => c.id != null)
    .map((c) => ({
      id: String(c.id),
      name: c.name != null ? String(c.name) : null,
      status: c.status != null ? String(c.status) : null,
      createdAt: String(c.created_at ?? ""),
    }));
}

export type StatRow = { leadEmail: string; replyTime: string; leadCategory: string | null };

// One page of per-email statistics. Only reply-carrying fields are kept.
export async function campaignStatisticsPage(
  campaignId: string,
  offset: number,
  limit = 100,
): Promise<StatRow[]> {
  const data = await call<{ data?: Record<string, unknown>[] }>(`/campaigns/${campaignId}/statistics`, {
    offset: String(offset),
    limit: String(limit),
  });
  return (data.data ?? []).map((r) => ({
    leadEmail: String(r.lead_email ?? "").toLowerCase(),
    replyTime: r.reply_time != null ? String(r.reply_time) : "",
    leadCategory: r.lead_category != null ? String(r.lead_category) : null,
  }));
}

// email -> Smartlead lead id, for the leads we care about in one campaign.
export async function campaignLeadIds(
  campaignId: string,
  wantedEmails: Set<string>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let offset = 0; offset < 100_000; offset += 100) {
    const data = await call<{ data?: { lead?: Record<string, unknown> }[] }>(
      `/campaigns/${campaignId}/leads`,
      { offset: String(offset), limit: "100" },
    );
    const rows = data.data ?? [];
    for (const r of rows) {
      const em = String(r.lead?.email ?? "").toLowerCase();
      if (em && wantedEmails.has(em) && r.lead?.id != null) out.set(em, String(r.lead.id));
    }
    if (rows.length < 100) break;
    if (out.size >= wantedEmails.size) break;
    await new Promise((res) => setTimeout(res, 250)); // rate limit
  }
  return out;
}

export type LeadHistory = { senderEmail: string; lastReplyBody: string };

export async function leadMessageHistory(
  campaignId: string,
  leadId: string,
): Promise<LeadHistory | null> {
  const data = await call<{ history?: Record<string, unknown>[] }>(
    `/campaigns/${campaignId}/leads/${leadId}/message-history`,
  );
  const hist = data.history ?? [];
  const sent = hist.find((m) => String(m.type ?? "").toUpperCase() === "SENT" && m.from);
  const replies = hist.filter((m) => String(m.type ?? "").toUpperCase() === "REPLY");
  if (replies.length === 0) return null;
  return {
    senderEmail: String(sent?.from ?? "").toLowerCase(),
    lastReplyBody: String(replies[replies.length - 1].email_body ?? ""),
  };
}

export type SmartleadAccount = {
  id: string | number;
  email: string;
  status: string | null;
  messagePerDay: number | null;
  warmupStatus: string | null;
  warmupReputation: number | null; // 0-100
  smtpOk: boolean | null;
  imapOk: boolean | null;
};

// Response shapes vary between Smartlead docs versions — normalize tolerantly.
function normalize(raw: Record<string, unknown>): SmartleadAccount | null {
  const email = String(raw.from_email ?? raw.email ?? "").toLowerCase();
  if (!email.includes("@")) return null;
  const warmup = (raw.warmup_details ?? {}) as Record<string, unknown>;
  const repRaw = warmup.warmup_reputation ?? raw.warmup_reputation;
  // Reputation may arrive as "98%" or 98.
  const rep =
    typeof repRaw === "number" ? repRaw : parseFloat(String(repRaw ?? "").replace("%", "")) || null;
  const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : v == null ? null : !!v);
  return {
    id: (raw.id ?? raw.email_account_id ?? "") as string | number,
    email,
    status: raw.status != null ? String(raw.status) : null,
    messagePerDay:
      typeof raw.message_per_day === "number" ? raw.message_per_day : null,
    warmupStatus: warmup.status != null ? String(warmup.status) : null,
    warmupReputation: rep,
    smtpOk: bool(raw.is_smtp_success ?? raw.smtp_success),
    imapOk: bool(raw.is_imap_success ?? raw.imap_success),
  };
}

export async function listAllAccounts(): Promise<SmartleadAccount[]> {
  const all: SmartleadAccount[] = [];
  for (let offset = 0; offset < 10_000; offset += 100) {
    const data = await call<unknown>("/email-accounts/", {
      offset: String(offset),
      limit: "100",
    });
    const items = Array.isArray(data)
      ? data
      : ((data as Record<string, unknown>).email_accounts ??
          (data as Record<string, unknown>).data ??
          []);
    const list = (items as Record<string, unknown>[]).map(normalize).filter(Boolean) as SmartleadAccount[];
    all.push(...list);
    if (list.length < 100) break;
    // Stay under Smartlead's ~10 req / 2 s limit.
    await new Promise((r) => setTimeout(r, 300));
  }
  return all;
}
