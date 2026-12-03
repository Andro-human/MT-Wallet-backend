import { test } from "node:test";
import assert from "node:assert/strict";
import {
  alphaSymbol,
  parseAlphaDaily,
  parseBhavcopy,
  refreshAlphaPrices,
  refreshNsePrices,
  refreshUsdInr,
  type AlphaDeps,
  type NseDeps,
} from "./stockPrices.js";
import type { SourceStatus } from "./store.js";

const BHAV_HEADER =
  "TradDt,BizDt,Sgmt,Src,FinInstrmTp,FinInstrmId,ISIN,TckrSymb,SctySrs,XpryDt,FininstrmActlXpryDt,StrkPric,OptnTp,FinInstrmNm,OpnPric,HghPric,LwPric,ClsPric,LastPric,PrvsClsgPric";
const bhavRow = (isin: string, series: string, close: string) =>
  `2026-11-30,2026-11-30,CM,NSE,STK,1,${isin},SYM,${series},,,,,NAME,1,1,1,${close},1,1`;

test("the bhavcopy gives each ISIN's close, preferring the EQ series", () => {
  const prices = parseBhavcopy([
    BHAV_HEADER,
    bhavRow("INE000A01011", "BE", "100.10"),
    bhavRow("INE000A01011", "EQ", "513.20"),
    bhavRow("INE000B01012", "EQ", "999.99"),
    bhavRow("not-an-isin", "EQ", "5"),
  ].join("\n"));
  assert.deepEqual(prices.get("INE000A01011"), { price: "513.2", date: "2026-11-30" });
  assert.equal(prices.get("INE000B01012")?.price, "999.99");
  assert.equal(prices.size, 2);
});

test("a bhavcopy in an unknown layout is an error, not an empty price list", () => {
  assert.throws(() => parseBhavcopy("A,B,C\n1,2,3"), /header/);
});

const nseFake = (over: Partial<NseDeps> & { status?: Partial<SourceStatus> } = {}) => {
  const calls = { fetches: 0, prices: [] as unknown[], results: [] as (string | null)[] };
  const deps: NseDeps = {
    listAssets: async () => [{ id: "a1", isin: "INE000A01011", ticker: "SYM", exchange: "NSE", currency: "INR", created_at: "2026-11-01T00:00:00Z" }],
    assetIdsWithAnyPrice: async () => new Set<string>(),
    statuses: async () => (over.status ? [{ source: "nse", lastSuccess: null, lastError: null, ...over.status }] : []),
    fetchCsv: async () => { calls.fetches += 1; return [BHAV_HEADER, bhavRow("INE000A01011", "EQ", "513.20")].join("\n"); },
    upsertPrices: async (rows) => { calls.prices.push(...rows); },
    recordResult: async (_s, e) => { calls.results.push(e); },
    now: () => new Date("2026-12-01T12:00:00Z"),
    ...over,
  };
  return { deps, calls };
};

test("an unpriced stock is priced from NSE in rupees", async () => {
  const { deps, calls } = nseFake();
  assert.deepEqual(await refreshNsePrices(deps), { fetched: true, priced: 1, missing: 0 });
  assert.deepEqual(calls.prices, [{ asset_id: "a1", price_date: "2026-11-30", price: "513.2", source: "nse", currency: "INR" }]);
});

test("NSE is not downloaded again within six hours once everything is priced", async () => {
  const { deps, calls } = nseFake({
    status: { lastSuccess: new Date("2026-12-01T08:00:00Z") },
    assetIdsWithAnyPrice: async () => new Set(["a1"]),
  });
  assert.equal((await refreshNsePrices(deps)).fetched, false);
  assert.equal(calls.fetches, 0);
});

test("an ISIN NSE does not list is not downloaded again once tried", async () => {
  const { deps, calls } = nseFake({ status: { lastSuccess: new Date("2026-12-01T09:00:00Z") } });
  assert.equal((await refreshNsePrices(deps)).fetched, false);
  assert.equal(calls.fetches, 0);
});

test("a stock imported since the last download gets one", async () => {
  const { deps, calls } = nseFake({
    status: { lastSuccess: new Date("2026-12-01T11:30:00Z") },
    listAssets: async () => [{ id: "a1", isin: "INE000A01011", ticker: "SYM", exchange: "NSE", currency: "INR", created_at: "2026-12-01T11:45:00Z" }],
  });
  assert.equal((await refreshNsePrices(deps)).fetched, true);
  assert.equal(calls.fetches, 1);
});

test("after a failed download NSE waits an hour instead of retrying every tick", async () => {
  const failing = { status: { lastSuccess: new Date("2026-11-30T12:00:00Z"), lastError: new Date("2026-12-01T11:20:00Z") }, assetIdsWithAnyPrice: async () => new Set(["a1"]) };
  const soon = nseFake(failing);
  assert.equal((await refreshNsePrices(soon.deps)).fetched, false);
  const later = nseFake({ ...failing, now: () => new Date("2026-12-01T12:21:00Z") });
  assert.equal((await refreshNsePrices(later.deps)).fetched, true);
});

test("a failed NSE download is recorded and stored prices are left alone", async () => {
  const { deps, calls } = nseFake({ fetchCsv: async () => { throw new Error("HTTP 403"); } });
  await assert.rejects(refreshNsePrices(deps), /403/);
  assert.deepEqual(calls.prices, []);
  assert.deepEqual(calls.results, ["HTTP 403"]);
});

test("Alpha Vantage's rate-limit and error bodies are told apart from prices", () => {
  assert.deepEqual(
    parseAlphaDaily({ Information: "The standard API rate limit is 25 requests per day." }),
    { kind: "limited", daily: true },
  );
  assert.deepEqual(parseAlphaDaily({ Information: "Burst pattern detected. Please spread out requests." }), { kind: "limited", daily: false });
  assert.deepEqual(parseAlphaDaily({ Note: "slow down" }), { kind: "limited", daily: false });
  assert.equal(parseAlphaDaily({ "Error Message": "Invalid API call" }).kind, "error");
  assert.equal(parseAlphaDaily({}).kind, "error");
  assert.deepEqual(
    parseAlphaDaily({ "Time Series (Daily)": { "2026-11-27": { "4. close": "150.4900" } } }),
    { kind: "prices", rows: [{ date: "2026-11-27", close: "150.49" }] },
  );
});

test("London listings use Alpha Vantage's .LON suffix", () => {
  assert.equal(alphaSymbol("WRLD", "LSE"), "WRLD.LON");
  assert.equal(alphaSymbol("ACME", "US"), "ACME");
});

const alphaFake = (over: Partial<AlphaDeps> & { statusRows?: SourceStatus[]; at?: string; usedToday?: number } = {}) => {
  const calls = {
    symbols: [] as string[],
    prices: [] as { asset_id: string; currency?: string }[],
    results: [] as [string, string | null][],
    sleeps: [] as number[],
    counted: over.usedToday ?? 0,
  };
  const deps: AlphaDeps = {
    listAssets: async () => [
      { id: "nvda", isin: null, ticker: "ACME", exchange: "US", currency: "USD", created_at: "2026-11-01T00:00:00Z" },
      { id: "wrld", isin: null, ticker: "WRLD", exchange: "LSE", currency: "USD", created_at: "2026-11-01T00:00:00Z" },
    ],
    soldOut: async () => new Set<string>(),
    assetIdsWithAnyPrice: async () => new Set<string>(),
    statuses: async () => over.statusRows ?? [],
    fetchDaily: async (symbol) => {
      calls.symbols.push(symbol);
      return { "Time Series (Daily)": { "2026-11-30": { "4. close": "100" } } };
    },
    upsertPrices: async (rows) => { calls.prices.push(...rows); },
    recordResult: async (s, e) => { calls.results.push([s, e]); },
    hasKey: () => true,
    claimLease: async () => "lease-token",
    countCall: async () => ++calls.counted,
    sleep: async (ms) => { calls.sleeps.push(ms); },
    now: () => new Date(over.at ?? "2026-12-01T23:00:00Z"),
    ...over,
  };
  return { deps, calls };
};

test("each ticker is priced once a day after the close, in dollars, with calls spaced out", async () => {
  const { deps, calls } = alphaFake();
  assert.deepEqual(await refreshAlphaPrices(deps), { calls: 2, priced: 2 });
  assert.deepEqual(calls.symbols, ["ACME", "WRLD.LON"]);
  assert.equal(calls.prices[0].currency, "USD");
  assert.deepEqual(calls.sleeps, [13_000]);
});

test("a ticker held by two users costs one call, and both holdings get its prices", async () => {
  const { deps, calls } = alphaFake({
    listAssets: async () => [
      { id: "a-user1", isin: null, ticker: "ACME", exchange: "US", currency: "USD", created_at: "2026-11-01T00:00:00Z" },
      { id: "a-user2", isin: null, ticker: "ACME", exchange: "US", currency: "USD", created_at: "2026-11-02T00:00:00Z" },
    ],
  });
  assert.deepEqual(await refreshAlphaPrices(deps), { calls: 1, priced: 2 });
  assert.deepEqual(calls.symbols, ["ACME"]);
  assert.deepEqual(calls.prices.map((p) => p.asset_id).sort(), ["a-user1", "a-user2"]);
  assert.equal(calls.counted, 1);
});

test("a ticker every holder has sold costs no call", async () => {
  const { deps, calls } = alphaFake({ soldOut: async () => new Set(["wrld"]) });
  assert.deepEqual(await refreshAlphaPrices(deps), { calls: 1, priced: 1 });
  assert.deepEqual(calls.symbols, ["ACME"]);
});

test("a ticker one user sold and another holds is called once, for the holder", async () => {
  const { deps, calls } = alphaFake({
    listAssets: async () => [
      { id: "a-seller", isin: null, ticker: "ACME", exchange: "US", currency: "USD", created_at: "2026-11-01T00:00:00Z" },
      { id: "a-holder", isin: null, ticker: "ACME", exchange: "US", currency: "USD", created_at: "2026-11-02T00:00:00Z" },
    ],
    soldOut: async () => new Set(["a-seller"]),
  });
  assert.deepEqual(await refreshAlphaPrices(deps), { calls: 1, priced: 1 });
  assert.deepEqual(calls.prices.map((p) => p.asset_id), ["a-holder"]);
});

test("when every ticker is sold, nothing is called and no lease is taken", async () => {
  let leased = false;
  const { deps, calls } = alphaFake({
    soldOut: async () => new Set(["nvda", "wrld"]),
    claimLease: async () => { leased = true; return "lease-token"; },
  });
  assert.deepEqual(await refreshAlphaPrices(deps), { calls: 0, priced: 0 });
  assert.equal(calls.symbols.length, 0);
  assert.equal(leased, false);
});

test("only one backend instance runs the job at a time", async () => {
  const { deps, calls } = alphaFake({ claimLease: async () => null });
  assert.deepEqual(await refreshAlphaPrices(deps), { calls: 0, priced: 0 });
  assert.equal(calls.symbols.length, 0);
});

test("a ticker already tried today is not called again", async () => {
  const { deps, calls } = alphaFake({
    statusRows: [{ source: "alphavantage:ACME", lastSuccess: new Date("2026-12-01T22:30:00Z"), lastError: null }],
  });
  await refreshAlphaPrices(deps);
  assert.deepEqual(calls.symbols, ["WRLD.LON"]);
});

test("an unknown ticker costs one call a day, not one per tick", async () => {
  const { deps, calls } = alphaFake({
    statusRows: [{ source: "alphavantage:WRLD.LON", lastSuccess: null, lastError: new Date("2026-12-01T09:00:00Z") }],
    at: "2026-12-01T10:00:00Z",
  });
  await refreshAlphaPrices(deps);
  assert.deepEqual(calls.symbols, ["ACME"]);
});

test("a first pricing earlier in the day does not skip that day's close", async () => {
  const { deps, calls } = alphaFake({
    statusRows: [
      { source: "alphavantage:ACME", lastSuccess: new Date("2026-12-01T00:07:00Z"), lastError: null },
      { source: "alphavantage:WRLD.LON", lastSuccess: new Date("2026-12-01T00:08:00Z"), lastError: null },
    ],
    assetIdsWithAnyPrice: async () => new Set(["nvda", "wrld"]),
  });
  await refreshAlphaPrices(deps);
  assert.deepEqual(calls.symbols, ["ACME", "WRLD.LON"]);
});

test("before the close only never-priced tickers are fetched", async () => {
  const { deps, calls } = alphaFake({ at: "2026-12-01T15:00:00Z", assetIdsWithAnyPrice: async () => new Set(["nvda"]) });
  await refreshAlphaPrices(deps);
  assert.deepEqual(calls.symbols, ["WRLD.LON"]);
});

test("a daily-limit reply stops the run and blocks the rest of the day", async () => {
  const limited = alphaFake({
    fetchDaily: async (s) => { limited.calls.symbols.push(s); return { Information: "25 requests per day" }; },
  });
  await refreshAlphaPrices(limited.deps);
  assert.deepEqual(limited.calls.symbols, ["ACME"]);
  assert.deepEqual(limited.calls.results, [["alphavantage", "daily limit"]]);

  const later = alphaFake({
    statusRows: [{ source: "alphavantage", lastSuccess: null, lastError: new Date("2026-12-01T22:10:00Z"), lastErrorMessage: "daily limit" }],
  });
  assert.deepEqual(await refreshAlphaPrices(later.deps), { calls: 0, priced: 0 });
});

test("a burst refusal stops only this run; the next tick carries on", async () => {
  const burst = alphaFake({
    fetchDaily: async (s) => { burst.calls.symbols.push(s); return { Information: "Burst pattern detected" }; },
  });
  await refreshAlphaPrices(burst.deps);
  assert.deepEqual(burst.calls.results, [["alphavantage", "burst limit"]]);

  const next = alphaFake({
    statusRows: [{ source: "alphavantage", lastSuccess: null, lastError: new Date("2026-12-01T22:10:00Z"), lastErrorMessage: "burst limit" }],
  });
  assert.equal((await refreshAlphaPrices(next.deps)).calls, 2);
});

test("the refusal recorded before this fix does not block the day", async () => {
  const { deps } = alphaFake({
    statusRows: [{ source: "alphavantage", lastSuccess: null, lastError: new Date("2026-12-01T00:07:17Z"), lastErrorMessage: "rate limited" }],
    at: "2026-12-01T01:00:00Z",
  });
  assert.equal((await refreshAlphaPrices(deps)).calls, 2);
});

test("the daily call budget is never exceeded", async () => {
  const { deps, calls } = alphaFake({ usedToday: 19 });
  assert.equal((await refreshAlphaPrices(deps)).calls, 1);
  assert.equal(calls.symbols.length, 1);
});

test("a refused call still counts against the day's budget", async () => {
  const burst = alphaFake({
    fetchDaily: async (s) => { burst.calls.symbols.push(s); return { Information: "Burst pattern detected" }; },
  });
  await refreshAlphaPrices(burst.deps);
  assert.equal(burst.calls.counted, 1);
});

test("without a working call counter no call is made", async () => {
  const { deps, calls } = alphaFake({ countCall: async () => { throw new Error("api call count failed"); } });
  await assert.rejects(refreshAlphaPrices(deps), /count failed/);
  assert.equal(calls.symbols.length, 0);
});

test("tickers go in order of their last attempt, so a failing one does not starve the rest", async () => {
  const { deps, calls } = alphaFake({
    statusRows: [
      { source: "alphavantage:ACME", lastSuccess: null, lastError: new Date("2026-11-30T22:05:00Z") },
      { source: "alphavantage:WRLD.LON", lastSuccess: new Date("2026-11-29T22:05:00Z"), lastError: null },
    ],
    usedToday: 19,
  });
  await refreshAlphaPrices(deps);
  assert.deepEqual(calls.symbols, ["WRLD.LON"]);
});

test("without an API key nothing is called", async () => {
  const { deps, calls } = alphaFake({ hasKey: () => false });
  assert.deepEqual(await refreshAlphaPrices(deps), { calls: 0, priced: 0 });
  assert.equal(calls.symbols.length, 0);
});

test("USD/INR is refreshed only when US holdings exist and the last fetch is over six hours old", async () => {
  let fetches = 0;
  const saved: unknown[] = [];
  const base = {
    hasUsdAssets: async () => true,
    statuses: async () => [] as SourceStatus[],
    fetchRange: async () => { fetches += 1; return new Map([["2026-11-27", "93"]]); },
    save: async (rows: unknown[]) => { saved.push(...rows); },
    recordResult: async () => {},
    now: () => new Date("2026-12-01T12:00:00Z"),
  };
  assert.deepEqual(await refreshUsdInr(base), { fetched: true, saved: 1 });
  assert.deepEqual(saved, [{ currency: "USD", rate_date: "2026-11-27", inr_per_unit: "93", source: "frankfurter" }]);
  await refreshUsdInr({ ...base, statuses: async () => [{ source: "frankfurter", lastSuccess: new Date("2026-12-01T09:00:00Z"), lastError: null }] });
  await refreshUsdInr({ ...base, hasUsdAssets: async () => false });
  assert.equal(fetches, 1);
});
