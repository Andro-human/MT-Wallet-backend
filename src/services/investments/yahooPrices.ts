import { FORCED_GAP_MS, lastAttempt } from "./sourceTiming.js";
import * as store from "./store.js";
import { roundDecimal } from "./units.js";

/**
 * Live quotes for US and London holdings, used only by the refresh button.
 * Yahoo's chart endpoint is unofficial and keyless, so it may break or block
 * without notice; Alpha Vantage stays the nightly source of record. A quote
 * is saved under its market's trading date, so Alpha's close for that date
 * replaces it, and a date Alpha has already closed is never overwritten.
 */

export const YAHOO_SOURCE = "yahoo";
const REQUEST_TIMEOUT_MS = 10_000;
/** Parallel requests stalled past 10s in testing; one at a time each answered in under half a second. */
const HOSTS = ["query1", "query2"];

export const yahooSymbol = (ticker: string, exchange: string | null) =>
  exchange === "LSE" ? `${ticker}.L` : ticker;

export interface YahooQuote {
  price: string;
  currency: string;
  date: string;
}

const dateIn = (timeZone: string, ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date(ms));

/** The quote in a v8 chart reply, or null when it is missing or malformed. */
export function parseYahooChart(body: unknown): YahooQuote | null {
  const meta = (body as { chart?: { result?: { meta?: Record<string, unknown> }[] } })?.chart?.result?.[0]?.meta;
  if (!meta) return null;
  const { regularMarketPrice, currency, regularMarketTime, exchangeTimezoneName } = meta;
  if (typeof regularMarketPrice !== "number" || !(regularMarketPrice > 0)) return null;
  if (typeof currency !== "string" || typeof regularMarketTime !== "number" || typeof exchangeTimezoneName !== "string") return null;
  const price = roundDecimal(String(regularMarketPrice), 6);
  if (!price) return null;
  try {
    return { price, currency, date: dateIn(exchangeTimezoneName, regularMarketTime * 1000) };
  } catch {
    return null;
  }
}

async function fetchYahooChart(symbol: string): Promise<unknown> {
  let lastError: unknown;
  for (const host of HOSTS) {
    try {
      const url = `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
      const response = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`Yahoo returned HTTP ${response.status}`);
      return await response.json();
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

export interface YahooDeps {
  listAssets: typeof store.listAssetsByPriceSource;
  soldOut: typeof store.soldOutAssetIds;
  latestPrices: typeof store.latestPrices;
  fetchChart: (symbol: string) => Promise<unknown>;
  upsertPrices: typeof store.upsertPrices;
  recordResult: typeof store.recordSourceResult;
  statuses: typeof store.getSourceStatuses;
  now: () => Date;
}

const defaults: YahooDeps = {
  listAssets: store.listAssetsByPriceSource,
  soldOut: store.soldOutAssetIds,
  latestPrices: store.latestPrices,
  fetchChart: fetchYahooChart,
  upsertPrices: store.upsertPrices,
  recordResult: store.recordSourceResult,
  statuses: store.getSourceStatuses,
  now: () => new Date(),
};

/** Saves what it can, then throws if any holding had no quote, so the button can say so. */
export async function refreshYahooQuotes(deps: YahooDeps = defaults): Promise<{ priced: number; skipped: number; failed: number }> {
  const listed = (await deps.listAssets("alphavantage")).filter((a) => a.ticker);
  const soldOut = listed.length === 0 ? new Set<string>() : await deps.soldOut(listed.map((a) => a.id));
  const assets = listed.filter((a) => !soldOut.has(a.id));
  if (assets.length === 0) return { priced: 0, skipped: 0, failed: 0 };
  const [status] = (await deps.statuses(YAHOO_SOURCE)).filter((s) => s.source === YAHOO_SOURCE);
  if (deps.now().getTime() - lastAttempt(status) < FORCED_GAP_MS) return { priced: 0, skipped: assets.length, failed: 0 };
  const latest = await deps.latestPrices(assets.map((a) => a.id));

  const rows: Parameters<typeof store.upsertPrices>[0] = [];
  let failed = 0;
  let skipped = 0;
  for (const asset of assets) {
    let quote: YahooQuote | null = null;
    try {
      quote = parseYahooChart(await deps.fetchChart(yahooSymbol(asset.ticker!, asset.exchange)));
    } catch {
      quote = null;
    }
    const stored = latest.get(asset.id);
    if (!quote) failed += 1;
    else if (quote.currency !== (asset.currency ?? "USD")) skipped += 1;
    else if (stored && stored.source !== YAHOO_SOURCE && stored.price_date >= quote.date) skipped += 1;
    else rows.push({ asset_id: asset.id, price_date: quote.date, price: quote.price, source: YAHOO_SOURCE, currency: quote.currency });
  }
  await deps.upsertPrices(rows);
  if (failed > 0) {
    await deps.recordResult(YAHOO_SOURCE, `no quote for ${failed} of ${assets.length} holding(s)`);
    throw new Error(`Yahoo had no quote for ${failed} holding(s)`);
  }
  await deps.recordResult(YAHOO_SOURCE, null);
  return { priced: rows.length, skipped, failed };
}
