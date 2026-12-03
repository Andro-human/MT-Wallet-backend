import { test } from "node:test";
import assert from "node:assert/strict";
import { parseYahooChart, refreshYahooQuotes, yahooSymbol, type YahooDeps } from "./yahooPrices.js";

const chart = (price: number, currency = "USD", isoTime = "2026-12-01T15:30:00Z", tz = "America/New_York") => ({
  chart: { result: [{ meta: { regularMarketPrice: price, currency, regularMarketTime: Date.parse(isoTime) / 1000, exchangeTimezoneName: tz } }] },
});

test("a chart reply becomes a price dated in the exchange's own time zone", () => {
  assert.deepEqual(parseYahooChart(chart(101.25, "USD", "2026-12-02T02:00:00Z")), { price: "101.25", currency: "USD", date: "2026-12-01" });
  assert.equal(parseYahooChart({ chart: { result: [] } }), null);
  assert.equal(parseYahooChart(chart(0)), null);
  assert.equal(parseYahooChart("<html>"), null);
});

test("London listings use Yahoo's .L suffix", () => {
  assert.equal(yahooSymbol("ABCD", "LSE"), "ABCD.L");
  assert.equal(yahooSymbol("ABCD", "US"), "ABCD");
});

function deps(over: Partial<YahooDeps> & { charts?: Record<string, unknown> } = {}) {
  const saved: unknown[] = [];
  const results: (string | null)[] = [];
  const asked: string[] = [];
  const d: YahooDeps = {
    listAssets: async () => [
      { id: "us", isin: null, ticker: "AAAA", exchange: "US", currency: "USD", created_at: "2026-11-01T00:00:00Z" },
      { id: "lon", isin: null, ticker: "BBBB", exchange: "LSE", currency: "USD", created_at: "2026-11-01T00:00:00Z" },
    ],
    soldOut: async () => new Set<string>(),
    latestPrices: async () => new Map(),
    fetchChart: async (symbol) => {
      asked.push(symbol);
      const reply = over.charts?.[symbol];
      if (reply instanceof Error) throw reply;
      return reply ?? chart(50);
    },
    upsertPrices: async (rows) => {
      saved.push(...rows);
    },
    recordResult: async (_s, err) => {
      results.push(err);
    },
    statuses: async () => [],
    now: () => new Date("2026-12-01T15:00:00Z"),
    ...over,
  };
  return { d, saved, results, asked };
}

test("each holding gets a live quote saved under its trading date, as Yahoo", async () => {
  const { d, saved, results, asked } = deps({ charts: { AAAA: chart(101.5), "BBBB.L": chart(120, "USD", "2026-12-01T12:00:00Z", "Europe/London") } });
  assert.deepEqual(await refreshYahooQuotes(d), { priced: 2, skipped: 0, failed: 0 });
  assert.deepEqual(asked, ["AAAA", "BBBB.L"]);
  assert.deepEqual(saved, [
    { asset_id: "us", price_date: "2026-12-01", price: "101.5", source: "yahoo", currency: "USD" },
    { asset_id: "lon", price_date: "2026-12-01", price: "120", source: "yahoo", currency: "USD" },
  ]);
  assert.deepEqual(results, [null]);
});

test("a holding that has been sold is not quoted", async () => {
  const { d, saved, asked } = deps({ soldOut: async () => new Set(["lon"]) });
  assert.deepEqual(await refreshYahooQuotes(d), { priced: 1, skipped: 0, failed: 0 });
  assert.deepEqual(asked, ["AAAA"]);
  assert.equal(saved.length, 1);
});

test("a date Alpha Vantage has already closed is left alone, but an earlier Yahoo quote is replaced", async () => {
  const latest = new Map([
    ["us", { price_date: "2026-12-01", source: "alphavantage" }],
    ["lon", { price_date: "2026-12-01", source: "yahoo" }],
  ]);
  const { d, saved } = deps({ latestPrices: async () => latest });
  assert.deepEqual(await refreshYahooQuotes(d), { priced: 1, skipped: 1, failed: 0 });
  assert.deepEqual(saved.map((r) => (r as { asset_id: string }).asset_id), ["lon"]);
});

test("a quote in another currency is skipped rather than saved as dollars", async () => {
  const { d, saved } = deps({ charts: { "BBBB.L": chart(9800, "GBp", "2026-12-01T12:00:00Z", "Europe/London") } });
  assert.deepEqual(await refreshYahooQuotes(d), { priced: 1, skipped: 1, failed: 0 });
  assert.equal(saved.length, 1);
});

test("a holding Yahoo cannot quote still lets the others save, then reports the failure", async () => {
  const { d, saved, results } = deps({ charts: { AAAA: new Error("timeout") } });
  await assert.rejects(refreshYahooQuotes(d), /1 holding/);
  assert.equal(saved.length, 1);
  assert.deepEqual(results, ["no quote for 1 of 2 holding(s)"]);
});

test("quotes fetched in the last ten minutes are not fetched again", async () => {
  const { d, asked } = deps({
    statuses: async () => [{ source: "yahoo", lastSuccess: new Date("2026-12-01T14:55:00Z"), lastError: null }],
  });
  assert.deepEqual(await refreshYahooQuotes(d), { priced: 0, skipped: 2, failed: 0 });
  assert.deepEqual(asked, []);
});
