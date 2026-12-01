import { test } from "node:test";
import assert from "node:assert/strict";
import { refreshAllPricesNow, type RefreshJobs } from "./priceRefresh.js";

const jobs = (calls: string[], fail: string[] = []): RefreshJobs =>
  Object.fromEntries(
    (["amfi", "nse", "usdinr", "alphavantage", "yahoo", "coindcx"] as const).map((s) => [
      s,
      async () => {
        calls.push(s);
        await new Promise((r) => setTimeout(r, 5));
        if (fail.includes(s)) throw new Error("down");
      },
    ]),
  ) as unknown as RefreshJobs;

test("every source runs, and one failing source does not stop the rest", async () => {
  const calls: string[] = [];
  const r = await refreshAllPricesNow(jobs(calls, ["nse"]));
  assert.deepEqual(calls.sort(), ["alphavantage", "amfi", "coindcx", "nse", "usdinr", "yahoo"]);
  assert.deepEqual(r.failed, ["nse"]);
});

test("a second request during a run joins it instead of fetching again", async () => {
  const calls: string[] = [];
  const [a, b] = await Promise.all([refreshAllPricesNow(jobs(calls)), refreshAllPricesNow(jobs(calls))]);
  assert.equal(calls.length, 6);
  assert.deepEqual(a, b);
});
