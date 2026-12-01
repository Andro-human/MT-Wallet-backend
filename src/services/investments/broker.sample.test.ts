import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFirstSheet } from "./xlsx.js";
import { normalizeGrowwOrders, normalizeIndmoneyTrades } from "./brokerNormalize.js";
import { fromScaled, toScaled } from "./units.js";
import { expected, sampleFile } from "./__fixtures__/privateSamples.js";

// Runs only on the owner's machine; nothing here prints the files' contents.
const growwOrders = sampleFile(expected?.growwOrders?.file);
const indmoneyTrades = sampleFile(expected?.indmoneyTrades?.file);

const netUnits = (rows: { identity_key: string; units: string | null }[]) => {
  const net = new Map<string, bigint>();
  for (const r of rows) net.set(r.identity_key, (net.get(r.identity_key) ?? 0n) + toScaled(r.units ?? "0"));
  return Object.fromEntries([...net].filter(([, v]) => v !== 0n).map(([k, v]) => [k, fromScaled(v)]));
};

test("the full Groww order history nets to the holdings file", { skip: !growwOrders && "no Groww sample" }, () => {
  const want = expected.growwOrders;
  const r = normalizeGrowwOrders(readFirstSheet(new Uint8Array(readFileSync(growwOrders!))));
  assert.deepEqual(r.refusals, []);
  assert.equal(r.import!.transactions.length, want.transactions);
  assert.equal(new Set(r.import!.transactions.map((t) => t.source_key)).size, want.transactions);
  assert.deepEqual(netUnits(r.import!.transactions), want.netUnits);
});

test("the INDmoney trades report reads every filled trade", { skip: !indmoneyTrades && "no INDmoney sample" }, async () => {
  const want = expected.indmoneyTrades;
  const r = await normalizeIndmoneyTrades(
    readFirstSheet(new Uint8Array(readFileSync(indmoneyTrades!))),
    async (dates) => new Map(dates.map((d) => [d, { rate: "90", rate_date: d }])),
  );
  assert.deepEqual(r.refusals, []);
  const trades = r.import!.transactions.filter((t) => t.txn_type === "buy");
  assert.equal(trades.length, want.buys);
  const commission = r.import!.transactions
    .filter((t) => t.txn_type === "fee")
    .reduce((sum, t) => sum + toScaled(t.amount!), 0n);
  assert.equal(fromScaled(commission), want.commission);
  const net = netUnits(trades);
  for (const [key, units] of Object.entries(want.netUnits)) assert.equal(net[key], units);
});
