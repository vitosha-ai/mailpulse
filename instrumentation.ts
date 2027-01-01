// Runs once when the server process starts (Next.js instrumentation hook).
// On an always-on host (Railway) this keeps data fresh without anyone
// clicking "Sync now": a full sync shortly after boot, then every
// SYNC_EVERY_HOURS (default 4). Set SYNC_EVERY_HOURS=0 to disable.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const hours = Number(process.env.SYNC_EVERY_HOURS ?? "4");
  if (!hours || Number.isNaN(hours)) return;

  const { fullSync } = await import("./lib/sync");
  let running = false;
  const run = async () => {
    if (running) return; // never overlap syncs
    running = true;
    try {
      const report = await fullSync();
      console.log("[auto-sync]", JSON.stringify(report));
    } catch (e) {
      console.error("[auto-sync] failed:", e instanceof Error ? e.message : e);
    } finally {
      running = false;
    }
  };

  // Instantly retired (owner 2026-11-01, subscription cancelled): the weekly
  // placement batches and verdict polling ran through Instantly and are
  // disabled with it. lib/placement.ts and the placement_* tables remain as
  // history. Fleet health now rests on Smartlead connection state.

  // SEO watchdog retired (owner 2026-10-30, "we are not using this"): widget
  // removed from /outbound and the daily runSeo schedule disabled so Serper
  // spend stops. lib/seo.ts and /api/seo remain for a future revival.

  // US Federal RFP agent (SAM.gov via Apify): once a day after 11:00 UTC
  // (~7 AM ET). Checked hourly; the date guard makes redeploys safe.
  // Emails every morning; a failed run emails an alert to the owner instead.
  // FEDERAL_DAILY=0 disables. No-op until APIFY_TOKEN is set.
  if (process.env.FEDERAL_DAILY !== "0") {
    const fedRun = async () => {
      try {
        const { getSetting, setSetting } = await import("./lib/db");
        const { runFederal, apifyToken } = await import("./lib/federal");
        if (!apifyToken()) return;
        const now = new Date();
        const today = now.toISOString().slice(0, 10);
        if (now.getUTCHours() < 11 || getSetting("federal_daily_date") === today) return;
        setSetting("federal_daily_date", today); // claim the day first so a failure never loops
        // US federal holidays (owner 2026-12-31): no pull and no email, so nothing
        // is spent. The next run reaches back to the last successful pull, so no
        // opportunity is lost. FEDERAL_RUN_ON_HOLIDAYS=1 turns this off.
        if (process.env.FEDERAL_RUN_ON_HOLIDAYS !== "1") {
          const { federalHolidays, etNow } = await import("./lib/sled");
          const ymd = etNow(now).ymd;
          const year = Number(ymd.slice(0, 4));
          // Next year's list too: New Year's Day on a Saturday is observed on Dec 31.
          if (federalHolidays(year).has(ymd) || federalHolidays(year + 1).has(ymd)) {
            console.log(`[federal] ${ymd} is a US federal holiday; skipping today's pull and email`);
            return;
          }
        }
        const report = await runFederal({ email: true });
        console.log("[federal]", JSON.stringify({ ...report, newIds: report.newIds.length }));
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        console.error("[federal] failed:", message);
        const { alertFailure } = await import("./lib/federal");
        console.error("[federal]", await alertFailure(message).catch((err) => `alert failed: ${err}`));
      }
    };
    setTimeout(fedRun, 6 * 60_000);
    setInterval(fedRun, 3_600_000);
  }

  // US State & Local (SLED) RFP agent: reads forwarded BidPrime alert emails
  // every hour, and sends ONE digest per working day (Mon-Fri, not federal
  // holidays) between 8 AM and noon ET, after BidPrime's 6 AM alert has been read.
  // SLED_DAILY=0 disables. No-op until the mailbox + ANTHROPIC_API_KEY are set.
  if (process.env.SLED_DAILY !== "0") {
    let sledBusy = false;
    const sledTick = async () => {
      if (sledBusy) return;
      sledBusy = true;
      try {
        const { getSetting, setSetting } = await import("./lib/db");
        const { runSled, emailDigest, isWorkingDayET, etNow } = await import("./lib/sled");
        const report = await runSled();
        if (report.note) return; // not configured yet
        if (report.emails || report.failed) console.log("[sled]", JSON.stringify({ ...report, newIds: report.newIds.length }));
        const et = etNow();
        // Morning window only (8 AM-noon ET), so a redeploy late in the day
        // never fires that day's digest in the evening.
        if (et.hour >= 8 && et.hour < 12 && isWorkingDayET() && getSetting("sled_digest_date") !== et.ymd) {
          setSetting("sled_digest_date", et.ymd); // claim the day first so a failure never loops
          console.log("[sled] digest", await emailDigest(true));
        }
      } catch (e) {
        console.error("[sled] failed:", e instanceof Error ? e.message : e);
      } finally {
        sledBusy = false;
      }
    };
    setTimeout(sledTick, 8 * 60_000);
    setInterval(sledTick, 3_600_000);
  }

  // Weekly Apollo -> Contact Vault catch-up (Sundays): contacts the nightly
  // agents add in Apollo land in the vault within a week. Free reads, no
  // credits. VAULT_CATCHUP=0 disables; no-op until APOLLO_API_KEY is set.
  if (process.env.VAULT_CATCHUP !== "0") {
    const vcRun = async () => {
      try {
        const { getSetting, setSetting } = await import("./lib/db");
        const now = new Date();
        const today = now.toISOString().slice(0, 10);
        if (now.getUTCDay() !== 0 || getSetting("vault_catchup_date") === today) return;
        setSetting("vault_catchup_date", today); // claim the day first so a failure never loops
        const { runVaultCatchup } = await import("./lib/vault_catchup");
        console.log("[vault-catchup]", JSON.stringify(await runVaultCatchup()));
      } catch (e) {
        console.error("[vault-catchup] failed:", e instanceof Error ? e.message : e);
      }
    };
    setTimeout(vcRun, 12 * 60_000);
    setInterval(vcRun, 3_600_000);
  }

  setTimeout(run, 2 * 60_000); // first sync 2 minutes after boot
  setInterval(run, hours * 3_600_000);
  console.log(`[auto-sync] scheduled every ${hours}h`);

  // Inbox monitoring retired (owner 2026-10-30, "we are not monitoring inbox
  // here"): the 15-minute master-inbox + Google pulls are disabled along with
  // the Inbox UI. lib/inbox.ts and lib/google.ts remain for a future revival.
}
