import { shouldFetch } from "./sourceTiming.js";
import * as store from "./store.js";
import { multiplyDecimal, roundDecimal } from "./units.js";

/**
 * Coin prices in INR from CoinDCX's public ticker (one keyless call for every
 * market). A coin without an INR market is priced through its USDT market and
 * USDTINR from the same response. The ticker's timestamp is the snapshot's,
 * not the last trade's, so a market with no 24h volume counts as halted: it
 * keeps repeating its last price.
 */

export const COINDCX_SOURCE_NAME = "coindcx";
const TICKER_URL = "https://api.coindcx.com/exchange/ticker";
const HOUR_MS = 60 * 60 * 1000;
const REFRESH_EVERY_MS = 6 * HOUR_MS;
const STALE_QUOTE_MS = 2 * 24 * HOUR_MS;

export interface TickerQuote {
  market: string;
  last_price: string | number;
  /** Traded in the last 24 hours. */
  volume?: string | number;
  /** Unix seconds, of the snapshot. */
  timestamp: number;
}

const istDate = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(ms));

/** A coin's INR price and its date, or null when no fresh market prices it. */
export function inrPriceFor(
  symbol: string,
  quotes: Map<string, TickerQuote>,
  now: Date,
): { price: string; date: string } | null {
  const fresh = (market: string) => {
    const q = quotes.get(market);
    if (!q || !Number.isFinite(q.timestamp)) return null;
    const at = q.timestamp * 1000;
    const price = roundDecimal(String(q.last_price), 12);
    if (!price || Number(price) <= 0 || !(Number(q.volume) > 0) || now.getTime() - at > STALE_QUOTE_MS) return null;
    return { price, at };
  };
  const direct = fresh(`${symbol}INR`);
  if (direct) return { price: roundDecimal(direct.price, 6)!, date: istDate(direct.at) };
  const viaUsdt = fresh(`${symbol}USDT`);
  const usdtInr = fresh("USDTINR");
  if (!viaUsdt || !usdtInr) return null;
  return {
    price: multiplyDecimal(viaUsdt.price, usdtInr.price, 6),
    date: istDate(Math.min(viaUsdt.at, usdtInr.at)),
  };
}

export interface CryptoDeps {
  listAssets: typeof store.listAssetsByPriceSource;
  assetIdsWithAnyPrice: typeof store.assetIdsWithAnyPrice;
  statuses: typeof store.getSourceStatuses;
  fetchTicker: () => Promise<TickerQuote[]>;
  upsertPrices: typeof store.upsertPrices;
  recordResult: typeof store.recordSourceResult;
  now: () => Date;
}

async function fetchTicker(): Promise<TickerQuote[]> {
  const response = await fetch(TICKER_URL, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`CoinDCX ticker returned HTTP ${response.status}`);
  const body = (await response.json()) as unknown;
  if (!Array.isArray(body)) throw new Error("CoinDCX ticker was not a list");
  return body as TickerQuote[];
}

const defaults: CryptoDeps = {
  listAssets: store.listAssetsByPriceSource,
  assetIdsWithAnyPrice: store.assetIdsWithAnyPrice,
  statuses: store.getSourceStatuses,
  fetchTicker,
  upsertPrices: store.upsertPrices,
  recordResult: store.recordSourceResult,
  now: () => new Date(),
};

/**
 * Fetches when the last success is over 6 hours old, or when a coin was added
 * since the last attempt. `force` skips the wait, for the refresh right after
 * an import, unless the source was tried in the last few minutes.
 */
export async function refreshCryptoPrices(
  deps: CryptoDeps = defaults,
  force = false,
): Promise<{ fetched: boolean; priced: number; missing: number }> {
  const now = deps.now();
  const assets = (await deps.listAssets(COINDCX_SOURCE_NAME)).filter((a) => a.ticker);
  if (assets.length === 0) return { fetched: false, priced: 0, missing: 0 };
  const [status] = (await deps.statuses(COINDCX_SOURCE_NAME)).filter((s) => s.source === COINDCX_SOURCE_NAME);
  const priced = await deps.assetIdsWithAnyPrice(assets.map((a) => a.id));
  if (!shouldFetch({ status, now, intervalMs: REFRESH_EVERY_MS, force, assets, priced })) return { fetched: false, priced: 0, missing: 0 };

  let quotes: Map<string, TickerQuote>;
  try {
    quotes = new Map((await deps.fetchTicker()).map((q) => [String(q.market).toUpperCase(), q]));
    if (quotes.size === 0) throw new Error("CoinDCX ticker was empty");
  } catch (err) {
    await deps.recordResult(COINDCX_SOURCE_NAME, (err as Error).message, now);
    throw err;
  }
  const rows = assets.flatMap((a) => {
    const p = inrPriceFor(a.ticker!.toUpperCase(), quotes, now);
    return p ? [{ asset_id: a.id, price_date: p.date, price: p.price, source: COINDCX_SOURCE_NAME, currency: "INR" }] : [];
  });
  await deps.upsertPrices(rows);
  await deps.recordResult(COINDCX_SOURCE_NAME, null, now);
  return { fetched: true, priced: rows.length, missing: assets.length - rows.length };
}
