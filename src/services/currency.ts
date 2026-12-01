/**
 * Converts a foreign-currency amount to rupees at today's rate.
 *
 * Sources, in order: exchangerate-api.com (every currency), Frankfurter (the
 * ECB's ~30 currencies), then the latest USD rate stored in fx_rates. There is
 * no hard-coded table: a stale constant is a silent error. When no source has
 * a rate the amount is kept 1:1 and `estimated` is set, so the caller can flag
 * the transaction for review instead of trusting it.
 */
import { supabase } from "./supabase.js";

/** Rupees per one unit of each currency. */
type Rates = Record<string, number>;

export interface CurrencyDeps {
  fetchJson: (url: string) => Promise<unknown>;
  latestStoredRate: (currency: string) => Promise<number | null>;
  now: () => number;
}

export interface Conversion {
  amountINR: number;
  rate: number;
  source: "live" | "ecb" | "stored" | "none";
  /** No rate was found; amountINR is the foreign amount unchanged. */
  estimated: boolean;
}

const CACHE_MS = 60 * 60 * 1000;

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function latestStoredRate(currency: string): Promise<number | null> {
  const { data, error } = await supabase
    .from("fx_rates")
    .select("inr_per_unit")
    .eq("currency", currency)
    .order("rate_date", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  const rate = Number(data.inr_per_unit);
  return rate > 0 ? rate : null;
}

const defaultDeps: CurrencyDeps = { fetchJson, latestStoredRate, now: () => Date.now() };

/** Inverts rates quoted from INR ("1 INR = x units") into rupees per unit. */
function fromInrQuotes(quotes: unknown): Rates {
  const rates: Rates = {};
  if (!quotes || typeof quotes !== "object") return rates;
  for (const [currency, perInr] of Object.entries(quotes as Record<string, unknown>)) {
    if (typeof perInr === "number" && perInr > 0) rates[currency.toUpperCase()] = 1 / perInr;
  }
  return rates;
}

export function createCurrencyConverter(deps: CurrencyDeps = defaultDeps) {
  const cache: { live?: { rates: Rates; at: number }; ecb?: { rates: Rates; at: number } } = {};

  async function cached(kind: "live" | "ecb", url: string, pick: (body: unknown) => unknown): Promise<Rates> {
    const hit = cache[kind];
    if (hit && deps.now() - hit.at < CACHE_MS) return hit.rates;
    try {
      const rates = fromInrQuotes(pick(await deps.fetchJson(url)));
      if (Object.keys(rates).length === 0) return {};
      cache[kind] = { rates, at: deps.now() };
      return rates;
    } catch (error) {
      console.warn(`[Currency] ${kind} rates unavailable:`, (error as Error).message);
      return {};
    }
  }

  return async function convertToINR(amount: number, currency: string): Promise<Conversion> {
    const code = currency.toUpperCase();
    if (code === "INR") return { amountINR: amount, rate: 1, source: "live", estimated: false };

    const found = async (): Promise<{ rate: number; source: Conversion["source"] } | null> => {
      const live = await cached("live", "https://api.exchangerate-api.com/v4/latest/INR", (b) => (b as { rates?: unknown })?.rates);
      if (live[code]) return { rate: live[code], source: "live" };
      const ecb = await cached("ecb", "https://api.frankfurter.dev/v1/latest?base=INR", (b) => (b as { rates?: unknown })?.rates);
      if (ecb[code]) return { rate: ecb[code], source: "ecb" };
      const stored = await deps.latestStoredRate(code);
      return stored ? { rate: stored, source: "stored" } : null;
    };

    const hit = await found();
    if (!hit) {
      console.warn(`[Currency] No rate for ${code}; keeping the amount unconverted and flagging it for review`);
      return { amountINR: amount, rate: 1, source: "none", estimated: true };
    }
    return { amountINR: Math.round(amount * hit.rate * 100) / 100, rate: hit.rate, source: hit.source, estimated: false };
  };
}

export const convertToINR = createCurrencyConverter();

/**
 * Check if a currency is foreign (not INR)
 */
export function isForeignCurrency(currency: string | null | undefined): boolean {
  if (!currency) return false;
  return currency.toUpperCase() !== "INR";
}
