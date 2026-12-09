import { NextRequest, NextResponse } from "next/server";
import { getDb, getSetting } from "@/lib/db";
import { domainHealthView, processWakes, refreshDomainHealth, syncBurnMap } from "@/lib/burnmap";
import { setMaxEmailsPerDay } from "@/lib/smartlead";

// GET /api/burnmap — domain health table + recent classified events summary.
export async function GET() {
  const db = getDb();
  let domains = domainHealthView();
  if (domains.length === 0) {
    // First visit before any sync: seed domain_health from the sender roster
    // (pure DB work, no Smartlead calls).
    refreshDomainHealth();
    domains = domainHealthView();
  }
  const totals = db
    .prepare(
      `SELECT kind, COUNT(*) AS n FROM reject_events
       WHERE reply_time >= datetime('now', '-30 days') GROUP BY kind`,
    )
    .all();
  const lastSync = db
    .prepare("SELECT finished_at, detail FROM sync_log WHERE kind = 'burnmap' ORDER BY id DESC LIMIT 1")
    .get();
  return NextResponse.json({ domains, totals, lastSync });
}

// POST /api/burnmap — actions:
//   {action:"sync"}                      run an incremental burn-map sync now
//   {action:"pause-domain", domain}      set every Smartlead sender on the
//                                        domain to 0/day (verified pattern —
//                                        how the Spamhaus senders were stopped)
export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => ({}))) as {
    action?: string;
    domain?: string;
    boxes?: unknown[];
    emails?: string[];
  };
  if (body.action === "sync") {
    const msg = await syncBurnMap();
    return NextResponse.json({ ok: true, msg });
  }
  if (body.action === "pause-domain" && body.domain) {
    const db = getDb();
    const senders = db
      .prepare(
        "SELECT email, smartlead_id, daily_limit FROM senders WHERE domain = ? AND smartlead_id IS NOT NULL",
      )
      .all(body.domain) as { email: string; smartlead_id: string; daily_limit: number | null }[];
    // Remember each box's cap so auto-wake can restore it when the domain
    // recovers. A box already waiting (restored_at NULL) keeps its original
    // prev_cap; a box paused, woken, and paused again gets a fresh row.
    const remember = db.prepare(
      `INSERT INTO paused_boxes (email, domain, smartlead_id, prev_cap)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET
         domain = excluded.domain, smartlead_id = excluded.smartlead_id,
         prev_cap = excluded.prev_cap, paused_at = datetime('now'),
         restored_at = NULL, restored_cap = NULL
       WHERE paused_boxes.restored_at IS NOT NULL`,
    );
    let paused = 0;
    const failed: string[] = [];
    for (const s of senders) {
      try {
        if ((s.daily_limit ?? 0) > 0) remember.run(s.email, body.domain, s.smartlead_id, s.daily_limit);
        await setMaxEmailsPerDay(s.smartlead_id, 0);
        db.prepare("UPDATE senders SET daily_limit = 0 WHERE email = ?").run(s.email);
        paused++;
      } catch {
        failed.push(s.email);
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    return NextResponse.json({ ok: failed.length === 0, paused, failed });
  }
  // One-time seeding of previously paused boxes (e.g. the 2026-12-08 bulk
  // pause executed outside this API). INSERT OR IGNORE: never overwrites a
  // row that is already tracking a pause.
  if (body.action === "import-paused" && Array.isArray(body.boxes)) {
    const db = getDb();
    const ins = db.prepare(
      "INSERT OR IGNORE INTO paused_boxes (email, domain, smartlead_id, prev_cap) VALUES (?, ?, ?, ?)",
    );
    let imported = 0;
    for (const b of body.boxes as { email?: string; domain?: string; smartlead_id?: string; prev_cap?: number }[]) {
      if (!b.email || !b.domain || !(Number(b.prev_cap) > 0)) continue;
      imported += ins.run(b.email.toLowerCase(), b.domain, b.smartlead_id ?? null, Number(b.prev_cap)).changes;
    }
    return NextResponse.json({ ok: true, imported });
  }
  // Boxes deleted at Smartlead no longer exist to wake: mark them restored so
  // processWakes stops retrying them (restored_cap NULL marks "forgotten").
  if (body.action === "forget-paused" && Array.isArray(body.emails)) {
    const db = getDb();
    const upd = db.prepare(
      "UPDATE paused_boxes SET restored_at = datetime('now'), restored_cap = NULL WHERE email = ? AND restored_at IS NULL",
    );
    let forgotten = 0;
    for (const e of body.emails as string[]) {
      if (typeof e === "string" && e) forgotten += upd.run(e.toLowerCase()).changes;
    }
    return NextResponse.json({ ok: true, forgotten });
  }
  return NextResponse.json({ ok: false, error: "unknown action" }, { status: 400 });
}

// PATCH /api/burnmap — manual state override:
//   {domain, state: "active"|"resting"|"warming"}  sets it and pins it (auto=0)
//   {domain, state: "auto"}                        returns control to the sync
export async function PATCH(request: NextRequest) {
  const body = (await request.json().catch(() => ({}))) as { domain?: string; state?: string };
  if (!body.domain || !body.state) {
    return NextResponse.json({ ok: false, error: "domain and state required" }, { status: 400 });
  }
  const db = getDb();
  if (body.state === "auto") {
    // Unpinning is an explicit human action — re-evaluate against the live
    // threshold right away instead of waiting out the 21-day quiet window.
    refreshDomainHealth(); // make the 30d counters current first
    const row = db
      .prepare("SELECT spam_rejects_30d FROM domain_health WHERE domain = ?")
      .get(body.domain) as { spam_rejects_30d: number } | undefined;
    const threshold = Number(getSetting("burnmap_rest_threshold") ?? "") || 5;
    const state = (row?.spam_rejects_30d ?? 0) >= threshold ? "resting" : "active";
    db.prepare(
      `UPDATE domain_health SET auto = 1, state = ?,
       state_reason = 'returned to automatic control', state_set_at = datetime('now')
       WHERE domain = ?`,
    ).run(state, body.domain);
  } else if (["active", "resting", "warming"].includes(body.state)) {
    db.prepare(
      `UPDATE domain_health SET state = ?, auto = 0, state_reason = 'manual override',
       state_set_at = datetime('now') WHERE domain = ?`,
    ).run(body.state, body.domain);
  } else {
    return NextResponse.json({ ok: false, error: "bad state" }, { status: 400 });
  }
  // A domain set (or re-evaluated) to active wakes its paused boxes right away.
  const wake = await processWakes();
  return NextResponse.json({ ok: true, wake });
}
