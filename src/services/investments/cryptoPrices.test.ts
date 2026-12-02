import { test } from "node:test";
import assert from "node:assert/strict";
import { inrPriceFor, refreshCryptoPrices, type CryptoDeps, type TickerQuote } from "./cryptoPrices.js";

const NOW = new Date("2026-12-01T06:30:00Z");
const secs = (iso: string) => Date.parse(iso) / 1000;
const quotes = (list: TickerQuote[]) => new Map(list.map((q) => [q.market, q]));

test("a coin's INR market prices it, dated in India", () => {
  const q = quotes([{ market: "BTCINR", last_price: "5600274.5", volume: "12.5", timestamp: secs("2026-11-30T20:00:00Z") }]);
  assert.deepEqual(inrPriceFor("BTC", q, NOW), { price: "5600274.5", date: "2026-12-01" });
});

test("a coin with no INR market is priced through USDT", () => {
  const q = quotes([
    { market: "XYZUSDT", last_price: "2.5", volume: "12.5", timestamp: secs("2026-12-01T06:00:00Z") },
    { market: "USDTINR", last_price: "90.1", volume: "12.5", timestamp: secs("2026-12-01T06:00:00Z") },
  ]);
  assert.deepEqual(inrPriceFor("XYZ", q, NOW), { price: "225.25", date: "2026-12-01" });
});

test("an INR market with no trades in a day falls back to USDT, and none at all leaves the coin unpriced", () => {
  const at = secs("2026-12-01T06:00:00Z");
  const halted = quotes([
    { market: "GLMINR", last_price: "9.86", volume: "0", timestamp: at },
    { market: "GLMUSDT", last_price: "0.1", volume: "500", timestamp: at },
    { market: "USDTINR", last_price: "90", volume: "1000", timestamp: at },
  ]);
  assert.deepEqual(inrPriceFor("GLM", halted, NOW), { price: "9", date: "2026-12-01" });
  assert.equal(inrPriceFor("GLM", quotes([{ market: "GLMINR", last_price: "9.86", volume: "0", timestamp: at }]), NOW), null);
  assert.equal(inrPriceFor("GLM", quotes([{ market: "GLMINR", last_price: "9.86", timestamp: at }]), NOW), null);
});

test("a snapshot over two days old, a zero price or no market leaves the coin unpriced", () => {
  const stale = quotes([{ market: "BTCINR", last_price: "5600274", volume: "12.5", timestamp: secs("2026-11-28T00:00:00Z") }]);
  assert.equal(inrPriceFor("BTC", stale, NOW), null);
  assert.equal(inrPriceFor("BTC", quotes([{ market: "BTCINR", last_price: "0", volume: "12.5", timestamp: secs("2026-12-01T06:00:00Z") }]), NOW), null);
  assert.equal(inrPriceFor("BTC", quotes([]), NOW), null);
});

function deps(over: Partial<CryptoDeps> = {}) {
  const calls = { fetch: 0, upserts: [] as unknown[], results: [] as (string | null)[] };
  const d: CryptoDeps = {
    listAssets: async () => [
      { id: "a1", isin: null, ticker: "BTC", exchange: "COINDCX", currency: "INR", created_at: "2026-11-01T00:00:00Z" },
      { id: "a2", isin: null, ticker: "NOPE", exchange: "COINDCX", currency: "INR", created_at: "2026-11-01T00:00:00Z" },
    ],
    assetIdsWithAnyPrice: async () => new Set(["a1", "a2"]),
    statuses: async () => [{ source: "coindcx", lastSuccess: new Date("2026-12-01T05:00:00Z"), lastError: null }] as never,
    fetchTicker: async () => {
      calls.fetch += 1;
      return [{ market: "BTCINR", last_price: "5600000", volume: "12.5", timestamp: secs("2026-12-01T06:00:00Z") }];
    },
    upsertPrices: async (rows) => {
      calls.upserts.push(...rows);
    },
    recordResult: async (_s, err) => {
      calls.results.push(err);
    },
    now: () => NOW,
    ...over,
  };
  return { d, calls };
}

test("prices refresh at most every six hours unless forced, and a coin without a market is counted missing", async () => {
  const fresh = deps();
  assert.equal((await refreshCryptoPrices(fresh.d)).fetched, false);
  assert.equal(fresh.calls.fetch, 0);

  const forced = deps();
  assert.deepEqual(await refreshCryptoPrices(forced.d, true), { fetched: true, priced: 1, missing: 1 });
  assert.deepEqual(forced.calls.upserts, [
    { asset_id: "a1", price_date: "2026-12-01", price: "5600000", source: "coindcx", currency: "INR" },
  ]);
  assert.deepEqual(forced.calls.results, [null]);
});

test("a failed fetch is recorded against the source", async () => {
  const { d, calls } = deps({ fetchTicker: async () => { throw new Error("HTTP 503"); } });
  await assert.rejects(refreshCryptoPrices(d, true));
  assert.deepEqual(calls.results, ["HTTP 503"]);
});

test("a forced refresh skips CoinDCX when it was tried in the last ten minutes", async () => {
  const { d, calls } = deps({ statuses: async () => [{ source: "coindcx", lastSuccess: new Date(NOW.getTime() - 5 * 60_000), lastError: null }] as never });
  assert.equal((await refreshCryptoPrices(d, true)).fetched, false);
  assert.equal(calls.fetch, 0);
});
