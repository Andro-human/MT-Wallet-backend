import { test } from "node:test";
import assert from "node:assert/strict";
import { adjustForSplits, BENCHMARK_KEYS, historyStartsLate, parseYahooAdjusted, refreshBenchmarks, type BenchmarkDeps, type BenchmarkRow } from "./benchmarks.js";

test("Yahoo's adjusted closes are read, dated in New York, and refused in another currency", () => {
  const body = {
    chart: {
      result: [
        {
          meta: { currency: "USD", exchangeTimezoneName: "America/New_York" },
          timestamp: [Date.parse("2026-11-27T14:30:00Z") / 1000, Date.parse("2026-11-30T14:30:00Z") / 1000],
          indicators: { quote: [{ close: [500, 501] }], adjclose: [{ adjclose: [498.5, null] }] },
        },
      ],
    },
  };
  assert.deepEqual(parseYahooAdjusted(body, "USD"), [{ date: "2026-11-27", price: "498.5" }]);
  assert.deepEqual(parseYahooAdjusted(body, "INR"), []);
});

const deps = (over: Partial<BenchmarkDeps> = {}) => {
  const saved: BenchmarkRow[] = [];
  const fx: string[] = [];
  const recorded: string[] = [];
  const d: BenchmarkDeps = {
    earliestTrade: async () => "2026-01-10",
    earliestStored: async () => "2026-01-05",
    mfapi: async () => [
      { date: "2026-01-02", price: "99" },
      { date: "2026-01-05", price: "100" },
      { date: "2026-01-12", price: "101" },
    ],
    yahoo: async () => [{ date: "2026-01-12", price: "400" }],
    usdInr: async () => new Map([["2026-01-12", "86.1"]]),
    save: async (rows) => {
      saved.push(...rows);
    },
    saveFx: async (rows) => {
      fx.push(...rows.map((r) => r.rate_date));
    },
    record: async (key, error) => {
      recorded.push(`${key}:${error ?? "ok"}`);
    },
    ...over,
  };
  return { d, saved, fx, recorded };
};

test("every benchmark is stored from a week before the earliest trade, with USD/INR for the dollar ones", async () => {
  const { d, saved, fx } = deps();
  const result = await refreshBenchmarks(d, "2026-01-15");
  assert.equal(Object.keys(result.stored).length, BENCHMARK_KEYS.length);
  assert.deepEqual(
    saved.filter((r) => r.benchmark === "midcap150").map((r) => r.price_date),
    ["2026-01-05", "2026-01-12"],
  );
  assert.equal(saved.find((r) => r.benchmark === "nasdaq100")?.currency, "USD");
  assert.deepEqual(fx, ["2026-01-12"]);
});

test("nothing is fetched without a trade", async () => {
  const { d, saved } = deps({ earliestTrade: async () => null });
  const result = await refreshBenchmarks(d, "2026-01-15");
  assert.deepEqual(result.stored, {});
  assert.equal(saved.length, 0);
});

test("a failing source or a jump too large for the market fails only that benchmark", async () => {
  const { d, saved, recorded } = deps({
    mfapi: async (code) => {
      if (code === "147622") throw new Error("HTTP 502 from api.mfapi.in");
      if (code === "148408")
        return [
          { date: "2026-01-05", price: "40" },
          { date: "2026-01-06", price: "73" },
        ];
      return [{ date: "2026-01-12", price: "101" }];
    },
  });
  const result = await refreshBenchmarks(d, "2026-01-15");
  assert.match(result.failed.midcap150 ?? "", /502/);
  assert.match(result.failed.niftyit ?? "", /2026-01-06/);
  assert.equal(result.stored.nifty50, 1);
  assert.ok(!saved.some((r) => r.benchmark === "midcap150" || r.benchmark === "niftyit"));
  assert.ok(recorded.includes("nifty50:ok"));
  assert.ok(recorded.some((r) => r.startsWith("midcap150:HTTP 502")));
});

test("no USD/INR is fetched when no dollar benchmark was stored", async () => {
  let asked = false;
  const { d } = deps({
    yahoo: async () => {
      throw new Error("HTTP 429 from query1.finance.yahoo.com");
    },
    usdInr: async () => {
      asked = true;
      return new Map();
    },
  });
  const result = await refreshBenchmarks(d, "2026-01-15");
  assert.equal(asked, false);
  assert.ok(result.failed.sp500 && result.failed.nasdaq100);
});

test("a split rescales the points before it; any other large jump is refused", () => {
  assert.deepEqual(adjustForSplits([{ date: "a", price: "100" }, { date: "b", price: "130" }]), {
    points: [{ date: "a", price: "100" }, { date: "b", price: "130" }],
  });
  assert.deepEqual(
    adjustForSplits([
      { date: "a", price: "1000" },
      { date: "b", price: "1010" },
      { date: "c", price: "102" },
      { date: "d", price: "104" },
    ]),
    { points: [{ date: "a", price: "100" }, { date: "b", price: "101" }, { date: "c", price: "102" }, { date: "d", price: "104" }] },
  );
  assert.deepEqual(adjustForSplits([{ date: "a", price: "2801" }, { date: "b", price: "102" }]), { jump: "b" });
});

test("a forced run inside the gap still goes ahead when an import moved the earliest trade before the stored history", async () => {
  const { d } = deps();
  assert.equal(await historyStartsLate(d), false);
  assert.equal(await historyStartsLate({ ...d, earliestTrade: async () => "2025-06-01" }), true);
  assert.equal(await historyStartsLate({ ...d, earliestStored: async () => null }), true);
  assert.equal(await historyStartsLate({ ...d, earliestTrade: async () => null }), false);
});
