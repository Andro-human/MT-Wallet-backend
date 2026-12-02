import { supabase } from "../supabase.js";
import { fetchUsdInrRange } from "./fx.js";
import { parseBhavcopy } from "./stockPrices.js";
import * as store from "./store.js";
import { multiplyDecimal, roundDecimal } from "./units.js";
import { unzip } from "./xlsx.js";
import { yahooSymbol } from "./yahooPrices.js";

/**
 * One past price per month for every month an asset was held, so the growth
 * charts can value old holdings. Months run up to the last complete one; the
 * daily jobs own the current month. A month counts as priced when it already
 * has a row in its last week, and existing rows are never overwritten.
 *
 * Sources: mfapi.in NAV history (funds), NSE's archived bhavcopy by ISIN
 * (Indian stocks: official and unadjusted, which matches the ledger's actual
 * units, and it still lists delisted ISINs), Yahoo daily closes (US/LSE), and
 * CoinDCX daily candles (crypto). USD/INR comes from Frankfurter.
 */

export type PricePoint = { date: string; price: string };

export interface HistoryAsset {
  id: string;
  asset_class: string;
  name: string;
  isin: string | null;
  amfi_code: string | null;
  ticker: string | null;
  exchange: string | null;
  currency: string | null;
}

export interface LedgerUnits {
  asset_id: string;
  txn_date: string;
  units: number | string | null;
}

export const BACKFILL_CLASSES = ["mutual_fund", "in_stock", "us_stock", "crypto"] as const;
const HELD_EPSILON = 1e-6;
/** A row this close to a month's end already prices that month. */
const MONTH_END_WINDOW_DAYS = 7;
const DAY_MS = 86_400_000;
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36";
const NSE_MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

const shiftDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** yyyy-MM-dd of the month's last calendar day. */
export function monthEnd(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

export function nextMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

/** Months (yyyy-MM) at whose end each asset held units, up to and including `lastMonth`. */
export function heldMonths(rows: LedgerUnits[], lastMonth: string): Map<string, string[]> {
  const byAsset = new Map<string, LedgerUnits[]>();
  for (const r of rows) {
    const list = byAsset.get(r.asset_id) ?? [];
    list.push(r);
    byAsset.set(r.asset_id, list);
  }
  const out = new Map<string, string[]>();
  for (const [assetId, list] of byAsset) {
    list.sort((a, b) => a.txn_date.localeCompare(b.txn_date));
    const months: string[] = [];
    let units = 0;
    let i = 0;
    for (let month = list[0].txn_date.slice(0, 7); month <= lastMonth; month = nextMonth(month)) {
      const end = monthEnd(month);
      while (i < list.length && list[i].txn_date <= end) units += Number(list[i++].units ?? 0);
      if (units > HELD_EPSILON) months.push(month);
    }
    if (months.length > 0) out.set(assetId, months);
  }
  return out;
}

/**
 * Ledger rows plus each asset's CDSL movements dated after its latest ledger
 * row (all of them when it has none), so a fund bought since the last CAS has
 * its months priced. Only the months matter here, never the unit totals.
 */
export function withDepositoryUnits(ledger: LedgerUnits[], depository: LedgerUnits[]): LedgerUnits[] {
  const lastLedger = new Map<string, string>();
  for (const r of ledger) {
    const seen = lastLedger.get(r.asset_id);
    if (!seen || r.txn_date > seen) lastLedger.set(r.asset_id, r.txn_date);
  }
  return [...ledger, ...depository.filter((r) => r.txn_date > (lastLedger.get(r.asset_id) ?? ""))];
}

/**
 * The last point inside each month's last MONTH_END_WINDOW_DAYS days, from a
 * series in any order. A series that ends inside a month (a fund merged or
 * wound up) keeps its last point for that month wherever it falls.
 */
export function lastInMonth(series: PricePoint[], months: string[]): Map<string, PricePoint> {
  const wanted = new Set(months);
  const end = series.reduce((m, p) => (p.date > m ? p.date : m), "");
  const out = new Map<string, PricePoint>();
  for (const p of series) {
    const month = p.date.slice(0, 7);
    if (!wanted.has(month)) continue;
    if (!pricesItsMonth(p.date) && p.date !== end) continue;
    const seen = out.get(month);
    if (!seen || p.date > seen.date) out.set(month, p);
  }
  return out;
}

/** Whether an existing price date already prices its month. */
export const pricesItsMonth = (date: string) => date >= shiftDays(monthEnd(date.slice(0, 7)), -(MONTH_END_WINDOW_DAYS - 1));

// ------------------------------------------------------------- parsers

/** mfapi.in's scheme history: dates are dd-mm-yyyy. */
export function parseMfapi(body: unknown): PricePoint[] {
  const data = (body as { data?: { date?: string; nav?: string }[] })?.data ?? [];
  const out: PricePoint[] = [];
  for (const row of data) {
    const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(row.date ?? "");
    const price = roundDecimal(row.nav ?? null, 6);
    if (m && price && Number(price) > 0) out.push({ date: `${m[3]}-${m[2]}-${m[1]}`, price });
  }
  return out;
}

/**
 * Daily closes from a Yahoo v8 chart reply, dated in the exchange's own time
 * zone. Empty if the currency differs. Yahoo's closes are split-adjusted while
 * the ledger holds the units actually owned, so each close before a split is
 * multiplied back by that split's ratio; the split day's close is already in
 * post-split units.
 */
export function parseYahooHistory(body: unknown, currency: string): PricePoint[] {
  const result = (body as {
    chart?: {
      result?: {
        meta?: { currency?: string; exchangeTimezoneName?: string };
        timestamp?: number[];
        indicators?: { quote?: { close?: (number | null)[] }[] };
        events?: { splits?: Record<string, { date?: number; numerator?: number; denominator?: number }> };
      }[];
    };
  })?.chart?.result?.[0];
  const meta = result?.meta;
  if (!meta || meta.currency !== currency || !meta.exchangeTimezoneName) return [];
  const closes = result?.indicators?.quote?.[0]?.close ?? [];
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: meta.exchangeTimezoneName });
  const splits = Object.values(result?.events?.splits ?? {}).flatMap((s) =>
    typeof s.date === "number" && Number(s.numerator) > 0 && Number(s.denominator) > 0
      ? [{ date: fmt.format(new Date(s.date * 1000)), ratio: Number(s.numerator) / Number(s.denominator) }]
      : [],
  );
  const out: PricePoint[] = [];
  (result?.timestamp ?? []).forEach((t, i) => {
    if (typeof closes[i] !== "number") return;
    const date = fmt.format(new Date(t * 1000));
    const factor = splits.reduce((f, s) => (s.date > date ? f * s.ratio : f), 1);
    const price = roundDecimal(String(closes[i]! * factor), 6);
    if (price && Number(price) > 0) out.push({ date, price });
  });
  return out;
}

/** CoinDCX daily candles; each is stamped at 00:00 UTC of its day. */
export function parseCandles(body: unknown): PricePoint[] {
  if (!Array.isArray(body)) return [];
  const out: PricePoint[] = [];
  for (const c of body as { close?: number; time?: number }[]) {
    const price = typeof c.close === "number" ? roundDecimal(String(c.close), 12) : null;
    if (price && Number(price) > 0 && typeof c.time === "number") {
      out.push({ date: new Date(c.time).toISOString().slice(0, 10), price });
    }
  }
  return out;
}

/** NSE's bhavcopy before July 2024: TIMESTAMP is dd-MMM-yyyy. */
export function parseOldBhavcopy(csv: string): Map<string, PricePoint> {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim() !== "");
  const header = (lines.shift() ?? "").split(",").map((h) => h.trim());
  const col = (name: string) => header.indexOf(name);
  const [iIsin, iClose, iDate, iSeries] = [col("ISIN"), col("CLOSE"), col("TIMESTAMP"), col("SERIES")];
  if ([iIsin, iClose, iDate, iSeries].some((i) => i < 0)) throw new Error("old bhavcopy header not recognised");
  const out = new Map<string, PricePoint & { series: string }>();
  for (const line of lines) {
    const cells = line.split(",");
    const isin = cells[iIsin];
    const price = roundDecimal(cells[iClose], 6);
    const m = /^(\d{2})-([A-Z]{3})-(\d{4})$/.exec(cells[iDate] ?? "");
    const monthIndex = m ? NSE_MONTHS.indexOf(m[2]) : -1;
    if (!/^IN[A-Z0-9]{10}$/.test(isin) || !price || Number(price) <= 0 || !m || monthIndex < 0) continue;
    const date = `${m[3]}-${String(monthIndex + 1).padStart(2, "0")}-${m[1]}`;
    const series = cells[iSeries];
    const seen = out.get(isin);
    if (!seen || (seen.series !== "EQ" && series === "EQ")) out.set(isin, { date, price, series });
  }
  return new Map([...out].map(([isin, p]) => [isin, { date: p.date, price: p.price }]));
}

// ------------------------------------------------------------- fetchers

async function getJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
  return response.json();
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchZipCsv(url: string): Promise<string | null> {
  const response = await fetch(url, { headers: { "User-Agent": BROWSER_UA }, signal: AbortSignal.timeout(30_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`NSE archive returned HTTP ${response.status}`);
  const entries = unzip(new Uint8Array(await response.arrayBuffer()));
  const csv = [...entries.entries()].find(([name]) => name.toLowerCase().endsWith(".csv"))?.[1];
  return csv ? csv.toString("utf8") : null;
}

/** The bhavcopy of the month's last trading day, by ISIN: the current format first, then the pre-July-2024 one. */
async function fetchMonthEndBhavcopy(month: string): Promise<Map<string, PricePoint> | null> {
  for (let back = 0; back < 7; back++) {
    const day = shiftDays(monthEnd(month), -back);
    const [y, m, d] = day.split("-");
    const current = await fetchZipCsv(`https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_${y}${m}${d}_F_0000.csv.zip`);
    await sleep(300);
    if (current) return parseBhavcopy(current);
    const old = await fetchZipCsv(
      `https://nsearchives.nseindia.com/content/historical/EQUITIES/${y}/${NSE_MONTHS[Number(m) - 1]}/cm${d}${NSE_MONTHS[Number(m) - 1]}${y}bhav.csv.zip`,
    );
    await sleep(300);
    if (old) return parseOldBhavcopy(old);
  }
  return null;
}

async function fetchYahooHistory(symbol: string, from: string, currency: string): Promise<PricePoint[]> {
  const period1 = Math.floor(Date.parse(`${from}T00:00:00Z`) / 1000);
  const period2 = Math.floor(Date.now() / 1000);
  let lastError: unknown;
  for (const host of ["query1", "query2"]) {
    try {
      const body = await getJson(
        `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&period1=${period1}&period2=${period2}&events=split`,
        { "User-Agent": "Mozilla/5.0" },
      );
      return parseYahooHistory(body, currency);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

const fetchCandles = async (pair: string) =>
  parseCandles(await getJson(`https://public.coindcx.com/market_data/candles?pair=${encodeURIComponent(pair)}&interval=1d&limit=1000`));

/** INR daily closes for a coin, through its USDT market and USDT/INR when it has no INR one. */
async function fetchCoinHistory(symbol: string): Promise<PricePoint[]> {
  const direct = await fetchCandles(`I-${symbol}_INR`).catch(() => []);
  if (direct.length > 0) return direct;
  const [viaUsdt, usdtInr] = await Promise.all([fetchCandles(`B-${symbol}_USDT`), fetchCandles("I-USDT_INR")]);
  const rate = new Map(usdtInr.map((p) => [p.date, p.price]));
  return viaUsdt.flatMap((p) => (rate.has(p.date) ? [{ date: p.date, price: multiplyDecimal(p.price, rate.get(p.date)!, 6) }] : []));
}

// ------------------------------------------------------------- plan

export interface CoverageRow {
  asset: HistoryAsset;
  monthsHeld: number;
  alreadyPriced: number;
  fromSource: number;
  /** yyyy-MM months neither stored nor found at the source. */
  missing: string[];
  error: string | null;
}

export interface BackfillPlan {
  coverage: CoverageRow[];
  prices: { asset_id: string; price_date: string; price: string; source: string; currency: string }[];
  fx: { currency: string; rate_date: string; inr_per_unit: string; source: string }[];
}

export interface BackfillDeps {
  listAssets: () => Promise<HistoryAsset[]>;
  ledger: (assetIds: string[]) => Promise<LedgerUnits[]>;
  /** CDSL movements of these assets, as ledger-shaped rows. */
  depository?: (assetIds: string[]) => Promise<LedgerUnits[]>;
  existingPriceDates: (assetIds: string[]) => Promise<{ asset_id: string; price_date: string }[]>;
  mfapi: (amfiCode: string) => Promise<PricePoint[]>;
  yahoo: (symbol: string, from: string, currency: string) => Promise<PricePoint[]>;
  coin: (symbol: string) => Promise<PricePoint[]>;
  bhavcopy: (month: string) => Promise<Map<string, PricePoint> | null>;
  usdInr: (from: string, to: string) => Promise<Map<string, string>>;
  log: (line: string) => void;
}

/** Works out what would be written, writing nothing. `today` is yyyy-MM-dd in IST. */
export async function planBackfill(deps: BackfillDeps, today: string, onlyAssetIds?: string[]): Promise<BackfillPlan> {
  const lastMonth = shiftDays(`${today.slice(0, 7)}-01`, -1).slice(0, 7);
  const assets = (await deps.listAssets()).filter(
    (a) => (BACKFILL_CLASSES as readonly string[]).includes(a.asset_class) && (!onlyAssetIds || onlyAssetIds.includes(a.id)),
  );
  const ids = assets.map((a) => a.id);
  const held = heldMonths(withDepositoryUnits(await deps.ledger(ids), (await deps.depository?.(ids)) ?? []), lastMonth);
  const existing = await deps.existingPriceDates(ids);
  const lastStored = new Map<string, string>();
  for (const r of existing) {
    if (r.price_date > (lastStored.get(r.asset_id) ?? "")) lastStored.set(r.asset_id, r.price_date);
  }
  const pricedMonths = new Map<string, Set<string>>();
  for (const r of existing) {
    if (!pricesItsMonth(r.price_date) && r.price_date !== lastStored.get(r.asset_id)) continue;
    const set = pricedMonths.get(r.asset_id) ?? new Set();
    set.add(r.price_date.slice(0, 7));
    pricedMonths.set(r.asset_id, set);
  }

  const need = new Map<string, string[]>();
  for (const a of assets) {
    const months = held.get(a.id) ?? [];
    need.set(a.id, months.filter((m) => !pricedMonths.get(a.id)?.has(m)));
  }

  const found = new Map<string, Map<string, PricePoint>>();
  const errors = new Map<string, string>();
  const sourceOf = (a: HistoryAsset) =>
    a.asset_class === "mutual_fund" ? "mfapi" : a.asset_class === "in_stock" ? "nse_archive" : a.asset_class === "crypto" ? "coindcx" : "yahoo";

  const nseMonths = [...new Set(assets.filter((a) => a.asset_class === "in_stock").flatMap((a) => need.get(a.id) ?? []))].sort();
  const bhavByMonth = new Map<string, Map<string, PricePoint>>();
  for (const month of nseMonths) {
    try {
      const copy = await deps.bhavcopy(month);
      if (copy) bhavByMonth.set(month, copy);
      deps.log(`nse ${month}: ${copy ? `${copy.size} ISINs` : "no file in the month's last week"}`);
    } catch (err) {
      deps.log(`nse ${month}: ${(err as Error).message}`);
    }
  }

  for (const a of assets) {
    const months = need.get(a.id) ?? [];
    if (months.length === 0) continue;
    try {
      let points = new Map<string, PricePoint>();
      if (a.asset_class === "in_stock") {
        for (const m of months) {
          const p = a.isin ? bhavByMonth.get(m)?.get(a.isin) : undefined;
          if (p) points.set(m, p);
        }
      } else {
        const series =
          a.asset_class === "mutual_fund"
            ? a.amfi_code ? await deps.mfapi(a.amfi_code) : []
            : a.asset_class === "crypto"
              ? a.ticker ? await deps.coin(a.ticker) : []
              : a.ticker ? await deps.yahoo(yahooSymbol(a.ticker, a.exchange), `${months[0]}-01`, a.currency ?? "USD") : [];
        points = lastInMonth(series, months);
      }
      found.set(a.id, points);
      deps.log(`${sourceOf(a)} ${a.ticker ?? a.name.slice(0, 32)}: ${points.size}/${months.length} months`);
    } catch (err) {
      errors.set(a.id, (err as Error).message);
      deps.log(`${sourceOf(a)} ${a.ticker ?? a.name.slice(0, 32)}: ${(err as Error).message}`);
    }
  }

  const coverage: CoverageRow[] = assets
    .filter((a) => held.has(a.id))
    .map((a) => {
      const months = held.get(a.id)!;
      const points = found.get(a.id) ?? new Map();
      const wanted = need.get(a.id) ?? [];
      return {
        asset: a,
        monthsHeld: months.length,
        alreadyPriced: months.length - wanted.length,
        fromSource: points.size,
        missing: wanted.filter((m) => !points.has(m)),
        error: errors.get(a.id) ?? null,
      };
    });

  const prices = assets.flatMap((a) =>
    [...(found.get(a.id)?.values() ?? [])].map((p) => ({
      asset_id: a.id,
      price_date: p.date,
      price: a.asset_class === "crypto" ? roundDecimal(p.price, 6)! : p.price,
      source: `backfill:${sourceOf(a)}`,
      currency: a.asset_class === "us_stock" ? (a.currency ?? "USD") : "INR",
    })),
  );

  const usMonths = assets.filter((a) => a.asset_class === "us_stock").flatMap((a) => held.get(a.id) ?? []).sort();
  let fx: BackfillPlan["fx"] = [];
  if (usMonths.length > 0) {
    const published = await deps.usdInr(shiftDays(`${usMonths[0]}-01`, -7), today);
    fx = [...published].map(([rate_date, inr_per_unit]) => ({ currency: "USD", rate_date, inr_per_unit, source: "frankfurter" }));
    deps.log(`frankfurter USD/INR: ${fx.length} days`);
  }
  return { coverage, prices, fx };
}

// ------------------------------------------------------------- live deps

const PAGE = 1000;

async function pageAll<T>(build: (from: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from);
    if (error) throw new Error(error.message);
    all.push(...(data ?? []));
    if (!data || data.length < PAGE) break;
  }
  return all;
}

export const liveBackfillDeps = (log: (line: string) => void, userId?: string): BackfillDeps => ({
  listAssets: () =>
    pageAll<HistoryAsset>((from) => {
      const query = supabase.from("assets").select("id, asset_class, name, isin, amfi_code, ticker, exchange, currency");
      return (userId ? query.eq("user_id", userId) : query).order("id").range(from, from + PAGE - 1);
    }),
  ledger: (ids) =>
    pageAll<LedgerUnits>((from) =>
      supabase.from("asset_transactions").select("asset_id, txn_date, units").in("asset_id", ids).order("id").range(from, from + PAGE - 1),
    ),
  depository: async (ids) => {
    const funds = await pageAll<{ id: string; user_id: string; isin: string }>((from) =>
      supabase.from("assets").select("id, user_id, isin").in("id", ids).eq("asset_class", "mutual_fund").not("isin", "is", null).order("id").range(from, from + PAGE - 1),
    );
    if (funds.length === 0) return [];
    const assetOf = new Map(funds.map((f) => [`${f.user_id}|${f.isin}`, f.id]));
    const rows = await pageAll<{ user_id: string; isin: string; txn_date: string; units: string }>((from) =>
      supabase
        .from("depository_movements")
        .select("user_id, isin, txn_date, units")
        .in("isin", [...new Set(funds.map((f) => f.isin))])
        .order("id")
        .range(from, from + PAGE - 1),
    );
    return rows.flatMap((r) => {
      const assetId = assetOf.get(`${r.user_id}|${r.isin}`);
      return assetId ? [{ asset_id: assetId, txn_date: r.txn_date, units: r.units }] : [];
    });
  },
  existingPriceDates: (ids) =>
    pageAll<{ asset_id: string; price_date: string }>((from) =>
      supabase
        .from("asset_month_end_prices")
        .select("asset_id, price_date")
        .in("asset_id", ids)
        .order("asset_id")
        .order("month")
        .range(from, from + PAGE - 1),
    ),
  mfapi: async (code) => parseMfapi(await getJson(`https://api.mfapi.in/mf/${encodeURIComponent(code)}`)),
  yahoo: fetchYahooHistory,
  coin: fetchCoinHistory,
  bhavcopy: fetchMonthEndBhavcopy,
  usdInr: fetchUsdInrRange,
  log,
});

/** Stores a plan's rows. Prices already stored for a date are kept, never replaced. */
export async function writeBackfill(plan: BackfillPlan): Promise<{ prices: number; fx: number }> {
  for (let i = 0; i < plan.prices.length; i += 500) {
    const { error } = await supabase
      .from("asset_prices")
      .upsert(
        plan.prices.slice(i, i + 500).map((row) => ({ ...row, fetched_at: new Date().toISOString() })),
        { onConflict: "asset_id,price_date", ignoreDuplicates: true },
      );
    if (error) throw new Error(`backfill price insert failed: ${error.message}`);
  }
  await store.upsertFxRates(plan.fx);
  return { prices: plan.prices.length, fx: plan.fx.length };
}

/** After an import: prices any of the owner's held months that still lack one. Logs counts only. */
export async function backfillAfterImport(userId: string): Promise<void> {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  const plan = await planBackfill(liveBackfillDeps(() => {}, userId), today);
  const done = await writeBackfill(plan);
  const missing = plan.coverage.reduce((n, r) => n + r.missing.length, 0);
  console.log(`[investments] price backfill after import: ${done.prices} prices, ${done.fx} rates, ${missing} months unpriced`);
}
