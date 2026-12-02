import type { FxLookup, FxRate } from "./brokerNormalize.js";
import * as store from "./store.js";

const FRANKFURTER = "https://api.frankfurter.dev/v1";
/** ECB skips holidays; a trade more than this many days past the last published rate gets none. */
const MAX_GAP_DAYS = 7;
const DAY_MS = 86_400_000;

const shiftDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** USD/INR reference rates published between two dates, keyed by publication date. */
export async function fetchUsdInrRange(from: string, to: string): Promise<Map<string, string>> {
  const response = await fetch(`${FRANKFURTER}/${from}..${to}?base=USD&symbols=INR`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Frankfurter returned HTTP ${response.status}`);
  const body = (await response.json()) as { rates?: Record<string, { INR?: number }> };
  const out = new Map<string, string>();
  for (const [date, rates] of Object.entries(body.rates ?? {})) {
    if (typeof rates.INR === "number" && rates.INR > 0) out.set(date, String(rates.INR));
  }
  return out;
}

/** For each date, the latest rate published on or before it, within MAX_GAP_DAYS. */
export function pickRates(published: Map<string, string>, dates: string[]): Map<string, FxRate> {
  const days = [...published.keys()].sort();
  const out = new Map<string, FxRate>();
  for (const date of dates) {
    let chosen: string | null = null;
    for (const day of days) {
      if (day > date) break;
      chosen = day;
    }
    if (chosen && chosen >= shiftDays(date, -MAX_GAP_DAYS)) {
      out.set(date, { rate: published.get(chosen)!, rate_date: chosen });
    }
  }
  return out;
}

export interface FxDeps {
  fetchRange: typeof fetchUsdInrRange;
  save: typeof store.upsertFxRates;
}

const defaultDeps: FxDeps = { fetchRange: fetchUsdInrRange, save: store.upsertFxRates };

/** Rates for trade dates, fetched in one call and kept in fx_rates for the page and later imports. */
export function usdInrLookup(deps: FxDeps = defaultDeps): FxLookup {
  return async (dates) => {
    if (dates.length === 0) return new Map();
    const sorted = [...dates].sort();
    const published = await deps.fetchRange(shiftDays(sorted[0], -MAX_GAP_DAYS), sorted[sorted.length - 1]);
    await deps.save(
      [...published.entries()].map(([rate_date, inr_per_unit]) => ({ currency: "USD", rate_date, inr_per_unit, source: "frankfurter" })),
    );
    return pickRates(published, dates);
  };
}
