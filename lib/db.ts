import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";

// Single local SQLite file. All state lives here so the app has no external
// database dependency.
const DATA_DIR = path.join(process.cwd(), "data");

let db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (db) return db;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  applyIncomingIfPresent();
  db = new Database(path.join(DATA_DIR, "mailpulse.db"));
  db.pragma("journal_mode = WAL");
  migrate(db);
  return db;
}

// Host migration: if an uploaded database is waiting (data/incoming.db), make
// it the live database before opening. Runs before any connection is held.
function applyIncomingIfPresent() {
  const incoming = path.join(DATA_DIR, "incoming.db");
  if (!fs.existsSync(incoming)) return;
  const main = path.join(DATA_DIR, "mailpulse.db");
  try {
    for (const suffix of ["", "-wal", "-shm"]) {
      const f = main + suffix;
      if (fs.existsSync(f)) fs.rmSync(f);
    }
    fs.renameSync(incoming, main);
    console.log("[db] applied incoming.db as the live database");
  } catch (e) {
    console.error("[db] failed to apply incoming.db:", e instanceof Error ? e.message : e);
  }
}

function migrate(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS senders (
      email TEXT PRIMARY KEY,
      domain TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'other', -- maildoso | google | microsoft | other
      instantly_status INTEGER,               -- 1 active, 2 paused, 3 maintenance, <0 errors
      warmup_status INTEGER,                  -- 1 active, 0 paused, <0 banned/suspended
      warmup_score REAL,                      -- Instantly stat_warmup_score / health_score (0-100)
      daily_limit INTEGER,
      saleshandy_id TEXT,
      saleshandy_status TEXT,
      bounce_rate REAL,
      sh_setup_score REAL,
      sh_inbox_score REAL,
      combined_score REAL,
      health_status TEXT NOT NULL DEFAULT 'unknown', -- green | yellow | red | unknown
      first_seen TEXT NOT NULL DEFAULT (datetime('now')),
      last_synced TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_senders_domain ON senders(domain);

    -- Daily per-sender warmup numbers from Instantly (the trend source).
    CREATE TABLE IF NOT EXISTS warmup_daily (
      email TEXT NOT NULL,
      date TEXT NOT NULL,
      sent INTEGER NOT NULL DEFAULT 0,
      landed_inbox INTEGER NOT NULL DEFAULT 0,
      landed_spam INTEGER NOT NULL DEFAULT 0,
      received INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (email, date)
    );

    -- One row per sender per sync day: the combined score history.
    CREATE TABLE IF NOT EXISTS score_history (
      email TEXT NOT NULL,
      date TEXT NOT NULL,
      combined_score REAL,
      warmup_score REAL,
      bounce_rate REAL,
      health_status TEXT,
      PRIMARY KEY (email, date)
    );

    CREATE TABLE IF NOT EXISTS domain_checks (
      domain TEXT PRIMARY KEY,
      checked_at TEXT,
      mx_ok INTEGER,
      mx_provider TEXT,
      spf_ok INTEGER,
      spf_record TEXT,
      dkim_ok INTEGER,
      dkim_selector TEXT,
      dmarc_ok INTEGER,
      dmarc_record TEXT,
      blocklists TEXT -- JSON: [{list, listed, code, error}]
    );

    CREATE TABLE IF NOT EXISTS placement_tests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      instantly_test_id TEXT,
      name TEXT,
      status TEXT NOT NULL DEFAULT 'created', -- created | running | done | error
      emails TEXT NOT NULL,                   -- JSON array of sender emails in this batch
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT,
      raw_results TEXT                        -- JSON from Instantly analytics
    );

    -- Per-sender verdicts extracted from placement test results.
    CREATE TABLE IF NOT EXISTS placement_results (
      email TEXT NOT NULL,
      test_id INTEGER NOT NULL,
      tested_at TEXT NOT NULL,
      google_verdict TEXT,    -- inbox | spam | missing | unknown
      microsoft_verdict TEXT,
      inbox_rate REAL,        -- overall % across seed providers
      PRIMARY KEY (email, test_id)
    );

    CREATE TABLE IF NOT EXISTS alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target TEXT NOT NULL,          -- sender email or domain
      target_type TEXT NOT NULL,     -- sender | domain
      rule TEXT NOT NULL,            -- machine name of the rule that fired
      severity TEXT NOT NULL,        -- warn | critical
      message TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_alerts_open ON alerts(resolved_at) WHERE resolved_at IS NULL;

    CREATE TABLE IF NOT EXISTS inbox_messages (
      uid INTEGER PRIMARY KEY,          -- surrogate id (IMAP uid for maildoso; offset-based for api sources)
      source TEXT NOT NULL DEFAULT 'maildoso', -- maildoso | google | microsoft
      ext_id TEXT,                      -- provider message id (IMAP uid / Gmail id / Graph id)
      message_id TEXT,
      from_email TEXT,
      from_name TEXT,
      to_email TEXT,                    -- which of our senders it replied to
      subject TEXT,
      preview TEXT,                     -- first ~300 chars of body text
      body TEXT,                        -- full plain-text body
      received_at TEXT,
      category TEXT,                    -- interested | out-of-office | unsubscribe | auto-reply | other
      is_warmup INTEGER NOT NULL DEFAULT 0,
      seen INTEGER NOT NULL DEFAULT 0,
      flagged INTEGER NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      fetched_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_inbox_received ON inbox_messages(received_at DESC);
    CREATE INDEX IF NOT EXISTS idx_inbox_category ON inbox_messages(category);

    -- User-created tags (the palette) and which messages carry them.
    CREATE TABLE IF NOT EXISTS inbox_tags (
      name TEXT PRIMARY KEY,
      color TEXT NOT NULL DEFAULT 'slate',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS inbox_message_tags (
      uid INTEGER NOT NULL,
      tag TEXT NOT NULL,
      PRIMARY KEY (uid, tag)
    );
    CREATE INDEX IF NOT EXISTS idx_msgtags_tag ON inbox_message_tags(tag);

    CREATE TABLE IF NOT EXISTS sync_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at TEXT,
      kind TEXT NOT NULL,   -- instantly | saleshandy | smartlead | domains | placement | full
      ok INTEGER,
      detail TEXT
    );

    -- Outbound research queue, written nightly by the Vitosha research agent
    -- (a separate Python process sharing this database file). One row = one
    -- contact at one triggered account, with a pre-drafted 4-email sequence.
    -- The agent researches + drafts only; every send is a human action here.
    CREATE TABLE IF NOT EXISTS research_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queued_date TEXT NOT NULL,            -- ISO date the agent produced the row
      first_name TEXT, last_name TEXT, title TEXT, verified_email TEXT, linkedin TEXT,
      company TEXT, trigger_type TEXT, trigger_detail TEXT, trigger_date TEXT, source_url TEXT,
      bucket TEXT, detected_stack TEXT, pillar TEXT, proof_point TEXT,
      subject TEXT, email_1 TEXT, followup_day_3 TEXT, followup_day_8 TEXT, breakup_day_15 TEXT,
      confidence TEXT,                      -- High | Medium | Low
      status TEXT NOT NULL DEFAULT 'Pending', -- Pending|Verified|Edited|Sent|Rejected|Skipped
      rep_notes TEXT,
      size TEXT,                            -- company headcount
      researched_at TEXT,                   -- when the agent produced the row
      fit_reason TEXT,                      -- technology / pillar / ICP justification
      research_trail TEXT,                  -- step-by-step provenance
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(queued_date, verified_email, trigger_detail)
    );
    CREATE INDEX IF NOT EXISTS idx_rq_date ON research_queue(queued_date DESC);
    CREATE INDEX IF NOT EXISTS idx_rq_status ON research_queue(status);

    -- One row per agent run: what that run consumed (Apollo credits, Claude
    -- tokens, Apify runs) and the estimated $ cost. Written by the agent via
    -- /api/outbound/ingest; the Outbound page aggregates day/week/month.
    CREATE TABLE IF NOT EXISTS agent_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_date TEXT NOT NULL,
      apollo_enrichments INTEGER DEFAULT 0,
      apollo_reveals INTEGER DEFAULT 0,
      apollo_credits INTEGER DEFAULT 0,
      apollo_cost_usd REAL DEFAULT 0,
      anthropic_calls INTEGER DEFAULT 0,
      anthropic_input_tokens INTEGER DEFAULT 0,
      anthropic_output_tokens INTEGER DEFAULT 0,
      anthropic_cost_usd REAL DEFAULT 0,
      apify_runs INTEGER DEFAULT 0,
      apify_cost_usd REAL DEFAULT 0,
      brightdata_records INTEGER DEFAULT 0,
      brightdata_cost_usd REAL DEFAULT 0,
      total_cost_usd REAL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_usage_date ON agent_usage(run_date DESC);

    -- SDR accounts for the staffing call portal (/calls). Admins (the main
    -- password holders) invite an SDR by name; the server generates an access
    -- code, stores only its SHA-256, and shows the code once. The code opens
    -- ONLY the SDR portal — never the rest of the app — and the portal serves
    -- a server-side-limited field set (no scores, reasons, or agent mechanics).
    -- Admin identities (RBAC layer above the shared password gate).
    -- role: 'super' (Kartheek) can manage admins and cannot be revoked or
    -- re-keyed by anyone but themselves; 'admin' (Ajay) manages SDRs and
    -- assignment. Personal access keys are emailed only; only hashes stored.
    CREATE TABLE IF NOT EXISTS admin_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL DEFAULT 'admin',
      code_hash TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- SDR login audit trail: every successful portal login with IP + coarse
    -- geo. Drives the new-location / shared-access alerts emailed to admins.
    CREATE TABLE IF NOT EXISTS sdr_logins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sdr_id INTEGER NOT NULL,
      ip TEXT NOT NULL,
      city TEXT,
      country TEXT,
      user_agent TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_sdr_logins ON sdr_logins(sdr_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS sdr_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL UNIQUE,
      code_hash TEXT NOT NULL UNIQUE,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Fix 2026-08-26 (race condition): agents request a phone reveal early in
    -- their run but only publish rows to MailPulse in one batch at the END
    -- of the run. Apollo often answers within seconds — well before the row
    -- exists — so a direct UPDATE-by-person-id matched zero rows and the
    -- number was silently lost, with no retry. This durable, indexed table
    -- lets /api/outbound/ingest backfill direct_phone at INSERT time for
    -- numbers that arrived first (webhook still does the fast-path UPDATE
    -- for numbers that arrive after the row already exists).
    CREATE TABLE IF NOT EXISTS phone_lookup (
      person_id TEXT PRIMARY KEY,
      phone TEXT NOT NULL,
      received_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Learning log: a readable feed of what each agent did (kind='auto',
    -- one digest per nightly run) and what it has learned (kind='learned',
    -- written only when the user approves an improvement in a review).
    CREATE TABLE IF NOT EXISTS learning_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      market TEXT NOT NULL DEFAULT 'us',
      kind TEXT NOT NULL DEFAULT 'auto',
      entry TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_learning_date ON learning_log(date DESC);

    -- Reply intelligence: every campaign reply, classified (OOO miner). The
    -- miner (mailbox-allocator/ooo_miner.py) pulls reply bodies from Smartlead,
    -- classifies them with Claude, extracts the gold hidden in OOO auto-replies
    -- (alternate contact + return date), and posts rows here via
    -- /api/replies/ingest. Idempotent on (lead_email, replied_at).
    CREATE TABLE IF NOT EXISTS reply_intel (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      replied_at TEXT NOT NULL,             -- ISO timestamp of the reply
      campaign_name TEXT,
      lead_email TEXT NOT NULL,
      lead_name TEXT,
      company TEXT,
      category TEXT NOT NULL,               -- positive|question|referral|negative|unsubscribe|auto_reply|other
      return_date TEXT,                     -- from OOO body, ISO date if stated
      alt_contact_name TEXT,                -- from OOO body ("contact Sarah ...")
      alt_contact_email TEXT,
      summary TEXT,                         -- one-line gist of the reply
      snippet TEXT,                         -- first ~300 chars of the reply body
      status TEXT NOT NULL DEFAULT 'New',   -- New | Worked | Ignored
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (lead_email, replied_at)
    );
    CREATE INDEX IF NOT EXISTS idx_reply_intel_cat ON reply_intel(category, status);
    CREATE INDEX IF NOT EXISTS idx_reply_intel_date ON reply_intel(replied_at DESC);

    -- Cold-call activity: one row per rep per calling day, pushed nightly by the
    -- Zoom Phone EOD job (a separate Railway service) via /api/outbound/calls.
    -- The Outbound landing page renders these as a per-rep scoreboard.
    CREATE TABLE IF NOT EXISTS call_activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      report_date TEXT NOT NULL,            -- ISO calling day, in the reps' timezone
      email TEXT NOT NULL,                  -- rep's Zoom login email (lowercased)
      name TEXT,                            -- display name
      calls INTEGER DEFAULT 0,
      outbound INTEGER DEFAULT 0,
      inbound INTEGER DEFAULT 0,
      connected INTEGER DEFAULT 0,
      connect_rate INTEGER DEFAULT 0,       -- percent, 0-100
      talk_seconds INTEGER DEFAULT 0,
      avg_seconds INTEGER DEFAULT 0,        -- avg per connected call
      conversations INTEGER DEFAULT 0,      -- connected calls >= threshold (2min)
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(report_date, email)
    );
    CREATE INDEX IF NOT EXISTS idx_call_activity_date ON call_activity(report_date DESC);

    -- Burn map (campaign engine health layer, owner GO 2026-12-08): every
    -- campaign "reply" that is really an NDR, classified and attributed to
    -- the SENDING mailbox via Smartlead message history. One row per reply
    -- event; the (campaign, lead, reply_time) key makes the sync incremental
    -- — an event is fetched and classified exactly once.
    CREATE TABLE IF NOT EXISTS reject_events (
      campaign_id TEXT NOT NULL,
      campaign_name TEXT,
      lead_email TEXT NOT NULL,
      reply_time TEXT NOT NULL,
      sender_email TEXT,
      sender_domain TEXT,
      kind TEXT NOT NULL,              -- spam_reject | conn_refused | invalid_address | ooo | human_or_other
      classified_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (campaign_id, lead_email, reply_time)
    );
    CREATE INDEX IF NOT EXISTS idx_reject_domain ON reject_events(sender_domain, reply_time DESC);
    CREATE INDEX IF NOT EXISTS idx_reject_kind ON reject_events(kind, reply_time DESC);

    -- Per-sending-domain health state driven by the burn map. state is the
    -- traffic light the engine obeys: active (ok to send), resting (burned —
    -- no campaign sends until recovered), warming (new/recovering). auto=1
    -- means the sync may change the state; a manual override (auto=0) is
    -- never touched by the sync.
    CREATE TABLE IF NOT EXISTS domain_health (
      domain TEXT PRIMARY KEY,
      state TEXT NOT NULL DEFAULT 'active',   -- active | resting | warming
      auto INTEGER NOT NULL DEFAULT 1,
      state_reason TEXT,
      state_set_at TEXT,
      spam_rejects_30d INTEGER NOT NULL DEFAULT 0,
      conn_rejects_30d INTEGER NOT NULL DEFAULT 0,
      events_30d INTEGER NOT NULL DEFAULT 0,
      human_replies_30d INTEGER NOT NULL DEFAULT 0,
      last_reject_at TEXT,
      updated_at TEXT
    );

    -- Prospect ownership ledger (pool segmentation, owner GO 2026-12-08):
    -- one row per prospect, owned by exactly ONE outreach channel at a time.
    -- Campaign pulls check it before spending an Apollo reveal; the agents'
    -- ingest claims rows automatically. Makes "shared subscriptions, separate
    -- data streams" mechanical instead of a convention.
    CREATE TABLE IF NOT EXISTS prospect_ledger (
      email TEXT PRIMARY KEY,
      apollo_id TEXT,
      company TEXT,
      company_domain TEXT,
      channel TEXT NOT NULL,          -- campaign | agent-us | agent-gcc | sdr
      ref TEXT,                       -- campaign/lane name or agent trigger
      first_contact TEXT NOT NULL DEFAULT (datetime('now')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_ledger_apollo ON prospect_ledger(apollo_id);
    CREATE INDEX IF NOT EXISTS idx_ledger_channel ON prospect_ledger(channel);

    -- Auto-wake (owner GO 2026-12-08): the cap each box had BEFORE a burn
    -- pause set it to 0/day. When its domain returns to ACTIVE (21 quiet
    -- days), the sync restores the box automatically at a gentle re-entry
    -- cap. restored_at marks the wake; a NULL row is still waiting.
    CREATE TABLE IF NOT EXISTS paused_boxes (
      email TEXT PRIMARY KEY,
      domain TEXT NOT NULL,
      smartlead_id TEXT,
      prev_cap INTEGER NOT NULL,
      paused_at TEXT NOT NULL DEFAULT (datetime('now')),
      restored_at TEXT,
      restored_cap INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_paused_domain ON paused_boxes(domain) ;

    -- SEO watchdog (lib/seo.ts): rankings for the company site + competitors,
    -- one row per (keyword, domain, check date). position NULL = not in top 100.
    CREATE TABLE IF NOT EXISTS seo_rank_history (
      keyword TEXT NOT NULL,
      domain TEXT NOT NULL,
      date TEXT NOT NULL,
      position INTEGER,
      url TEXT,
      PRIMARY KEY (keyword, domain, date)
    );
    CREATE INDEX IF NOT EXISTS idx_seo_rank_date ON seo_rank_history(date DESC);

    -- Every URL ever seen in a competitor's sitemap; rows appearing after the
    -- initial baseline crawl are "new pages" in the widget.
    CREATE TABLE IF NOT EXISTS seo_competitor_pages (
      url TEXT PRIMARY KEY,
      domain TEXT NOT NULL,
      first_seen TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_seo_pages_seen ON seo_competitor_pages(first_seen DESC);

    -- Google Search Console daily totals for the company site; the newest row
    -- also carries the window's top queries as JSON.
    CREATE TABLE IF NOT EXISTS seo_gsc_daily (
      date TEXT PRIMARY KEY,
      clicks INTEGER,
      impressions INTEGER,
      ctr REAL,
      position REAL,
      top_queries TEXT
    );
  `);

  // Additive migrations for databases created before these columns existed.
  const addColumns = [
    "ALTER TABLE senders ADD COLUMN smartlead_id TEXT",
    "ALTER TABLE senders ADD COLUMN smartlead_status TEXT",
    "ALTER TABLE senders ADD COLUMN sl_warmup_reputation REAL",
    "ALTER TABLE senders ADD COLUMN sl_smtp_ok INTEGER",
    "ALTER TABLE senders ADD COLUMN sl_imap_ok INTEGER",
    "ALTER TABLE senders ADD COLUMN trulyinbox_id TEXT",
    "ALTER TABLE senders ADD COLUMN ti_status TEXT",
    "ALTER TABLE senders ADD COLUMN ti_score REAL",
    "ALTER TABLE senders ADD COLUMN est_daily_volume REAL",
    "ALTER TABLE senders ADD COLUMN sh_used_today INTEGER",
    "ALTER TABLE inbox_messages ADD COLUMN flagged INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE inbox_messages ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE senders ADD COLUMN campaigns TEXT", // JSON [{id,name,status}] from the sender's sequencer
    "ALTER TABLE senders ADD COLUMN retire_requested TEXT", // timestamp when user asked for graceful pause
    "ALTER TABLE senders ADD COLUMN sh_zero_days INTEGER DEFAULT 0",
    "ALTER TABLE senders ADD COLUMN sh_zero_checked TEXT", // date of last zero-day increment
    "ALTER TABLE inbox_messages ADD COLUMN source TEXT NOT NULL DEFAULT 'maildoso'",
    "ALTER TABLE inbox_messages ADD COLUMN ext_id TEXT",
    "ALTER TABLE inbox_messages ADD COLUMN is_reply INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE research_queue ADD COLUMN size TEXT",
    "ALTER TABLE research_queue ADD COLUMN researched_at TEXT",
    "ALTER TABLE research_queue ADD COLUMN fit_reason TEXT",
    "ALTER TABLE research_queue ADD COLUMN research_trail TEXT",
    "ALTER TABLE agent_usage ADD COLUMN brightdata_records INTEGER DEFAULT 0",
    "ALTER TABLE agent_usage ADD COLUMN brightdata_cost_usd REAL DEFAULT 0",
    "ALTER TABLE research_queue ADD COLUMN market TEXT DEFAULT 'us'",
    "ALTER TABLE agent_usage ADD COLUMN market TEXT DEFAULT 'us'",
    // Lead tracker (team workflow): who owns it, when contacted, what came back,
    // and when the row last changed. updated_at is stamped by every PATCH and
    // feedback import.
    "ALTER TABLE research_queue ADD COLUMN phone TEXT", // company switchboard from Apollo org enrich
    // Prime POC layer (owner 2026-08-19): the trigger's initiative owner for
    // the CALL motion — direct number (Apollo phone reveal, async webhook
    // fills late arrivals) and a per-trigger call script.
    "ALTER TABLE research_queue ADD COLUMN is_prime INTEGER DEFAULT 0",
    "ALTER TABLE research_queue ADD COLUMN direct_phone TEXT",
    "ALTER TABLE research_queue ADD COLUMN call_script TEXT",
    // Fix 2026-08-26: Apollo's async phone webhook payload carries ONLY its
    // internal person id — never an email — so matching by email (the
    // original design) silently dropped every successful reveal (50/50
    // payloads received, 0/111 leads updated). Store the id at request time
    // so the webhook can match on it.
    "ALTER TABLE research_queue ADD COLUMN apollo_person_id TEXT",
    // LinkedIn note (owner 2026-10-17): <=300-char connection-request note built
    // from the trigger evidence — the "conversation hooker" for the LinkedIn
    // motion. Generated by the agents in the same drafting call as the emails.
    "ALTER TABLE research_queue ADD COLUMN linkedin_note TEXT",
    // SDR email-OTP login: per-login one-time code (hash+expiry) and the
    // session token hash set after a successful OTP verification.
    "ALTER TABLE sdr_users ADD COLUMN otp_hash TEXT",
    "ALTER TABLE sdr_users ADD COLUMN otp_expires TEXT",
    "ALTER TABLE sdr_users ADD COLUMN session_hash TEXT",
    "ALTER TABLE sdr_users ADD COLUMN session_ip TEXT", // session is bound to its login IP
    "ALTER TABLE research_queue ADD COLUMN sdr TEXT",
    "ALTER TABLE research_queue ADD COLUMN contacted_at TEXT",
    "ALTER TABLE research_queue ADD COLUMN response TEXT",
    "ALTER TABLE research_queue ADD COLUMN updated_at TEXT",
  ];
  for (const stmt of addColumns) {
    try {
      db.exec(stmt);
    } catch {
      // column already exists
    }
  }

  // Backfill ext_id for existing (maildoso/IMAP) rows, then enforce dedup by
  // (source, ext_id) so multiple mail sources coexist without id collisions.
  try {
    db.exec("UPDATE inbox_messages SET ext_id = CAST(uid AS TEXT) WHERE ext_id IS NULL");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_inbox_srcext ON inbox_messages(source, ext_id)");
  } catch {
    // best effort
  }
}

export function getSetting(key: string): string | null {
  const row = getDb().prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string) {
  getDb()
    .prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(key, value);
}
