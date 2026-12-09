// Burn map + domain health layer (campaign engine rebuild part A, owner GO
// 2026-12-08). Found 2026-12-08: of 775 campaign "replies" since Nov 1, 607
// were NDRs and ~75% of those were "rejected as spam" — a fleet-wide sender
// reputation problem that produced ZERO interested leads. This module makes
// that visible and keeps it visible:
//
//  1. syncBurnMap(): incremental pull of every reply event on active/recent
//     campaigns -> classify the reply body (spam reject / connection refused /
//     invalid address / OOO / human) -> attribute to the SENDING mailbox via
//     message history -> reject_events. One Smartlead history call per event,
//     ever: the (campaign, lead, reply_time) key dedupes across runs, and a
//     time budget keeps each run short (the next run continues).
//  2. Aggregates per sending domain (last 30 days) -> domain_health.
//  3. Auto-state: a domain collecting spam rejects is moved to RESTING with
//     an alert + owner email; after a quiet recovery window it returns to
//     ACTIVE. Manual overrides (auto=0) are never touched.
import { getDb, getSetting } from "./db";
import {
  campaignLeadIds,
  campaignStatisticsPage,
  leadMessageHistory,
  listCampaignsWithMeta,
} from "./smartlead";
import { setMaxEmailsPerDay } from "./smartlead";
import { recordAlerts, type AlertCandidate } from "./scoring";

// --- NDR classification (same rules the 2026-12-08 audit used) --------------
const SPAM_RE =
  /suspects your message is spam|classified as spam|appears to be spam|rejected.*spam|spam.*rejected|blocked by Block|blocklist|blacklist|spamhaus|barracuda|5\.7\.1|550 5\.7/i;
const INVALID_RE =
  /address(n't| not)? (be )?found|user unknown|does not exist|wasn't found at|recipient unknown|no such user|invalid recipient|couldn.?t be found|5\.1\.1|5\.1\.0/i;
const CONN_RE =
  /connection to the remote server|refused to accept a connection|didn't respond|DNS|delayed|deferred|time.?out|try resending/i;
const OOO_RE =
  /out of (the )?office|annual leave|vacation|maternity|sick leave|holiday|returning|limited access to email/i;
const TAGS_RE = /<[^>]+>/g;

export type RejectKind = "spam_reject" | "conn_refused" | "invalid_address" | "ooo" | "human_or_other";

export function classifyReply(htmlBody: string): RejectKind {
  const txt = htmlBody.replace(TAGS_RE, " ").replace(/\s+/g, " ");
  if (SPAM_RE.test(txt)) return "spam_reject";
  if (INVALID_RE.test(txt)) return "invalid_address";
  if (CONN_RE.test(txt)) return "conn_refused";
  if (OOO_RE.test(txt)) return "ooo";
  return "human_or_other";
}

// Tunables (settings keys so they can be adjusted without a deploy).
function intSetting(key: string, dflt: number): number {
  const v = Number(getSetting(key) ?? "");
  return Number.isFinite(v) && v > 0 ? v : dflt;
}
const WINDOW_DAYS = 30; // aggregation window
const LOOKBACK_DAYS = 35; // events pulled from Smartlead
// Spam rejects in the window that flip a domain to RESTING. Scale context:
// the Nov burn averaged ~15 spam rejects/domain — 5 is an early tripwire.
const restThreshold = () => intSetting("burnmap_rest_threshold", 5);
// Days with ZERO new spam rejects before an auto-rested domain reactivates.
const recoveryDays = () => intSetting("burnmap_recovery_days", 21);

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

// --- 1. Incremental event pull ----------------------------------------------
export async function syncBurnMap(budgetMs = 240_000): Promise<string> {
  const db = getDb();
  const started = Date.now();
  const cutoff = isoDaysAgo(LOOKBACK_DAYS);

  const known = db.prepare(
    "SELECT 1 FROM reject_events WHERE campaign_id = ? AND lead_email = ? AND reply_time = ?",
  );
  const insert = db.prepare(
    `INSERT OR IGNORE INTO reject_events
     (campaign_id, campaign_name, lead_email, reply_time, sender_email, sender_domain, kind)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );

  let campaignsSeen = 0;
  let newEvents = 0;
  let outOfBudget = false;

  const campaigns = (await listCampaignsWithMeta()).filter(
    (c) => c.status === "ACTIVE" || c.createdAt >= isoDaysAgo(60),
  );
  // Rotate the starting point per run: with a fixed order, the time budget
  // always expired before the tail campaigns were reached (observed stuck at
  // 44/54 on backfill), so their events would never be classified.
  if (campaigns.length > 1) {
    const shift = Math.floor(Date.now() / 60_000) % campaigns.length;
    campaigns.push(...campaigns.splice(0, shift));
  }

  for (const c of campaigns) {
    if (Date.now() - started > budgetMs) {
      outOfBudget = true;
      break;
    }
    campaignsSeen++;
    // a) reply events in the lookback window that we have not classified yet
    const fresh = new Map<string, string>(); // leadEmail -> replyTime
    for (let offset = 0; offset < 100_000; offset += 100) {
      const rows = await campaignStatisticsPage(c.id, offset);
      for (const r of rows) {
        if (!r.replyTime || r.replyTime < cutoff || !r.leadEmail) continue;
        if (!known.get(c.id, r.leadEmail, r.replyTime)) fresh.set(r.leadEmail, r.replyTime);
      }
      if (rows.length < 100) break;
      await new Promise((res) => setTimeout(res, 250));
    }
    if (fresh.size === 0) continue;

    // b) lead ids for exactly those leads, then history -> sender + verdict
    const ids = await campaignLeadIds(c.id, new Set(fresh.keys()));
    for (const [email, replyTime] of fresh) {
      if (Date.now() - started > budgetMs) {
        outOfBudget = true;
        break;
      }
      const lid = ids.get(email);
      if (!lid) continue;
      try {
        const h = await leadMessageHistory(c.id, lid);
        if (!h) continue;
        const kind = classifyReply(h.lastReplyBody);
        const dom = h.senderEmail.includes("@") ? h.senderEmail.split("@")[1] : "";
        insert.run(c.id, c.name, email, replyTime, h.senderEmail || null, dom || null, kind);
        newEvents++;
      } catch {
        // transient — picked up on the next run (event stays unclassified)
      }
      await new Promise((res) => setTimeout(res, 250));
    }
    if (outOfBudget) break;
  }

  const stateMsg = refreshDomainHealth();
  const wakeMsg = await processWakes();
  const msg =
    `${newEvents} new reply event(s) classified across ${campaignsSeen}/${campaigns.length} campaigns` +
    (outOfBudget ? " (budget hit — continues next sync)" : "") +
    `; ${stateMsg}; ${wakeMsg}`;
  db.prepare(
    "INSERT INTO sync_log (kind, ok, detail, finished_at) VALUES ('burnmap', 1, ?, datetime('now'))",
  ).run(msg);
  return msg;
}

// --- 2+3. Aggregates and state machine ---------------------------------------
export function refreshDomainHealth(): string {
  const db = getDb();
  const since = isoDaysAgo(WINDOW_DAYS);

  // Every domain in the fleet roster gets a row; reject-only domains too.
  db.prepare(
    `INSERT OR IGNORE INTO domain_health (domain, state, state_set_at, updated_at)
     SELECT DISTINCT domain, 'active', datetime('now'), datetime('now') FROM senders WHERE domain != ''`,
  ).run();
  db.prepare(
    `INSERT OR IGNORE INTO domain_health (domain, state, state_set_at, updated_at)
     SELECT DISTINCT sender_domain, 'active', datetime('now'), datetime('now')
     FROM reject_events WHERE sender_domain IS NOT NULL AND sender_domain != ''`,
  ).run();

  const agg = db
    .prepare(
      `SELECT sender_domain AS domain,
         SUM(CASE WHEN kind = 'spam_reject' THEN 1 ELSE 0 END) AS spam,
         SUM(CASE WHEN kind = 'conn_refused' THEN 1 ELSE 0 END) AS conn,
         SUM(CASE WHEN kind IN ('spam_reject','conn_refused','invalid_address') THEN 1 ELSE 0 END) AS rejects,
         SUM(CASE WHEN kind = 'human_or_other' THEN 1 ELSE 0 END) AS human,
         COUNT(*) AS events,
         MAX(CASE WHEN kind IN ('spam_reject','conn_refused') THEN reply_time END) AS last_reject
       FROM reject_events
       WHERE reply_time >= ? AND sender_domain IS NOT NULL AND sender_domain != ''
       GROUP BY sender_domain`,
    )
    .all(since) as {
    domain: string;
    spam: number;
    conn: number;
    rejects: number;
    human: number;
    events: number;
    last_reject: string | null;
  }[];
  const byDomain = new Map(agg.map((a) => [a.domain, a]));

  const rows = db
    .prepare("SELECT domain, state, auto, state_set_at FROM domain_health")
    .all() as { domain: string; state: string; auto: number; state_set_at: string | null }[];

  const update = db.prepare(
    `UPDATE domain_health SET
       spam_rejects_30d = ?, conn_rejects_30d = ?, events_30d = ?, human_replies_30d = ?,
       last_reject_at = COALESCE(?, last_reject_at), updated_at = datetime('now')
     WHERE domain = ?`,
  );
  const setState = db.prepare(
    `UPDATE domain_health SET state = ?, auto = 1, state_reason = ?, state_set_at = datetime('now')
     WHERE domain = ?`,
  );

  const threshold = restThreshold();
  const recovery = recoveryDays();
  const alerts: AlertCandidate[] = [];
  const newlyRested: { domain: string; spam: number; conn: number }[] = [];
  let reactivated = 0;

  for (const r of rows) {
    const a = byDomain.get(r.domain);
    update.run(a?.spam ?? 0, a?.conn ?? 0, a?.events ?? 0, a?.human ?? 0, a?.last_reject ?? null, r.domain);
    if (!r.auto) continue; // manual override wins

    const spam = a?.spam ?? 0;
    if (r.state === "active" && spam >= threshold) {
      const reason = `${spam} spam rejection(s) in the last ${WINDOW_DAYS} days (threshold ${threshold})`;
      setState.run("resting", reason, r.domain);
      newlyRested.push({ domain: r.domain, spam, conn: a?.conn ?? 0 });
      alerts.push({
        target: r.domain,
        target_type: "domain",
        rule: "domain-burned",
        severity: "critical",
        message: `${r.domain}: moved to RESTING — ${reason}. Receiving servers are rejecting its mail as spam; keep campaigns off this domain until it recovers (warmup only).`,
      });
    } else if (r.state === "resting") {
      // Reactivate only after a full quiet window: no spam rejects at all in
      // the recovery period AND the rest has lasted at least that long.
      const restedLongEnough =
        !r.state_set_at || r.state_set_at <= isoDaysAgo(recovery).slice(0, 19).replace("T", " ");
      const recentSpam = db
        .prepare(
          `SELECT COUNT(*) AS n FROM reject_events
           WHERE sender_domain = ? AND kind = 'spam_reject' AND reply_time >= ?`,
        )
        .get(r.domain, isoDaysAgo(recovery)) as { n: number };
      if (restedLongEnough && recentSpam.n === 0) {
        setState.run("active", `no spam rejections for ${recovery} days — recovered`, r.domain);
        reactivated++;
        alerts.push({
          target: r.domain,
          target_type: "domain",
          rule: "domain-recovered",
          severity: "warn",
          message: `${r.domain}: no spam rejections for ${recovery} days — back to ACTIVE. Reintroduce volume gradually.`,
        });
      }
    }
  }

  recordAlerts(alerts);
  if (newlyRested.length > 0) void emailBurnAlert(newlyRested);
  return `${rows.length} domains scored, ${newlyRested.length} newly resting, ${reactivated} reactivated`;
}

// --- Auto-wake (owner GO 2026-12-08) -----------------------------------------
// Boxes paused by a burn (paused_boxes, restored_at NULL) wake automatically
// once their domain is genuinely healthy again: state ACTIVE and no longer
// connection-refused-heavy (conn pattern recovers by aging out of the 30-day
// window while the box sends nothing). Re-entry is gentle — half the old
// standard cap — so a recovered domain is not immediately re-burned; raise
// caps later via the allocator once it holds.
const WAKE_CAP_MAX = 15;
const WAKE_CAP_MIN = 5;

export async function processWakes(): Promise<string> {
  const db = getDb();
  const waiting = db
    .prepare(
      `SELECT pb.email, pb.domain, pb.smartlead_id, pb.prev_cap
       FROM paused_boxes pb JOIN domain_health dh ON dh.domain = pb.domain
       WHERE pb.restored_at IS NULL AND dh.state = 'active' AND dh.conn_rejects_30d < 5`,
    )
    .all() as { email: string; domain: string; smartlead_id: string | null; prev_cap: number }[];
  if (waiting.length === 0) return "no boxes to wake";

  const mark = db.prepare(
    "UPDATE paused_boxes SET restored_at = datetime('now'), restored_cap = ? WHERE email = ?",
  );
  const syncSender = db.prepare("UPDATE senders SET daily_limit = ? WHERE email = ?");
  const wokeByDomain = new Map<string, number>();
  let failed = 0;
  for (const b of waiting) {
    if (!b.smartlead_id) {
      failed++;
      continue;
    }
    const cap = Math.max(WAKE_CAP_MIN, Math.min(b.prev_cap, WAKE_CAP_MAX));
    try {
      await setMaxEmailsPerDay(b.smartlead_id, cap);
      mark.run(cap, b.email);
      syncSender.run(cap, b.email);
      wokeByDomain.set(b.domain, (wokeByDomain.get(b.domain) ?? 0) + 1);
    } catch {
      failed++; // transient — retried next sync (restored_at stays NULL)
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  const alerts: AlertCandidate[] = [...wokeByDomain.entries()].map(([domain, n]) => ({
    target: domain,
    target_type: "domain",
    rule: "domain-woken",
    severity: "warn",
    message: `${domain}: recovered — ${n} paused box(es) automatically restored at ${WAKE_CAP_MAX}/day (gentle re-entry; raise caps via the allocator once it holds).`,
  }));
  recordAlerts(alerts);
  const woke = [...wokeByDomain.values()].reduce((a, b) => a + b, 0);
  return `${woke} box(es) woken on ${wokeByDomain.size} domain(s)${failed ? `, ${failed} retry next sync` : ""}`;
}

// Owner email on new burns — same Resend plumbing the federal agent uses.
async function emailBurnAlert(domains: { domain: string; spam: number; conn: number }[]): Promise<void> {
  try {
    const key = process.env.RESEND_API_KEY;
    if (!key) return;
    const to = (getSetting("burnmap_email_to") || "kartheek@vitoshainc.com,ajay@vitoshainc.com")
      .split(/[,;\s]+/)
      .filter(Boolean);
    const list = domains
      .map((d) => `<li><b>${d.domain}</b> — ${d.spam} spam rejection(s), ${d.conn} connection refusal(s) in 30 days</li>`)
      .join("");
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: process.env.FEDERAL_EMAIL_FROM || "MailPulse <no-reply@vitosha-inc.com>",
        to,
        subject: `🔥 ${domains.length} sending domain(s) moved to RESTING (spam rejections)`,
        html:
          `<div style="font-family:Arial,sans-serif;font-size:14px;color:#0f172a">` +
          `<p>The burn map moved these domains to RESTING — receiving servers are rejecting their mail as spam:</p>` +
          `<ul>${list}</ul>` +
          `<p>Campaign sends should stay off these domains until they recover (MailPulse reactivates them automatically after a quiet window). Details on the Fleet page → Domain health.</p>` +
          `<p style="color:#64748b;font-size:12px">— MailPulse · burn map</p></div>`,
      }),
    });
  } catch {
    // alert email is best-effort; the alert row is already stored
  }
}

// --- Read model for the UI ----------------------------------------------------
export function domainHealthView() {
  const db = getDb();
  return db
    .prepare(
      `SELECT dh.*,
         (SELECT COUNT(*) FROM senders s WHERE s.domain = dh.domain) AS mailboxes,
         (SELECT COUNT(DISTINCT campaign_id) FROM reject_events re
           WHERE re.sender_domain = dh.domain AND re.kind = 'spam_reject'
             AND re.reply_time >= datetime('now', '-30 days')) AS burned_campaigns
       FROM domain_health dh
       ORDER BY dh.spam_rejects_30d DESC, dh.domain`,
    )
    .all();
}
