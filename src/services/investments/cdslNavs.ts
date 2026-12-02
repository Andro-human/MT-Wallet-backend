import { supabase } from "../supabase.js";
import { isEtfCategory, parseNavAll, type AmfiNav } from "./navRefresh.js";
import { backfillAfterImport, parseMfapi, type PricePoint } from "./priceBackfill.js";

/**
 * Prices each costed CDSL movement at the NAV its estimate uses, on the
 * movement row itself. A credit lands the business day after allotment, and an
 * early pay-in the business day after the sale, so both take the latest NAV
 * strictly before their date; a redemption is dated the day it was priced, so
 * it takes that day's NAV. No NAV within reach leaves it null;
 * a NAV not yet published leaves the row unchecked, to be tried again.
 *
 * It also creates the asset for a fund CDSL holds in demat that no import has
 * seen yet, keyed as the CAS keys funds. CDSL lists ETFs among mutual funds,
 * so only a scheme AMFI files under a non-ETF heading becomes a fund.
 */

export interface FundCandidate {
  user_id: string;
  isin: string;
  name: string;
}

export interface UncheckedMovement {
  id: string;
  user_id: string;
  isin: string;
  txn_date: string;
  kind: "settlement_credit" | "redemption" | "early_payin";
}

export interface CdslNavDeps {
  /** Demat fund holdings in recent statements whose ISIN the owner has no asset for. */
  fundCandidates: () => Promise<FundCandidate[]>;
  createFunds: (funds: (FundCandidate & { amfi_code: string })[]) => Promise<void>;
  unchecked: (since: string) => Promise<UncheckedMovement[]>;
  /** AMFI codes already on the owners' fund assets, by ISIN. ETFs are never estimated, so they get no code and no fetch. */
  knownCodes: (isins: string[]) => Promise<Map<string, string>>;
  fetchNavAll: () => Promise<string>;
  mfapi: (amfiCode: string) => Promise<PricePoint[]>;
  save: (rows: { id: string; nav: string | null; nav_date: string | null }[]) => Promise<void>;
  afterSave: (userIds: string[]) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
}

/** A credit's NAV may be this many days older than the credit before it is too stale to use. */
const MAX_NAV_GAP_DAYS = 5;
const LOOKBACK_DAYS = 400;
const MFAPI_GAP_MS = 300;
const DAY_MS = 86_400_000;

const days = (from: string, to: string) => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS;

export function navFor(series: PricePoint[], movement: Pick<UncheckedMovement, "txn_date" | "kind">): PricePoint | null {
  if (movement.kind === "redemption") return series.find((p) => p.date === movement.txn_date) ?? null;
  let best: PricePoint | null = null;
  for (const p of series) {
    if (p.date < movement.txn_date && (!best || p.date > best.date)) best = p;
  }
  return best && days(best.date, movement.txn_date) <= MAX_NAV_GAP_DAYS ? best : null;
}

let running = false;

export async function fillCdslNavs(
  deps: CdslNavDeps = liveDeps,
  today = new Date(),
): Promise<{ created: number; checked: number; priced: number }> {
  if (running) return { created: 0, checked: 0, priced: 0 };
  running = true;
  try {
    let navAll: Map<string, AmfiNav> | null = null;
    const amfi = async () => (navAll ??= parseNavAll(await deps.fetchNavAll()));

    let created = 0;
    const candidates = await deps.fundCandidates();
    if (candidates.length > 0) {
      const navs = await amfi();
      const funds = candidates.flatMap((c) => {
        const nav = navs.get(c.isin);
        return nav && !isEtfCategory(nav.category) ? [{ ...c, name: nav.name || c.name, amfi_code: nav.amfi_code }] : [];
      });
      if (funds.length > 0) await deps.createFunds(funds);
      created = funds.length;
    }

    const since = new Date(today.getTime() - LOOKBACK_DAYS * DAY_MS).toISOString().slice(0, 10);
    const rows = await deps.unchecked(since);
    if (rows.length === 0) return { created, checked: 0, priced: 0 };

    const isins = [...new Set(rows.map((r) => r.isin))];
    const codes = await deps.knownCodes(isins);
    if (isins.some((isin) => !codes.has(isin))) {
      for (const [isin, nav] of await amfi()) {
        if (!codes.has(isin) && !isEtfCategory(nav.category)) codes.set(isin, nav.amfi_code);
      }
    }

    const updates: { id: string; nav: string | null; nav_date: string | null }[] = [];
    const users = new Set<string>();
    let priced = 0;
    for (const [i, isin] of isins.entries()) {
      const mine = rows.filter((r) => r.isin === isin);
      const code = codes.get(isin);
      let series: PricePoint[] = [];
      if (code) {
        if (i > 0) await deps.sleep(MFAPI_GAP_MS);
        try {
          series = await deps.mfapi(code);
        } catch {
          continue;
        }
      }
      const latest = series.reduce((m, p) => (p.date > m ? p.date : m), "");
      for (const r of mine) {
        const nav = navFor(series, r);
        if (!nav && code && latest < r.txn_date) continue;
        if (nav) priced += 1;
        updates.push({ id: r.id, nav: nav?.price ?? null, nav_date: nav?.date ?? null });
        users.add(r.user_id);
      }
    }
    if (updates.length > 0) {
      await deps.save(updates);
      await deps.afterSave([...users]);
    }
    return { created, checked: updates.length, priced };
  } finally {
    running = false;
  }
}

/** Statements this recent can hold a fund the ledger has not seen. */
const CANDIDATE_DAYS = 100;

const liveDeps: CdslNavDeps = {
  fundCandidates: async () => {
    const since = new Date(Date.now() - CANDIDATE_DAYS * DAY_MS).toISOString().slice(0, 10);
    const { data: held, error } = await supabase
      .from("depository_holdings")
      .select("user_id, isin, name")
      .eq("security_type", "mutual_fund")
      .neq("account_ref", "folios")
      .gt("units", 0)
      .gte("period_end", since)
      .limit(2000);
    if (error) throw new Error("CDSL holdings lookup failed");
    if (!held || held.length === 0) return [];
    const { data: known, error: assetError } = await supabase
      .from("assets")
      .select("user_id, isin")
      .in("isin", [...new Set(held.map((h) => h.isin as string))]);
    if (assetError) throw new Error("asset lookup failed");
    const seen = new Set((known ?? []).map((a) => `${a.user_id}|${a.isin}`));
    const out = new Map<string, FundCandidate>();
    for (const h of held as FundCandidate[]) {
      const key = `${h.user_id}|${h.isin}`;
      if (!seen.has(key) && !out.has(key)) out.set(key, h);
    }
    return [...out.values()];
  },
  createFunds: async (funds) => {
    const { error } = await supabase.from("assets").upsert(
      funds.map((f) => ({
        user_id: f.user_id,
        asset_class: "mutual_fund",
        name: f.name,
        identity_key: `isin:${f.isin}`,
        isin: f.isin,
        amfi_code: f.amfi_code,
        currency: "INR",
        price_source: "amfi",
      })),
      { onConflict: "user_id,identity_key", ignoreDuplicates: true },
    );
    if (error) throw new Error("fund asset insert failed");
  },
  unchecked: async (since) => {
    const { data, error } = await supabase
      .from("depository_movements")
      .select("id, user_id, isin, txn_date, kind")
      .is("nav_checked_at", null)
      .in("kind", ["settlement_credit", "redemption", "early_payin"])
      .gte("txn_date", since)
      .order("txn_date")
      .limit(500);
    if (error) throw new Error("CDSL movement lookup failed");
    return (data ?? []) as UncheckedMovement[];
  },
  knownCodes: async (isins) => {
    const { data, error } = await supabase
      .from("assets")
      .select("isin, amfi_code")
      .in("isin", isins)
      .eq("asset_class", "mutual_fund")
      .not("amfi_code", "is", null);
    if (error) throw new Error("fund code lookup failed");
    return new Map((data ?? []).map((a) => [a.isin as string, a.amfi_code as string]));
  },
  fetchNavAll: async () => {
    const res = await fetch("https://www.amfiindia.com/spages/NAVAll.txt", {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`AMFI NAV file returned ${res.status}`);
    return res.text();
  },
  mfapi: async (code) => {
    const res = await fetch(`https://api.mfapi.in/mf/${encodeURIComponent(code)}`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`mfapi returned ${res.status}`);
    return parseMfapi(await res.json());
  },
  save: async (rows) => {
    const checkedAt = new Date().toISOString();
    for (const r of rows) {
      const { error } = await supabase
        .from("depository_movements")
        .update({ nav: r.nav, nav_date: r.nav_date, nav_checked_at: checkedAt })
        .eq("id", r.id);
      if (error) throw new Error("CDSL NAV update failed");
    }
  },
  afterSave: async (userIds) => {
    for (const userId of userIds) await backfillAfterImport(userId);
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
