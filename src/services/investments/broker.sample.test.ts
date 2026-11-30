import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readFirstSheet } from "./xlsx.js";
import { normalizeGrowwOrders, normalizeIndmoneyTrades } from "./brokerNormalize.js";
import { fromScaled, toScaled } from "./units.js";

// Runs only on the owner's machine against real exports in ../investment-samples.
// Private files never enter the repository, and nothing here prints their contents.
const dir = resolve(process.cwd(), "../investment-samples");
const find = (re: RegExp) => (existsSync(dir) ? readdirSync(dir).find((f) => re.test(f)) : undefined);
const growwOrders = find(/^Stocks_Order_History_.*_01-04-2020_/);
const indmoneyTrades = find(/^\d+_ALL_\d{8}_\d{8}_v\d+\.xlsx$/);

const netUnits = (rows: { identity_key: string; units: string | null }[]) => {
  const net = new Map<string, bigint>();
  for (const r of rows) net.set(r.identity_key, (net.get(r.identity_key) ?? 0n) + toScaled(r.units ?? "0"));
  return new Map([...net].filter(([, v]) => v !== 0n).map(([k, v]) => [k, fromScaled(v)]));
};

test("the full Groww order history nets to the holdings file", { skip: !growwOrders && "no Groww sample" }, () => {
  const r = normalizeGrowwOrders(readFirstSheet(new Uint8Array(readFileSync(resolve(dir, growwOrders!)))));
  assert.deepEqual(r.refusals, []);
  assert.equal(r.import!.transactions.length, 134);
  assert.equal(new Set(r.import!.transactions.map((t) => t.source_key)).size, 134);
  assert.deepEqual(netUnits(r.import!.transactions), new Map([
    ["isin:INE640G01020", "26"],
    ["isin:INF732E01037", "0.16"],
  ]));
});

test("the INDmoney trades report reads every filled trade", { skip: !indmoneyTrades && "no INDmoney sample" }, async () => {
  const r = await normalizeIndmoneyTrades(
    readFirstSheet(new Uint8Array(readFileSync(resolve(dir, indmoneyTrades!)))),
    async (dates) => new Map(dates.map((d) => [d, { rate: "90", rate_date: d }])),
  );
  assert.deepEqual(r.refusals, []);
  const trades = r.import!.transactions.filter((t) => t.txn_type === "buy");
  assert.equal(trades.length, 11);
  const commission = r.import!.transactions
    .filter((t) => t.txn_type === "fee")
    .reduce((sum, t) => sum + toScaled(t.amount!), 0n);
  assert.equal(fromScaled(commission), "4.17");
  assert.equal(netUnits(trades).get("ticker:US:VTI"), "1.4974114");
});
