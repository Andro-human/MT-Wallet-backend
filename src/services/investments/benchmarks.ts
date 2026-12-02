import { supabase } from "../supabase.js";
import { fetchUsdInrRange } from "./fx.js";
import { parseMfapi, type PricePoint } from "./priceBackfill.js";
import { FORCED_GAP_MS, lastAttempt } from "./sourceTiming.js";
import * as store from "./store.js";
import { roundDecimal } from "./units.js";

/**
 * Daily closes for the vs Benchmark chart. Indian indices are read through an index
 * fund's or ETF's direct growth NAV, which reinvests dividends and trails the index by
 * its costs. Dollar indices are read through an ETF's dividend-adjusted close, in USD,
 * with USD/INR stored across the same window so the chart can convert any rupee trade.
 * One call per benchmark fetches the whole history, so the refresh and the first
 * backfill are the same job. A benchmark that fails does not stop the others.
 */

type Source = { kind: "mfapi"; code: string } | { kind: "yahoo"; ticker: string };

export const BENCHMARKS = {
  nifty50: { currency: "INR", source: { kind: "mfapi", code: "120716" } },
  nifty500: { currency: "INR", source: { kind: "mfapi", code: "147625" } },
  midcap150: { currency: "INR", source: { kind: "mfapi", code: "147622" } },
  smallcap250: { currency: "INR", source: { kind: "mfapi", code: "147623" } },
  niftyit: { currency: "INR", source: { kind: "mfapi", code: "148408" } },
  gold: { currency: "INR", source: { kind: "mfapi", code: "118663" } },
  sp500: { currency: "USD", source: { kind: "yahoo", ticker: "VOO" } },
  nasdaq100: { currency: "USD", source: { kind: "yahoo", ticker: "QQQ" } },
} as const satisfies Record<string, { currency: string; source: Source }>;
export type BenchmarkKey = keyof typeof BENCHMARKS;
export const BENCHMARK_KEYS = Object.keys(BENCHMARKS) as BenchmarkKey[];

/** Every class a picked benchmark can stand in for, so each is stored from the earliest of them. */
const COMPARED_CLASSES = ["mutual_fund", "in_stock", "us_stock"] as const;
/** ETF NAVs on mfapi are not split-adjusted; a day-on-day move this large is a split, not a market. */
const MAX_DAILY_MOVE = 0.35;
const SOURCE = "benchmarks";
const REFRESH_MS = 12 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

/** Dividend-adjusted daily closes from a Yahoo v8 chart reply, dated in the exchange's time zone. */
export function parseYahooAdjusted(body: unknown, currency: string): PricePoint[] {
  const result = (body as {
    chart?: {
      result?: {
        meta?: { currency?: string; exchangeTimezoneName?: string };
        timestamp?: number[];
        indicators?: { adjclose?: { adjclose?: (number | null)[] }[] };
      }[];
    };
  })?.chart?.result?.[0];
  const meta = result?.meta;
  if (!meta || meta.currency !== currency || !meta.exchangeTimezoneName) return [];
  const closes = result?.indicators?.adjclose?.[0]?.adjclose ?? [];
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: meta.exchangeTimezoneName });
  const out: PricePoint[] = [];
  (result?.timestamp ?? []).forEach((t, i) => {
    const price = typeof closes[i] === "number" ? roundDecimal(String(closes[i]), 6) : null;
    if (price && Number(price) > 0) out.push({ date: fmt.format(new Date(t * 1000)), price });
  });
  return out;
}

const SPLIT_TOLERANCE = 0.02;
const MAX_SPLIT = 20;

/** The exact factor of a split whose day-on-day ratio this is (1/n for an n-for-1 split), or null. */
export function splitFactor(ratio: number): number | null {
  for (let n = 2; n <= MAX_SPLIT; n++) {
    if (Math.abs(ratio * n - 1) <= SPLIT_TOLERANCE) return 1 / n;
    if (Math.abs(ratio / n - 1) <= SPLIT_TOLERANCE) return n;
  }
  return null;
}

/**
 * Points before each split-shaped jump rescaled by the split's exact factor,
 * so the series is continuous; any other move over MAX_DAILY_MOVE returns its
 * date instead.
 */
export function adjustForSplits(sorted: PricePoint[]): { points: PricePoint[] } | { jump: string } {
  const points = [...sorted];
  let factor = 1;
  for (let i = points.length - 1; i > 0; i--) {
    const ratio = Number(sorted[i].price) / Number(sorted[i - 1].price);
    if (Math.abs(ratio - 1) > MAX_DAILY_MOVE) {
      const split = splitFactor(ratio);
      if (split === null) return { jump: sorted[i].date };
      factor *= split;
    }
    if (factor !== 1) points[i - 1] = { date: sorted[i - 1].date, price: roundDecimal(String(Number(sorted[i - 1].price) * factor), 6)! };
  }
  return { points };
}

export interface BenchmarkRow {
  benchmark: BenchmarkKey;
  price_date: string;
  price: string;
  currency: string;
}

export interface BenchmarkDeps {
  /** yyyy-MM-dd of the earliest trade in any of these asset classes, or null. */
  earliestTrade: (classes: readonly string[]) => Promise<string | null>;
  /** The first stored benchmark date, or null when none is stored. */
  earliestStored: () => Promise<string | null>;
  mfapi: (code: string) => Promise<PricePoint[]>;
  yahoo: (ticker: string, from: string) => Promise<PricePoint[]>;
  usdInr: (from: string, to: string) => Promise<Map<string, string>>;
  save: (rows: BenchmarkRow[]) => Promise<void>;
  saveFx: (rows: { currency: string; rate_date: string; inr_per_unit: string; source: string }[]) => Promise<void>;
  record: (key: BenchmarkKey, error: string | null) => Promise<void>;
}

export interface BenchmarkResult {
  stored: Partial<Record<BenchmarkKey, number>>;
  failed: Partial<Record<BenchmarkKey, string>>;
  fx: number;
  fxError: string | null;
}

/** Stores each benchmark's closes from a week before the earliest compared trade. */
export async function refreshBenchmarks(deps: BenchmarkDeps, today = new Date().toISOString().slice(0, 10)): Promise<BenchmarkResult> {
  const result: BenchmarkResult = { stored: {}, failed: {}, fx: 0, fxError: null };
  const earliest = await deps.earliestTrade(COMPARED_CLASSES);
  if (!earliest) return result;
  const from = new Date(Date.parse(`${earliest}T00:00:00Z`) - 7 * DAY_MS).toISOString().slice(0, 10);

  for (const key of BENCHMARK_KEYS) {
    const spec: { currency: string; source: Source } = BENCHMARKS[key];
    try {
      const series = spec.source.kind === "mfapi" ? await deps.mfapi(spec.source.code) : await deps.yahoo(spec.source.ticker, from);
      const sorted = series.filter((p) => p.date >= from).sort((a, b) => a.date.localeCompare(b.date));
      if (sorted.length === 0) throw new Error("no prices returned");
      const adjusted = adjustForSplits(sorted);
      if ("jump" in adjusted) throw new Error(`price jumps more than ${MAX_DAILY_MOVE * 100}% on ${adjusted.jump}`);
      const kept = adjusted.points;
      await deps.save(kept.map((p) => ({ benchmark: key, price_date: p.date, price: p.price, currency: spec.currency })));
      result.stored[key] = kept.length;
      await deps.record(key, null);
    } catch (err) {
      result.failed[key] = (err as Error).message;
      await deps.record(key, (err as Error).message);
    }
  }

  if (BENCHMARK_KEYS.some((k) => BENCHMARKS[k].currency === "USD" && result.stored[k])) {
    try {
      const published = await deps.usdInr(from, today);
      await deps.saveFx([...published].map(([rate_date, inr_per_unit]) => ({ currency: "USD", rate_date, inr_per_unit, source: "frankfurter" })));
      result.fx = published.size;
    } catch (err) {
      result.fxError = (err as Error).message;
    }
  }
  return result;
}

async function getJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
  return response.json();
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const liveBenchmarkDeps: BenchmarkDeps = {
  earliestTrade: async (classes) => {
    const { data, error } = await supabase
      .from("asset_transactions")
      .select("txn_date, assets!inner(asset_class)")
      .in("assets.asset_class", [...classes])
      .order("txn_date", { ascending: true })
      .limit(1);
    if (error) throw new Error(`earliest trade lookup failed: ${error.message}`);
    return (data?.[0]?.txn_date as string | undefined) ?? null;
  },
  earliestStored: async () => {
    const { data, error } = await supabase.from("benchmark_prices").select("price_date").order("price_date", { ascending: true }).limit(1);
    if (error) throw new Error(`benchmark date lookup failed: ${error.message}`);
    return (data?.[0]?.price_date as string | undefined) ?? null;
  },
  mfapi: async (code) => {
    const body = await getJson(`https://api.mfapi.in/mf/${encodeURIComponent(code)}`);
    await sleep(300);
    return parseMfapi(body);
  },
  yahoo: async (ticker, from) => {
    const period1 = Math.floor(Date.parse(`${from}T00:00:00Z`) / 1000);
    const period2 = Math.floor(Date.now() / 1000);
    let lastError: unknown;
    for (const host of ["query1", "query2"]) {
      try {
        const body = await getJson(
          `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&period1=${period1}&period2=${period2}`,
          { "User-Agent": "Mozilla/5.0" },
        );
        return parseYahooAdjusted(body, "USD");
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  },
  usdInr: fetchUsdInrRange,
  save: async (rows) => {
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await supabase
        .from("benchmark_prices")
        .upsert(rows.slice(i, i + 500), { onConflict: "benchmark,price_date" });
      if (error) throw new Error(`benchmark price upsert failed: ${error.message}`);
    }
  },
  saveFx: store.upsertFxRates,
  record: (key, error) => store.recordSourceResult(`${SOURCE}:${key}`, error),
};

export async function historyStartsLate(deps: BenchmarkDeps): Promise<boolean> {
  const [earliest, stored] = await Promise.all([deps.earliestTrade(COMPARED_CLASSES), deps.earliestStored()]);
  return earliest !== null && (stored === null || earliest < stored);
}

const summary = (r: BenchmarkResult) =>
  [
    ...Object.entries(r.stored).map(([k, n]) => `${k} ${n}`),
    ...Object.entries(r.failed).map(([k, e]) => `${k} failed (${e})`),
    r.fxError ? `USD/INR failed (${r.fxError})` : `USD/INR ${r.fx}`,
  ].join(", ");

/**
 * Runs when the last run is 12 hours old, or when forced: a forced run skips
 * one tried in the last few minutes unless an import has since moved the
 * earliest trade before the stored history. The overall row fails only when
 * every benchmark did.
 */
export async function runScheduledBenchmarks(force = false, deps: BenchmarkDeps = liveBenchmarkDeps): Promise<void> {
  const [status] = (await store.getSourceStatuses(SOURCE)).filter((s) => s.source === SOURCE);
  const sinceLast = Date.now() - lastAttempt(status);
  if (!force && sinceLast < REFRESH_MS) return;
  if (force && sinceLast < FORCED_GAP_MS && !(await historyStartsLate(deps))) return;
  const lease = await store.claimLease(SOURCE, 10 * 60 * 1000);
  if (!lease) return;
  try {
    const result = await refreshBenchmarks(deps);
    console.log(`[investments] benchmarks: ${summary(result)}`);
    const anyStored = Object.keys(result.stored).length > 0;
    const failures = [...Object.entries(result.failed).map(([k, e]) => `${k}: ${e}`), ...(result.fxError ? [`USD/INR: ${result.fxError}`] : [])].join("; ");
    await store.recordSourceResult(SOURCE, anyStored && !result.fxError ? null : failures || null);
  } catch (err) {
    await store.recordSourceResult(SOURCE, (err as Error).message);
    throw err;
  } finally {
    await store.releaseLease(SOURCE, lease).catch(() => {});
  }
}

export { summary as benchmarkSummary };
