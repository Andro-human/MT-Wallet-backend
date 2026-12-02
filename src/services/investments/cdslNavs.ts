import { supabase } from "../supabase.js";
import { parseNavAll } from "./navRefresh.js";
import { backfillAfterImport, parseMfapi, type PricePoint } from "./priceBackfill.js";

/**
 * Prices each costed CDSL movement at the NAV its estimate uses, on the
 * movement row itself. A credit lands the business day after allotment, so it
 * takes the latest NAV strictly before its date; a redemption is dated the day
 * it was priced, so it takes that day's NAV. No NAV within reach leaves it null;
 * a NAV not yet published leaves the row unchecked, to be tried again.
 */

export interface UncheckedMovement {
  id: string;
  user_id: string;
  isin: string;
  txn_date: string;
  kind: "settlement_credit" | "redemption";
}

export interface CdslNavDeps {
  unchecked: (since: string) => Promise<UncheckedMovement[]>;
  /** AMFI codes already on the owners' fund assets, by ISIN. */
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

export async function fillCdslNavs(deps: CdslNavDeps = liveDeps, today = new Date()): Promise<{ checked: number; priced: number }> {
  if (running) return { checked: 0, priced: 0 };
  running = true;
  try {
    const since = new Date(today.getTime() - LOOKBACK_DAYS * DAY_MS).toISOString().slice(0, 10);
    const rows = await deps.unchecked(since);
    if (rows.length === 0) return { checked: 0, priced: 0 };

    const isins = [...new Set(rows.map((r) => r.isin))];
    const codes = await deps.knownCodes(isins);
    if (isins.some((isin) => !codes.has(isin))) {
      for (const [isin, nav] of parseNavAll(await deps.fetchNavAll())) {
        if (!codes.has(isin)) codes.set(isin, nav.amfi_code);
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
    return { checked: updates.length, priced };
  } finally {
    running = false;
  }
}

const liveDeps: CdslNavDeps = {
  unchecked: async (since) => {
    const { data, error } = await supabase
      .from("depository_movements")
      .select("id, user_id, isin, txn_date, kind")
      .is("nav_checked_at", null)
      .in("kind", ["settlement_credit", "redemption"])
      .gte("txn_date", since)
      .order("txn_date")
      .limit(500);
    if (error) throw new Error("CDSL movement lookup failed");
    return (data ?? []) as UncheckedMovement[];
  },
  knownCodes: async (isins) => {
    const { data, error } = await supabase.from("assets").select("isin, amfi_code").in("isin", isins).not("amfi_code", "is", null);
    if (error) throw new Error("fund code lookup failed");
    return new Map((data ?? []).map((a) => [a.isin as string, a.amfi_code as string]));
  },
  fetchNavAll: async () => {
    const res = await fetch("https://www.amfiindia.com/spages/NAVAll.txt", { signal: AbortSignal.timeout(30_000) });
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
