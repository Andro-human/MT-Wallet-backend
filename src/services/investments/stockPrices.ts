import { env } from "../../config/env.js";
import * as store from "./store.js";
import { fetchUsdInrRange } from "./fx.js";
import { lastAttempt, shouldFetch } from "./sourceTiming.js";
import { roundDecimal } from "./units.js";
import { unzip } from "./xlsx.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36";

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

// ---------------------------------------------------------------- NSE

export interface NsePrice {
  price: string;
  date: string;
}

/**
 * NSE's daily bhavcopy (2024 format). One row per instrument and series; an
 * ISIN can appear in several series, so the EQ row wins.
 */
export function parseBhavcopy(csv: string): Map<string, NsePrice> {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim() !== "");
  const header = (lines.shift() ?? "").split(",");
  const col = (name: string) => header.indexOf(name);
  const [iIsin, iClose, iDate, iSeries] = [col("ISIN"), col("ClsPric"), col("TradDt"), col("SctySrs")];
  if ([iIsin, iClose, iDate, iSeries].some((i) => i < 0)) throw new Error("bhavcopy header not recognised");

  const out = new Map<string, NsePrice & { series: string }>();
  for (const line of lines) {
    const cells = line.split(",");
    const isin = cells[iIsin];
    const price = roundDecimal(cells[iClose], 6);
    const date = cells[iDate];
    const series = cells[iSeries];
    if (!/^IN[A-Z0-9]{10}$/.test(isin) || !price || Number(price) <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const seen = out.get(isin);
    if (!seen || (seen.series !== "EQ" && series === "EQ")) out.set(isin, { price, date, series });
  }
  return new Map([...out].map(([isin, p]) => [isin, { price: p.price, date: p.date }]));
}

/** The latest bhavcopy published on or before `today` (IST), looking back a week. */
async function fetchLatestBhavcopy(today: Date): Promise<string> {
  for (let back = 0; back < 7; back++) {
    const day = new Date(today.getTime() + 5.5 * HOUR_MS - back * DAY_MS);
    const ymd = isoDay(day).replace(/-/g, "");
    const url = `https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_${ymd}_F_0000.csv.zip`;
    const response = await fetch(url, { headers: { "User-Agent": BROWSER_UA }, signal: AbortSignal.timeout(30_000) });
    if (response.status === 404) continue;
    if (!response.ok) throw new Error(`NSE bhavcopy returned HTTP ${response.status}`);
    const entries = unzip(new Uint8Array(await response.arrayBuffer()));
    const csv = [...entries.entries()].find(([name]) => name.toLowerCase().endsWith(".csv"))?.[1];
    if (!csv) throw new Error("NSE bhavcopy zip had no CSV");
    return csv.toString("utf8");
  }
  throw new Error("No NSE bhavcopy found in the last 7 days");
}

export interface NseDeps {
  listAssets: typeof store.listAssetsByPriceSource;
  assetIdsWithAnyPrice: typeof store.assetIdsWithAnyPrice;
  statuses: typeof store.getSourceStatuses;
  fetchCsv: (today: Date) => Promise<string>;
  upsertPrices: typeof store.upsertPrices;
  recordResult: typeof store.recordSourceResult;
  now: () => Date;
}

const nseDefaults: NseDeps = {
  listAssets: store.listAssetsByPriceSource,
  assetIdsWithAnyPrice: store.assetIdsWithAnyPrice,
  statuses: store.getSourceStatuses,
  fetchCsv: fetchLatestBhavcopy,
  upsertPrices: store.upsertPrices,
  recordResult: store.recordSourceResult,
  now: () => new Date(),
};

/** Fetches when the last success is over 6 hours old, or when a stock was added since the last attempt. */
export async function refreshNsePrices(deps: NseDeps = nseDefaults, force = false): Promise<{ fetched: boolean; priced: number; missing: number }> {
  const now = deps.now();
  const assets = (await deps.listAssets("nse")).filter((a) => a.isin);
  if (assets.length === 0) return { fetched: false, priced: 0, missing: 0 };
  const [status] = (await deps.statuses("nse")).filter((s) => s.source === "nse");
  const priced = await deps.assetIdsWithAnyPrice(assets.map((a) => a.id));
  if (!shouldFetch({ status, now, intervalMs: 6 * HOUR_MS, force, assets, priced })) return { fetched: false, priced: 0, missing: 0 };

  let prices: Map<string, NsePrice>;
  try {
    prices = parseBhavcopy(await deps.fetchCsv(now));
    if (prices.size === 0) throw new Error("NSE bhavcopy had no readable rows");
  } catch (err) {
    await deps.recordResult("nse", (err as Error).message, now);
    throw err;
  }
  const rows = assets.flatMap((a) => {
    const p = prices.get(a.isin!);
    return p ? [{ asset_id: a.id, price_date: p.date, price: p.price, source: "nse", currency: "INR" }] : [];
  });
  await deps.upsertPrices(rows);
  await deps.recordResult("nse", null, now);
  return { fetched: true, priced: rows.length, missing: assets.length - rows.length };
}

// ------------------------------------------------------- Alpha Vantage

/** Free tier allows 25 calls a day; a margin is kept for manual checks. */
const ALPHA_DAILY_CALLS = 20;
/** The free tier also refuses bursts: calls one second apart were refused on the 4th. */
const ALPHA_CALL_SPACING_MS = 13_000;
/** Longer than a full run (20 calls x spacing), so a second instance cannot overlap. */
const ALPHA_LEASE_MS = 10 * 60 * 1000;
const DAILY_LIMIT_ERROR = "daily limit";
/** US and London both close by 21:00 UTC; after 22:00 the day's close is in. */
const ALPHA_AFTER_UTC_HOUR = 22;

export type AlphaResult =
  | { kind: "prices"; rows: { date: string; close: string }[] }
  | { kind: "limited"; daily: boolean }
  | { kind: "error"; message: string };

/**
 * Alpha Vantage reports limits as HTTP 200 with an Information or Note body.
 * Only a reply naming the daily cap ends the day; anything else (a burst
 * refusal) ends this run and the next tick tries again.
 */
export function parseAlphaDaily(body: unknown): AlphaResult {
  const json = (body ?? {}) as Record<string, unknown>;
  const notice = typeof json.Information === "string" ? json.Information : typeof json.Note === "string" ? json.Note : null;
  if (notice !== null) return { kind: "limited", daily: /per day|daily/i.test(notice) };
  if (typeof json["Error Message"] === "string") return { kind: "error", message: "symbol not recognised" };
  const series = json["Time Series (Daily)"] as Record<string, Record<string, string>> | undefined;
  if (!series || typeof series !== "object") return { kind: "error", message: "no time series in response" };
  const rows = Object.entries(series)
    .map(([date, bar]) => ({ date, close: roundDecimal(bar?.["4. close"], 6) }))
    .filter((r): r is { date: string; close: string } => /^\d{4}-\d{2}-\d{2}$/.test(r.date) && !!r.close && Number(r.close) > 0);
  return rows.length > 0 ? { kind: "prices", rows } : { kind: "error", message: "empty time series" };
}

export const alphaSymbol = (ticker: string, exchange: string | null) =>
  exchange === "LSE" ? `${ticker}.LON` : ticker;

async function fetchAlphaDaily(symbol: string): Promise<unknown> {
  const url = `https://www.alphavantage.co/query?function=TIME_SERIES_DAILY&symbol=${encodeURIComponent(symbol)}&apikey=${encodeURIComponent(env.alphaVantageApiKey)}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Alpha Vantage returned HTTP ${response.status}`);
  return response.json();
}

export interface AlphaDeps {
  listAssets: typeof store.listAssetsByPriceSource;
  soldOut: typeof store.soldOutAssetIds;
  assetIdsWithAnyPrice: typeof store.assetIdsWithAnyPrice;
  statuses: typeof store.getSourceStatuses;
  fetchDaily: (symbol: string) => Promise<unknown>;
  upsertPrices: typeof store.upsertPrices;
  recordResult: typeof store.recordSourceResult;
  hasKey: () => boolean;
  claimLease: typeof store.claimLease;
  /** Adds one call to the UTC day's count and returns the new count. */
  countCall: (day: string) => Promise<number>;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
}

const alphaDefaults: AlphaDeps = {
  listAssets: store.listAssetsByPriceSource,
  soldOut: store.soldOutAssetIds,
  assetIdsWithAnyPrice: store.assetIdsWithAnyPrice,
  statuses: store.getSourceStatuses,
  fetchDaily: fetchAlphaDaily,
  upsertPrices: store.upsertPrices,
  recordResult: store.recordSourceResult,
  hasKey: () => env.alphaVantageApiKey !== "",
  claimLease: store.claimLease,
  countCall: (day) => store.countApiCall("alphavantage", day),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => new Date(),
};

/**
 * One call per ticker, whoever holds it, after each day's close, plus one
 * earlier call for a ticker with an unpriced holding; that early call does not use up the
 * after-close one, or the day's close is never fetched. Every request is
 * counted in the database before it is sent, so restarts, both instances and
 * refused calls all spend the same daily budget; a rate-limit reply stops the
 * run. Tickers go in order of their last attempt, so none is starved.
 */
export async function refreshAlphaPrices(deps: AlphaDeps = alphaDefaults): Promise<{ calls: number; priced: number }> {
  if (!deps.hasKey()) return { calls: 0, priced: 0 };
  const listed = (await deps.listAssets("alphavantage")).filter((a) => a.ticker);
  const soldOut = listed.length === 0 ? new Set<string>() : await deps.soldOut(listed.map((a) => a.id));
  const assets = listed.filter((a) => !soldOut.has(a.id));
  if (assets.length === 0) return { calls: 0, priced: 0 };

  const now = deps.now();
  const today = isoDay(now);
  const statuses = await deps.statuses("alphavantage");
  const triedToday = (s: store.SourceStatus) =>
    (s.lastSuccess && isoDay(s.lastSuccess) === today) || (s.lastError && isoDay(s.lastError) === today);
  const limitedToday = statuses.some(
    (s) => s.source === "alphavantage" && s.lastError && isoDay(s.lastError) === today && s.lastErrorMessage === DAILY_LIMIT_ERROR,
  );
  if (limitedToday) return { calls: 0, priced: 0 };

  const priced = await deps.assetIdsWithAnyPrice(assets.map((a) => a.id));
  const closeMark = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), ALPHA_AFTER_UTC_HOUR);
  const afterClose = now.getTime() >= closeMark;
  const triedSinceClose = (s: store.SourceStatus) =>
    (s.lastSuccess !== null && s.lastSuccess.getTime() >= closeMark) || (s.lastError !== null && s.lastError.getTime() >= closeMark);
  const groups = new Map<string, store.PricedAsset[]>();
  for (const asset of assets) {
    const symbol = alphaSymbol(asset.ticker!, asset.exchange);
    groups.set(symbol, [...(groups.get(symbol) ?? []), asset]);
  }
  const statusOf = (symbol: string) => statuses.find((s) => s.source === `alphavantage:${symbol}`);
  const due = [...groups]
    .filter(([symbol, held]) => {
      const status = statusOf(symbol);
      if (afterClose) return !(status && triedSinceClose(status));
      return held.some((a) => !priced.has(a.id)) && !(status && triedToday(status));
    })
    .map(([symbol, held]) => ({ symbol, held, tried: lastAttempt(statusOf(symbol)) }))
    .sort((a, b) => a.tried - b.tried);
  if (due.length === 0) return { calls: 0, priced: 0 };
  if (!(await deps.claimLease("alphavantage", ALPHA_LEASE_MS))) return { calls: 0, priced: 0 };

  let calls = 0;
  let pricedCount = 0;
  for (const { symbol, held } of due) {
    const key = `alphavantage:${symbol}`;
    if (calls > 0) await deps.sleep(ALPHA_CALL_SPACING_MS);
    if ((await deps.countCall(today)) > ALPHA_DAILY_CALLS) break;
    calls += 1;
    let result: AlphaResult;
    try {
      result = parseAlphaDaily(await deps.fetchDaily(symbol));
    } catch (err) {
      result = { kind: "error", message: (err as Error).message };
    }
    if (result.kind === "limited") {
      await deps.recordResult("alphavantage", result.daily ? DAILY_LIMIT_ERROR : "burst limit");
      break;
    }
    if (result.kind === "error") {
      await deps.recordResult(key, result.message);
      continue;
    }
    const rows = result.rows;
    await deps.upsertPrices(
      held.flatMap((asset) =>
        rows.map((r) => ({ asset_id: asset.id, price_date: r.date, price: r.close, source: "alphavantage", currency: "USD" })),
      ),
    );
    await deps.recordResult(key, null);
    pricedCount += held.length;
  }
  return { calls, priced: pricedCount };
}

// ------------------------------------------------------------- USD/INR

export interface FxRefreshDeps {
  hasUsdAssets: () => Promise<boolean>;
  statuses: typeof store.getSourceStatuses;
  fetchRange: typeof fetchUsdInrRange;
  save: typeof store.upsertFxRates;
  recordResult: typeof store.recordSourceResult;
  now: () => Date;
}

const fxDefaults: FxRefreshDeps = {
  hasUsdAssets: async () => (await store.listAssetsByPriceSource("alphavantage")).length > 0,
  statuses: store.getSourceStatuses,
  fetchRange: fetchUsdInrRange,
  save: store.upsertFxRates,
  recordResult: store.recordSourceResult,
  now: () => new Date(),
};

/** Keeps the last two weeks of published USD/INR rates, refreshed every 6 hours. */
export async function refreshUsdInr(deps: FxRefreshDeps = fxDefaults, force = false): Promise<{ fetched: boolean; saved: number }> {
  if (!(await deps.hasUsdAssets())) return { fetched: false, saved: 0 };
  const now = deps.now();
  const [status] = (await deps.statuses("frankfurter")).filter((s) => s.source === "frankfurter");
  if (!shouldFetch({ status, now, intervalMs: 6 * HOUR_MS, force })) return { fetched: false, saved: 0 };
  try {
    const published = await deps.fetchRange(isoDay(new Date(now.getTime() - 14 * DAY_MS)), isoDay(now));
    await deps.save(
      [...published].map(([rate_date, inr_per_unit]) => ({ currency: "USD", rate_date, inr_per_unit, source: "frankfurter" })),
    );
    await deps.recordResult("frankfurter", null, now);
    return { fetched: true, saved: published.size };
  } catch (err) {
    await deps.recordResult("frankfurter", (err as Error).message, now);
    throw err;
  }
}
