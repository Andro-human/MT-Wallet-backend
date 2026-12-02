import { test } from "node:test";
import assert from "node:assert/strict";
import {
  heldMonths,
  lastInMonth,
  monthEnd,
  parseCandles,
  parseMfapi,
  parseOldBhavcopy,
  parseYahooHistory,
  planBackfill,
  pricesItsMonth,
  type BackfillDeps,
  type HistoryAsset,
} from "./priceBackfill.js";

test("month ends handle short months and leap years", () => {
  assert.equal(monthEnd("2026-02"), "2026-02-28");
  assert.equal(monthEnd("2024-02"), "2024-02-29");
  assert.equal(monthEnd("2026-12"), "2026-12-31");
});

test("held months are those ending with units, including sold-out gaps and later rebuys", () => {
  const rows = [
    { asset_id: "a", txn_date: "2026-01-10", units: 5 },
    { asset_id: "a", txn_date: "2026-02-15", units: -5 },
    { asset_id: "a", txn_date: "2026-04-01", units: "2" },
    { asset_id: "b", txn_date: "2026-03-31", units: 1 },
    { asset_id: "b", txn_date: "2026-03-31", units: null },
  ];
  const held = heldMonths(rows, "2026-05");
  assert.deepEqual(held.get("a"), ["2026-01", "2026-04", "2026-05"]);
  assert.deepEqual(held.get("b"), ["2026-03", "2026-04", "2026-05"]);
  assert.deepEqual(heldMonths(rows, "2026-03").get("a"), ["2026-01"]);
});

test("each month takes its last point", () => {
  const series = [
    { date: "2026-01-30", price: "11" },
    { date: "2026-01-05", price: "10" },
    { date: "2026-02-27", price: "12" },
    { date: "2026-03-02", price: "13" },
  ];
  const out = lastInMonth(series, ["2026-01", "2026-03", "2026-04"]);
  assert.deepEqual([...out], [
    ["2026-01", { date: "2026-01-30", price: "11" }],
    ["2026-03", { date: "2026-03-02", price: "13" }],
  ]);
});

test("a mid-month point does not stand in for a month end, unless the series ends there", () => {
  const series = [
    { date: "2026-01-12", price: "10" },
    { date: "2026-02-26", price: "11" },
    { date: "2026-03-10", price: "12" },
  ];
  assert.deepEqual([...lastInMonth(series, ["2026-01", "2026-02", "2026-03"]).keys()], ["2026-02", "2026-03"]);
});

test("Yahoo closes before a split are put back in the units held then; the split day is not", () => {
  const at = (d: string) => Date.parse(`${d}T14:30:00Z`) / 1000;
  const yahoo = {
    chart: {
      result: [
        {
          meta: { currency: "USD", exchangeTimezoneName: "America/New_York" },
          timestamp: [at("2026-06-08"), at("2026-06-09"), at("2026-06-10")],
          indicators: { quote: [{ close: [120, 121, 122] }] },
          events: { splits: { [at("2026-06-09")]: { date: at("2026-06-09"), numerator: 10, denominator: 1 } } },
        },
      ],
    },
  };
  assert.deepEqual(parseYahooHistory(yahoo, "USD"), [
    { date: "2026-06-08", price: "1200" },
    { date: "2026-06-09", price: "121" },
    { date: "2026-06-10", price: "122" },
  ]);
});

test("only a row in a month's last week prices that month", () => {
  assert.equal(pricesItsMonth("2026-11-24"), true);
  assert.equal(pricesItsMonth("2026-11-23"), false);
  assert.equal(pricesItsMonth("2026-02-22"), true);
});

test("source replies parse into dated prices", () => {
  assert.deepEqual(parseMfapi({ data: [{ date: "28-11-2026", nav: "123.4567" }, { date: "bad", nav: "1" }] }), [
    { date: "2026-11-28", price: "123.4567" },
  ]);
  const yahoo = {
    chart: {
      result: [
        {
          meta: { currency: "USD", exchangeTimezoneName: "America/New_York" },
          timestamp: [Date.parse("2026-11-27T14:30:00Z") / 1000, Date.parse("2026-11-30T14:30:00Z") / 1000],
          indicators: { quote: [{ close: [100.5, null] }] },
        },
      ],
    },
  };
  assert.deepEqual(parseYahooHistory(yahoo, "USD"), [{ date: "2026-11-27", price: "100.5" }]);
  assert.deepEqual(parseYahooHistory(yahoo, "GBP"), []);
  assert.deepEqual(parseCandles([{ close: 61.25, time: Date.parse("2026-11-30T00:00:00Z") }]), [{ date: "2026-11-30", price: "61.25" }]);
  const csv = [
    "SYMBOL,SERIES,OPEN,HIGH,LOW,CLOSE,LAST,PREVCLOSE,TOTTRDQTY,TOTTRDVAL,TIMESTAMP,TOTALTRADES,ISIN,",
    "EXAMPLE,BE,1,1,1,99,1,1,1,1,30-JUN-2022,1,INE000A01011,",
    "EXAMPLE,EQ,1,1,1,101.5,1,1,1,1,30-JUN-2022,1,INE000A01011,",
  ].join("\n");
  assert.deepEqual(parseOldBhavcopy(csv).get("INE000A01011"), { date: "2022-06-30", price: "101.5" });
});

const asset = (over: Partial<HistoryAsset> & Pick<HistoryAsset, "id" | "asset_class">): HistoryAsset => ({
  name: "Example",
  isin: null,
  amfi_code: null,
  ticker: null,
  exchange: null,
  currency: "INR",
  ...over,
});

test("the plan prices only unpriced held months, and reports what it could not find", async () => {
  const fetched: string[] = [];
  const deps: BackfillDeps = {
    listAssets: async () => [
      asset({ id: "fund", asset_class: "mutual_fund", amfi_code: "100" }),
      asset({ id: "stock", asset_class: "in_stock", isin: "INE000A01011" }),
      asset({ id: "us", asset_class: "us_stock", ticker: "VWRA", exchange: "LSE", currency: "USD" }),
      asset({ id: "fd", asset_class: "fd" }),
    ],
    ledger: async () => [
      { asset_id: "fund", txn_date: "2026-08-10", units: 10 },
      { asset_id: "stock", txn_date: "2026-09-10", units: 3 },
      { asset_id: "us", txn_date: "2026-10-01", units: 1 },
    ],
    existingPriceDates: async () => [
      { asset_id: "fund", price_date: "2026-09-30" },
      { asset_id: "fund", price_date: "2026-10-02" },
      { asset_id: "fund", price_date: "2026-12-01" },
    ],
    mfapi: async () => [
      { date: "2026-08-29", price: "10" },
      { date: "2026-10-30", price: "11" },
    ],
    yahoo: async (symbol, from) => {
      fetched.push(`${symbol} ${from}`);
      return [{ date: "2026-10-30", price: "140" }];
    },
    coin: async () => [],
    bhavcopy: async (month) => (month === "2026-09" ? new Map([["INE000A01011", { date: "2026-09-30", price: "500" }]]) : null),
    usdInr: async () => new Map([["2026-10-30", "88.5"]]),
    log: () => {},
  };
  const plan = await planBackfill(deps, "2026-12-02");
  const fund = plan.coverage.find((r) => r.asset.id === "fund")!;
  assert.deepEqual([fund.monthsHeld, fund.alreadyPriced, fund.fromSource, fund.missing], [4, 1, 2, ["2026-11"]]);
  const stock = plan.coverage.find((r) => r.asset.id === "stock")!;
  assert.deepEqual(stock.missing, ["2026-10", "2026-11"]);
  assert.deepEqual(fetched, ["VWRA.L 2026-10-01"]);
  assert.deepEqual(
    plan.prices.map((p) => `${p.asset_id} ${p.price_date} ${p.price} ${p.currency} ${p.source}`).sort(),
    [
      "fund 2026-08-29 10 INR backfill:mfapi",
      "fund 2026-10-30 11 INR backfill:mfapi",
      "stock 2026-09-30 500 INR backfill:nse_archive",
      "us 2026-10-30 140 USD backfill:yahoo",
    ],
  );
  assert.deepEqual(plan.fx, [{ currency: "USD", rate_date: "2026-10-30", inr_per_unit: "88.5", source: "frankfurter" }]);
  assert.equal(plan.coverage.some((r) => r.asset.id === "fd"), false);
});

test("a fund whose stored prices end mid-month is not fetched again for that month", async () => {
  let fetched = 0;
  const plan = await planBackfill(
    {
      listAssets: async () => [{ id: "f", asset_class: "mutual_fund", name: "Merged Fund", isin: "INF000A01AA1", amfi_code: "1", ticker: null, exchange: null, currency: "INR" }],
      ledger: async () => [{ asset_id: "f", txn_date: "2026-01-05", units: "10" }],
      existingPriceDates: async () => [
        { asset_id: "f", price_date: "2026-01-30" },
        { asset_id: "f", price_date: "2026-02-12" },
      ],
      mfapi: async () => { fetched += 1; return []; },
      yahoo: async () => [],
      coin: async () => [],
      bhavcopy: async () => null,
      usdInr: async () => new Map(),
      log: () => {},
    },
    "2026-03-15",
  );
  assert.equal(fetched, 0);
  assert.deepEqual(plan.coverage[0].missing, []);
});
