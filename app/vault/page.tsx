"use client";

import { useCallback, useEffect, useState } from "react";

// Apollo data — the Contact Vault. Every person Vitosha has paid Apollo for,
// searchable and exportable without going back to Apollo (or paying again).
// Layout is SDR-first: one search box, one-click preset chips, a big download
// button. The old field-by-field filters live under "Advanced".

type Row = {
  id: number;
  email: string | null;
  email_status: string | null;
  unsubscribed: boolean;
  first_name: string | null;
  last_name: string | null;
  title: string | null;
  phone: string | null;
  linkedin_url: string | null;
  city: string | null;
  state: string | null;
  country: string | null;
  company: string | null;
  domain: string | null;
  industry: string | null;
  employees: number | null;
  first_source: string | null;
  first_campaign: string | null;
  first_seen: string | null;
  apollo_source: string | null;
};

type Stats = {
  totals: {
    total: number; with_email: number; verified: number; with_phone: number; companies: number; unsubscribed: number;
  } | null;
  by_source: { source: string; campaign: string; n: number; credits_est: string | number; first_at: string | null; last_at: string | null }[];
  by_country: { country: string; n: number }[];
};

const EMPTY = {
  q: "", titles: "", title: "", company: "", domain: "", country: "", state: "",
  source: "", campaign: "", email_status: "", has_phone: false, has_email: false,
  froms: "", email_statuses: "verified", countries: "", states: "", industries: "", campaigns: "",
  msft: "",
};
type Filters = typeof EMPTY;
const PAGE = 100;

// One-click role presets (same title sets as the team's Apollo links).
const ROLE_PRESETS: { label: string; titles: string }[] = [
  { label: "IT leaders", titles: "CIO,CTO,Chief Information,Head of IT,IT Director,VP of IT,Information Technology,Infrastructure" },
  { label: "Data & AI", titles: "Chief Data,Data Officer,Analytics,Data Engineer,Data Science,Machine Learning,Artificial Intelligence,Business Intelligence" },
  { label: "ERP · Finance · Ops", titles: "CFO,Chief Financial,Controller,VP Finance,Finance Director,ERP,Supply Chain,COO,Chief Operating,VP Operations,Operations Director" },
  { label: "M365 / Copilot", titles: "Collaboration,Digital Workplace,Modern Work,Microsoft 365,End User,Workplace Technology,IT Manager,Systems Administrator" },
];

// One-click "where it came from" presets (token understood by the froms= param).
const FROM_PRESETS: { label: string; token: string }[] = [
  { label: "Team uploads", token: "team-upload" },
  { label: "Apollo account", token: "apollo" },
  { label: "Nightly agents", token: "agent" },
  { label: "Campaign pulls", token: "campaign" },
];

// US states for the State filter (data holds full names, e.g. "Georgia").
const US_STATES = [
  "Alabama","Alaska","Arizona","Arkansas","California","Colorado","Connecticut","Delaware",
  "District of Columbia","Florida","Georgia","Hawaii","Idaho","Illinois","Indiana","Iowa",
  "Kansas","Kentucky","Louisiana","Maine","Maryland","Massachusetts","Michigan","Minnesota",
  "Mississippi","Missouri","Montana","Nebraska","Nevada","New Hampshire","New Jersey",
  "New Mexico","New York","North Carolina","North Dakota","Ohio","Oklahoma","Oregon",
  "Pennsylvania","Rhode Island","South Carolina","South Dakota","Tennessee","Texas","Utah",
  "Vermont","Virginia","Washington","West Virginia","Wisconsin","Wyoming",
];

// One-click country presets — multi-select, so US + Canada or US + GCC combine.
const WHERE_PRESETS: { label: string; countries: string }[] = [
  { label: "US", countries: "United States" },
  { label: "Canada", countries: "Canada" },
  { label: "GCC", countries: "United Arab Emirates,Saudi Arabia,Qatar,Kuwait,Bahrain,Oman" },
  { label: "UK · Europe", countries: "United Kingdom,Ireland,Netherlands,Germany,France,Spain,Italy,Belgium,Switzerland,Sweden,Denmark,Norway,Finland,Poland,Portugal,Austria" },
];

function n(v: number | string | null | undefined) {
  return v == null ? "–" : Number(v).toLocaleString("en-US");
}
function day(v: string | null) {
  return v ? v.slice(0, 10) : "";
}
const SOURCE_LABEL: Record<string, string> = { apollo: "Apollo (saved)", campaign: "Campaign pull", agent: "Research agent" };

// Table columns: label + default width (%). Widths become px once the user
// drags a column edge, and persist per browser.
const COLS: { label: string; w: string }[] = [
  { label: "Name", w: "10%" }, { label: "Title", w: "13%" }, { label: "Company", w: "11%" },
  { label: "Industry", w: "8%" }, { label: "Size", w: "4%" }, { label: "Email", w: "14%" },
  { label: "Status", w: "5%" }, { label: "Phone", w: "7%" }, { label: "Location", w: "8%" },
  { label: "Source", w: "6%" }, { label: "Campaign", w: "10%" }, { label: "Since", w: "4%" },
];
const COL_STORE = "vault-col-px-v2";

// ---- MSFT field-team view -------------------------------------------------
// Those rows carry no emails (LinkedIn-side pull); what an SDR needs is the
// role, solution area and vertical we classified at pull time, which live in
// first_campaign ("msft-field · role · region[ · solution]") and industry.
const MSFT_COLS: { label: string; w: string }[] = [
  { label: "Name", w: "12%" }, { label: "Role", w: "9%" }, { label: "Title", w: "24%" },
  { label: "Solution area", w: "10%" }, { label: "Vertical", w: "8%" }, { label: "Email", w: "15%" },
  { label: "Location", w: "13%" }, { label: "Region", w: "5%" }, { label: "Since", w: "4%" },
];
const MSFT_ROLES: { key: string; chip: string; hint: string }[] = [
  { key: "ae", chip: "AE", hint: "Account Executive — owns the customer relationship; bring them deals" },
  { key: "specialist", chip: "Specialist", hint: "Solution Sales Specialist — owns one workload's number (Azure, Security, M365, D365)" },
  { key: "csam", chip: "CSAM", hint: "Customer Success Account Manager — owns consumption and delivery after the sale" },
  { key: "csa", chip: "CSA", hint: "Cloud Solution Architect — hands-on technical; cares that projects land" },
  { key: "ats", chip: "ATS", hint: "Account Technology Strategist — the account's technology advisor" },
  { key: "partner-team", chip: "Partner team", hint: "PDM / Partner Solution Architect — Microsoft's partner-facing staff" },
];
const MSFT_ROLE_STYLE: Record<string, string> = {
  ae: "bg-amber-100 text-amber-800", specialist: "bg-amber-100 text-amber-800", csam: "bg-amber-100 text-amber-800",
  csa: "bg-sky-100 text-sky-800", ats: "bg-sky-100 text-sky-800", "partner-team": "bg-slate-100 text-slate-600",
};
const MSFT_SOL_LABEL: Record<string, string> = {
  "data-ai-azure": "Data & AI / Azure", security: "Security",
  "m365-modern-work": "Modern Work / M365", "d365-bizapps": "D365 / BizApps",
};
function msftParts(campaign: string | null) {
  const p = (campaign ?? "").split("·").map((s) => s.trim());
  return { role: p[1] ?? "", region: (p[2] ?? "").toUpperCase(), sol: p[3] ?? "" };
}

export default function VaultPage() {
  const [filters, setFilters] = useState<Filters>(EMPTY);
  const [applied, setApplied] = useState<Filters>(EMPTY);
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [showSources, setShowSources] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  const [colPx, setColPx] = useState<(number | null)[]>(() => COLS.map(() => null));

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(COL_STORE) || "[]");
      if (Array.isArray(saved) && saved.length === COLS.length) setColPx(saved);
    } catch {}
  }, []);

  const saveCols = (w: (number | null)[]) => {
    setColPx(w);
    try { localStorage.setItem(COL_STORE, JSON.stringify(w)); } catch {}
  };

  const startColDrag = (i: number, e: React.MouseEvent) => {
    e.preventDefault();
    const th = (e.currentTarget as HTMLElement).closest("th");
    if (!th) return;
    const startX = e.clientX;
    const startW = th.getBoundingClientRect().width;
    let latest: (number | null)[] = colPx;
    const move = (ev: MouseEvent) => {
      setColPx((w) => {
        const nw = [...w];
        nw[i] = Math.max(40, Math.round(startW + ev.clientX - startX));
        latest = nw;
        return nw;
      });
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      saveCols(latest);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const resetCol = (i: number) => {
    const nw = [...colPx];
    nw[i] = null;
    saveCols(nw);
  };

  const qs = useCallback((f: Filters, off: number) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(f)) {
      if (typeof v === "boolean") { if (v) p.set(k, "1"); } else if (v.trim()) p.set(k, v.trim());
    }
    p.set("limit", String(PAGE));
    p.set("offset", String(off));
    return p.toString();
  }, []);

  const load = useCallback(async (f: Filters, off: number) => {
    setLoading(true);
    setError(null);
    try {
      const r = await fetch(`/api/vault?${qs(f, off)}`);
      const j = await r.json();
      if (r.status === 503 && j.configured === false) { setConfigured(false); return; }
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      setConfigured(true);
      setRows(j.rows);
      setTotal(j.total);
      setOffset(off);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [qs]);

  useEffect(() => {
    load(EMPTY, 0);
    fetch("/api/vault?stats=1").then(async (r) => { if (r.ok) setStats(await r.json()); }).catch(() => {});
  }, [load]);

  const apply = (f?: Filters) => { const next = f ?? filters; setFilters(next); setApplied(next); load(next, 0); };
  const msftMode = applied.msft === "1";
  const cols = msftMode ? MSFT_COLS : COLS;
  // One role at a time: the chip writes a campaigns= prefix filter.
  const msftRoleSel = (filters.campaigns.match(/msft-field · ([a-z-]+)/) || [])[1] ?? "";
  const pickMsftRole = (key: string) =>
    apply({ ...filters, campaigns: key ? `msft-field · ${key}` : "" });
  const reset = () => { setSelRoles([]); setSelFroms([]); setFilters(EMPTY); setApplied(EMPTY); load(EMPTY, 0); };
  const set = (k: keyof Filters, v: string | boolean) => setFilters((f) => ({ ...f, [k]: v }));

  // Multi-select chips: several Who sets, From sources or Where regions combine as OR.
  const [selRoles, setSelRoles] = useState<string[]>([]);
  const [selFroms, setSelFroms] = useState<string[]>([]);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [usOpen, setUsOpen] = useState(false);

  // The selected countries live in filters.countries (comma-separated); both the
  // Where chips and the All-countries dropdown read and write that one list.
  const selCountries = filters.countries.split(",").map((s) => s.trim()).filter(Boolean);
  const applyCountries = (list: string[]) => apply({ ...filters, countries: list.join(","), country: "" });
  const toggleCountry = (name: string) =>
    applyCountries(selCountries.includes(name) ? selCountries.filter((c) => c !== name) : [...selCountries, name]);

  const selStates = filters.states.split(",").map((s) => s.trim()).filter(Boolean);
  const toggleState = (name: string) =>
    apply({
      ...filters,
      states: (selStates.includes(name) ? selStates.filter((s) => s !== name) : [...selStates, name]).join(","),
      state: "",
    });

  const toggleRole = (label: string) => {
    const next = selRoles.includes(label) ? selRoles.filter((l) => l !== label) : [...selRoles, label];
    setSelRoles(next);
    const titles = ROLE_PRESETS.filter((p) => next.includes(p.label)).map((p) => p.titles).join(",");
    apply({ ...filters, titles });
  };
  const toggleFrom = (token: string) => {
    const next = selFroms.includes(token) ? selFroms.filter((t) => t !== token) : [...selFroms, token];
    setSelFroms(next);
    apply({ ...filters, froms: next.join("|"), source: "", campaign: "" });
  };
  // A region chip is "on" when every one of its countries is selected.
  const whereActive = (p: { countries: string }) => p.countries.split(",").every((c) => selCountries.includes(c));
  const toggleWhere = (p: { countries: string }) => {
    const group = p.countries.split(",");
    applyCountries(
      whereActive(p)
        ? selCountries.filter((c) => !group.includes(c))
        : [...selCountries, ...group.filter((c) => !selCountries.includes(c))]
    );
  };

  const syncAgents = async () => {
    setSyncMsg("Syncing agent leads…");
    const r = await fetch("/api/vault/sync-agents", { method: "POST" });
    const j = await r.json();
    setSyncMsg(r.ok ? `Synced ${n(j.scanned)} agent leads (${n(j.contacts)} people).` : `Sync failed: ${j.error}`);
    load(applied, 0);
  };

  const exportHref = `/api/vault/export?${qs(applied, 0)}`;
  const t = stats?.totals;

  // Compact filter selects: one button per dimension, checkbox list inside.
  const menu = (id: string, label: string, summary: string, body: React.ReactNode) => (
    <span className="relative" key={id}>
      <button
        onClick={() => setOpenMenu(openMenu === id ? null : id)}
        className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
          summary
            ? "border-brand bg-brand/10 text-brand"
            : "border-slate-300 bg-white text-slate-600 hover:border-brand hover:text-brand"
        }`}
      >
        {label}
        {summary ? <span className="ml-1 font-semibold">· {summary}</span> : ""} ▾
      </button>
      {openMenu === id && (
        <>
          <span className="fixed inset-0 z-10 block" onClick={() => setOpenMenu(null)} />
          <span className="absolute left-0 top-8 z-20 block max-h-80 w-64 overflow-y-auto rounded-xl border border-slate-200 bg-white p-2 shadow-lg">
            {body}
          </span>
        </>
      )}
    </span>
  );

  const check = (label: string, on: boolean, onChange: () => void, count?: number) => (
    <label key={label} className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1 text-xs text-slate-700 hover:bg-slate-50">
      <span className="flex items-center gap-2">
        <input type="checkbox" checked={on} onChange={onChange} />
        {label}
      </span>
      {count != null && <span className="text-slate-400">{n(count)}</span>}
    </label>
  );

  const menuHead = (text: string, top = false) => (
    <span className={`block px-2 pb-1 font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-400 ${top ? "" : "mt-1 border-t border-slate-100 pt-2"}`}>
      {text}
    </span>
  );

  const summarize = (sel: string[]) => (sel.length === 0 ? "" : sel.length === 1 ? sel[0] : String(sel.length));

  const input = (k: keyof Filters, placeholder: string, w = "w-40") => (
    <input
      value={filters[k] as string}
      onChange={(e) => set(k, e.target.value)}
      onKeyDown={(e) => e.key === "Enter" && apply()}
      placeholder={placeholder}
      className={`${w} rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-800 placeholder:text-slate-400 focus:border-brand focus:outline-none`}
    />
  );

  return (
    <div className="min-h-screen bg-slate-50 bg-[radial-gradient(ellipse_60%_40%_at_50%_-10%,rgba(11,64,176,0.14),transparent)] text-slate-800">
      <div className="mx-auto w-full max-w-none px-4 py-6 2xl:px-6">
        <header className="mb-3 flex items-center justify-between">
          <h1 className="bg-gradient-to-r from-brand via-brand-light to-brand-dark bg-clip-text text-xl font-bold tracking-tight text-transparent">
            Contact Vault
            <span className="ml-3 font-mono text-[10px] font-normal uppercase tracking-[0.2em] text-slate-400">
              every person we have paid for · never pay twice
            </span>
          </h1>
          <div className="flex items-center gap-2">
            <button
              onClick={syncAgents}
              disabled={configured === false}
              title="Copy the research agents' leads (Outbound) into the vault"
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 shadow-sm transition hover:border-slate-400 hover:text-slate-900 disabled:opacity-50"
            >
              ⟳ Sync agent leads
            </button>
            <a
              href="/fleet"
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 shadow-sm transition hover:border-slate-400 hover:text-slate-900"
            >
              ← Dashboard
            </a>
          </div>
        </header>

        {configured === false && (
          <div className="mb-5 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            The Contact Vault isn&apos;t connected yet. Add the Supabase project URL and service key on the{" "}
            <a href="/settings" className="font-semibold underline">Settings</a> page, after running{" "}
            <code className="rounded bg-amber-100 px-1">supabase/contact_vault.sql</code> in that project once.
          </div>
        )}

        {syncMsg && <div className="mb-4 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm text-slate-700">{syncMsg}</div>}

        {/* The one card an SDR needs */}
        <div className="mb-3 rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <input
              value={filters.q}
              onChange={(e) => set("q", e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && apply()}
              placeholder="Search anything — name, job title, company or email…"
              autoFocus
              className="w-full flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-800 placeholder:text-slate-400 focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/20"
            />
            <button
              onClick={() => apply()}
              className="rounded-lg bg-brand px-5 py-1.5 text-sm font-semibold text-white shadow-sm transition hover:bg-brand-dark"
            >
              Search
            </button>
            <a
              href={exportHref}
              title="Download the current result as a CSV (up to 50,000 rows) — ready for Smartlead or Excel"
              className="rounded-lg border-2 border-brand bg-white px-5 py-1.5 text-center text-sm font-semibold text-brand shadow-sm transition hover:bg-brand hover:text-white"
            >
              ⤓ Download CSV{total != null ? ` · ${n(Math.min(total, 50000))}` : ""}
            </a>
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {menu("who", "Who", summarize(selRoles), (
              <>{ROLE_PRESETS.map((p) => check(p.label, selRoles.includes(p.label), () => toggleRole(p.label)))}</>
            ))}
            {menu("from", "From", summarize(selFroms.map((t) => FROM_PRESETS.find((p) => p.token === t)?.label ?? t)), (
              <>{FROM_PRESETS.map((p) => check(p.label, selFroms.includes(p.token), () => toggleFrom(p.token)))}</>
            ))}
            {menu("where", "Where", summarize([...selCountries.map((c) => (c === "United States" ? "US" : c)), ...selStates]), (
              <>
                {menuHead("Regions — one click selects the group", true)}
                {WHERE_PRESETS.map((p) => check(p.label, whereActive(p), () => toggleWhere(p)))}
                {menuHead("Countries")}
                {(stats?.by_country ?? [])
                  .filter((c) => c.country && c.country !== "(unknown)" && c.country !== "Country")
                  .map((c) =>
                    c.country === "United States" ? (
                      <span key={c.country} className="block">
                        <span className="flex items-center">
                          <button onClick={() => setUsOpen((v) => !v)} className="w-5 shrink-0 text-center text-xs text-slate-400 hover:text-slate-700" title="Show US states">
                            {usOpen ? "▾" : "▸"}
                          </button>
                          <span className="min-w-0 flex-1">{check(c.country, selCountries.includes(c.country), () => toggleCountry(c.country), c.n)}</span>
                        </span>
                        {usOpen && (
                          <span className="block border-l border-slate-100 pl-5">
                            {US_STATES.map((s) => check(s, selStates.includes(s), () => toggleState(s)))}
                          </span>
                        )}
                      </span>
                    ) : (
                      check(c.country, selCountries.includes(c.country), () => toggleCountry(c.country), c.n)
                    )
                  )}
                <button
                  onClick={() => { apply({ ...filters, countries: "", country: "", states: "", state: "" }); setOpenMenu(null); }}
                  className="mt-1 w-full rounded px-2 py-1 text-left text-xs font-medium text-slate-400 hover:text-slate-700"
                >
                  Clear
                </button>
              </>
            ))}
            {menu("status", "Email", summarize(filters.email_statuses.split(",").filter(Boolean)), (
              <>
                {(["verified", "unverified", "unavailable"] as const).map((s) => {
                  const sel = filters.email_statuses.split(",").filter(Boolean);
                  const on = sel.includes(s);
                  return check(s, on, () =>
                    apply({ ...filters, email_statuses: (on ? sel.filter((x) => x !== s) : [...sel, s]).join(",") })
                  );
                })}
              </>
            ))}
            <button
              onClick={() => {
                const on = filters.msft === "1";
                // MSFT rows carry no revealed emails yet, so drop the verified
                // default while the toggle is on (it would hide everything).
                apply({ ...EMPTY, msft: on ? "" : "1", email_statuses: on ? "verified" : "" });
                setSelRoles([]); setSelFroms([]);
              }}
              title="Microsoft's own sellers covering our target accounts (AEs, CSAs, CSAMs, specialists, partner managers) — the co-sell motion, kept out of normal prospect searches"
              className={`rounded-lg border px-2.5 py-1 text-xs font-semibold transition ${
                filters.msft === "1"
                  ? "border-sky-600 bg-sky-600 text-white shadow-sm"
                  : "border-sky-300 bg-sky-50 text-sky-700 hover:border-sky-500"
              }`}
            >
              Ⓜ MSFT field team
            </button>
            {filters.msft === "1" &&
              [{ key: "", chip: "All roles", hint: "Every Microsoft field role" }, ...MSFT_ROLES].map((r) => (
                <button
                  key={r.key || "all"}
                  onClick={() => pickMsftRole(msftRoleSel === r.key ? "" : r.key)}
                  title={r.hint}
                  className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition ${
                    msftRoleSel === r.key
                      ? "border-sky-600 bg-sky-600 text-white"
                      : "border-slate-300 bg-white text-slate-600 hover:border-sky-400 hover:text-sky-700"
                  }`}
                >
                  {r.chip}
                </button>
              ))}
            <button
              onClick={() => setShowAdvanced((v) => !v)}
              className="text-xs font-medium text-brand hover:underline"
            >
              {showAdvanced ? "Advanced ▴" : "Advanced ▾"}
            </button>
            <button onClick={reset} className="ml-auto text-xs font-medium text-slate-400 transition hover:text-slate-700">
              Clear all
            </button>
          </div>
          {showAdvanced && (
            <div className="mt-3 border-t border-slate-100 pt-3">
              <div className="flex flex-wrap items-center gap-2">
                {input("title", "Title contains…")}
                {input("company", "Company contains…")}
                {input("domain", "Domain")}
                {input("countries", "Countries (comma-sep)", "w-44")}
                {input("states", "States (comma-sep)", "w-40")}
                {input("industries", "Industries (comma-sep)", "w-44")}
                {input("campaigns", "Campaigns (comma-sep)", "w-44")}
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-1 text-sm text-slate-600"><input type="checkbox" checked={filters.has_email} onChange={(e) => set("has_email", e.target.checked)} /> has email</label>
                <label className="flex items-center gap-1 text-sm text-slate-600"><input type="checkbox" checked={filters.has_phone} onChange={(e) => set("has_phone", e.target.checked)} /> has phone</label>
                <button onClick={() => apply()} className="ml-auto rounded-lg bg-brand px-4 py-1.5 text-sm font-semibold text-white shadow-sm hover:bg-brand-dark">Apply</button>
              </div>
            </div>
          )}
        </div>

        {error && <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">{error}</div>}

        {/* Results */}
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
          <table className="w-full table-fixed text-xs">
            <thead className="bg-slate-50 text-left font-mono text-[10px] uppercase tracking-widest text-slate-500">
              <tr>
                {cols.map((c, i) => (
                  <th
                    key={c.label}
                    style={{ width: !msftMode && colPx[i] != null ? `${colPx[i]}px` : c.w }}
                    className="relative px-2 py-1.5"
                  >
                    {c.label}
                    {!msftMode && (
                      <span
                        onMouseDown={(e) => startColDrag(i, e)}
                        onDoubleClick={() => resetCol(i)}
                        title="Drag to resize · double-click to reset"
                        className="absolute -right-1 top-0 z-10 h-full w-2 cursor-col-resize select-none hover:bg-brand/30"
                      />
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {msftMode && rows.map((r) => {
                const m = msftParts(r.first_campaign);
                const roleMeta = MSFT_ROLES.find((x) => x.key === m.role);
                return (
                  <tr key={r.id} className="border-t border-slate-100 hover:bg-slate-50">
                    <td className="truncate px-2 py-0.5 font-medium text-slate-900" title={`${r.first_name ?? ""} ${r.last_name ?? ""} — click to open LinkedIn`}>
                      {r.linkedin_url ? <a href={r.linkedin_url} target="_blank" rel="noreferrer" className="hover:text-brand">{r.first_name} {r.last_name} <span className="text-[10px] text-slate-400">↗</span></a> : <>{r.first_name} {r.last_name}</>}
                    </td>
                    <td className="truncate px-2 py-0.5" title={roleMeta?.hint ?? m.role}>
                      {m.role ? <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${MSFT_ROLE_STYLE[m.role] ?? "bg-slate-100 text-slate-600"}`}>{roleMeta?.chip ?? m.role}</span> : null}
                    </td>
                    <td className="truncate px-2 py-0.5 text-slate-700" title={r.title ?? ""}>{r.title}</td>
                    <td className="truncate px-2 py-0.5 text-slate-700">{MSFT_SOL_LABEL[m.sol] ?? (m.sol || <span className="text-slate-300">—</span>)}</td>
                    <td className="truncate px-2 py-0.5 text-slate-600">{r.industry ?? <span className="text-slate-300">—</span>}</td>
                    <td className="truncate px-2 py-0.5 font-mono text-[11px]">
                      {r.email
                        ? <span className={r.email_status === "verified" ? "text-emerald-700" : "text-slate-600"} title={`${r.email} · ${r.email_status ?? ""}`}>{r.email}</span>
                        : <span className="text-slate-300">—</span>}
                    </td>
                    <td className="truncate px-2 py-0.5 text-slate-600" title={[r.city, r.state, r.country].filter(Boolean).join(", ")}>{[r.city, r.state, r.country === "United States" ? "US" : r.country].filter(Boolean).join(", ")}</td>
                    <td className="truncate px-2 py-0.5 text-slate-600">{m.region}</td>
                    <td className="truncate px-2 py-0.5 text-slate-500">{day(r.first_seen)}</td>
                  </tr>
                );
              })}
              {!msftMode && rows.map((r) => (
                <tr key={r.id} className="border-t border-slate-100 hover:bg-slate-50">
                  <td className="truncate px-2 py-0.5 font-medium text-slate-900" title={`${r.first_name ?? ""} ${r.last_name ?? ""}`}>
                    {r.linkedin_url ? <a href={r.linkedin_url} target="_blank" rel="noreferrer" className="hover:text-brand">{r.first_name} {r.last_name}</a> : <>{r.first_name} {r.last_name}</>}
                  </td>
                  <td className="truncate px-2 py-0.5 text-slate-700" title={r.title ?? ""}>{r.title}</td>
                  <td className="truncate px-2 py-0.5 text-slate-700" title={`${r.company ?? ""} ${r.domain ?? ""}`}>{r.company}{r.domain ? <span className="ml-1 text-[10px] text-slate-400">{r.domain}</span> : null}</td>
                  <td className="truncate px-2 py-0.5 text-slate-600" title={r.industry ?? ""}>{r.industry}</td>
                  <td className="truncate px-2 py-0.5 text-right text-slate-600">{r.employees != null ? n(r.employees) : ""}</td>
                  <td className="truncate px-2 py-0.5 font-mono text-[11px]">
                    {r.email ? (
                      <span className={r.unsubscribed ? "text-red-500 line-through" : r.email_status === "verified" ? "text-emerald-700" : "text-slate-600"} title={r.unsubscribed ? "unsubscribed" : `${r.email} · ${r.email_status ?? ""}`}>{r.email}</span>
                    ) : <span className="text-slate-300">—</span>}
                  </td>
                  <td className="truncate px-2 py-0.5">
                    {r.unsubscribed ? <span className="text-red-500">unsub</span>
                      : r.email_status === "verified" ? <span className="text-emerald-600">✓ verified</span>
                      : <span className="text-slate-400">{r.email_status ?? ""}</span>}
                  </td>
                  <td className="truncate px-2 py-0.5 font-mono text-[11px] text-slate-600">{r.phone ?? ""}</td>
                  <td className="truncate px-2 py-0.5 text-slate-600" title={[r.city, r.state, r.country].filter(Boolean).join(", ")}>{[r.city, r.state, r.country === "United States" ? "US" : r.country].filter(Boolean).join(", ")}</td>
                  <td className="truncate px-2 py-0.5 text-slate-600">{SOURCE_LABEL[r.first_source ?? ""] ?? r.first_source}</td>
                  <td className="truncate px-2 py-0.5 text-slate-500" title={r.first_campaign ?? ""}>{r.first_campaign}</td>
                  <td className="truncate px-2 py-0.5 text-slate-500">{day(r.first_seen)}</td>
                </tr>
              ))}
              {!loading && rows.length === 0 && configured && (
                <tr><td colSpan={cols.length} className="px-2 py-6 text-center text-sm text-slate-400">No contacts match.</td></tr>
              )}
            </tbody>
          </table>
          <div className="flex items-center justify-between border-t border-slate-100 px-2 py-1 text-xs text-slate-500">
            <span>{loading ? "Loading…" : total != null ? `${n(offset + 1)}–${n(Math.min(offset + PAGE, total))} of ${n(total)}` : ""}</span>
            <span className="flex gap-2">
              <button disabled={offset === 0 || loading} onClick={() => load(applied, Math.max(0, offset - PAGE))} className="rounded border border-slate-300 px-2 py-1 disabled:opacity-40">‹ Prev</button>
              <button disabled={loading || (total != null && offset + PAGE >= total)} onClick={() => load(applied, offset + PAGE)} className="rounded border border-slate-300 px-2 py-1 disabled:opacity-40">Next ›</button>
            </span>
          </div>
        </div>

        {/* Totals + provenance (below the work area — context, not controls) */}
        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {[
            ["People", t?.total], ["With email", t?.with_email], ["Verified email", t?.verified],
            ["With phone", t?.with_phone], ["Companies", t?.companies], ["Unsubscribed", t?.unsubscribed],
          ].map(([label, v]) => (
            <div key={label as string} className="rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
              <div className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">{label as string}</div>
              <div className="mt-1 text-xl font-bold text-slate-900">{n(v as number | null | undefined)}</div>
            </div>
          ))}
        </div>

        {stats && stats.by_source.length > 0 && (
          <div className="mt-4">
            <button
              onClick={() => setShowSources((v) => !v)}
              className="flex w-full items-center justify-between rounded-xl border border-slate-200 bg-white px-4 py-2.5 shadow-sm transition hover:border-slate-300"
            >
              <span className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-slate-600">
                <span className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">Where it came from</span>
                {["apollo", "campaign", "agent"].map((s) => {
                  const k = stats.by_source.filter((r) => r.source === s).reduce((a, r) => a + r.n, 0);
                  return k ? <span key={s}>{SOURCE_LABEL[s]} <b className="text-slate-900">{n(k)}</b></span> : null;
                })}
                <span className="hidden sm:inline text-slate-400">
                  ≈ {n(stats.by_source.reduce((a, r) => a + Number(r.credits_est || 0), 0))} Apollo credits (estimate: 1 per revealed email)
                </span>
              </span>
              <span className="text-[11px] font-medium text-brand">{showSources ? "collapse ▴" : "details ▾"}</span>
            </button>
            {showSources && (
              <div className="mt-3 grid gap-3 lg:grid-cols-3">
                <div className="rounded-xl border border-slate-200 bg-white p-3 shadow-sm lg:col-span-2">
                  <table className="w-full text-xs">
                    <thead className="text-left font-mono text-[10px] uppercase tracking-widest text-slate-500">
                      <tr><th className="py-1">Source</th><th>Campaign / segment</th><th className="text-right">People</th><th className="text-right">Credits ≈</th><th className="text-right">First</th><th className="text-right">Last</th></tr>
                    </thead>
                    <tbody>
                      {stats.by_source.map((r, i) => (
                        <tr key={i} className="border-t border-slate-100">
                          <td className="py-1">{SOURCE_LABEL[r.source] ?? r.source}</td>
                          <td className="text-slate-600">{r.campaign || "—"}</td>
                          <td className="text-right font-semibold">{n(r.n)}</td>
                          <td className="text-right">{n(r.credits_est)}</td>
                          <td className="text-right text-slate-500">{day(r.first_at)}</td>
                          <td className="text-right text-slate-500">{day(r.last_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
                  <div className="mb-1 font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">By country</div>
                  {stats.by_country.map((c) => (
                    <div key={c.country} className="flex justify-between border-t border-slate-100 py-1 text-xs">
                      <button className="text-left text-slate-700 hover:text-brand" onClick={() => apply({ ...EMPTY, country: c.country })}>
                        {c.country}
                      </button>
                      <span className="font-semibold">{n(c.n)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
