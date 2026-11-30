import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeCas, type NormalizedImport } from "./casNormalize.js";
import { buildImportPlan, type ExistingLedgerRow } from "./importPlan.js";
import { syntheticCas } from "./__fixtures__/syntheticCas.js";

const normalized = () => {
  const result = normalizeCas(syntheticCas());
  return { imp: result.import!, schemes: result.schemes };
};

const asExisting = (imp: ReturnType<typeof normalized>["imp"]): ExistingLedgerRow[] =>
  imp.transactions.map((t) => ({
    source_key: t.source_key,
    identity_key: t.identity_key,
    account_ref: t.account_ref,
    txn_date: t.txn_date,
    units: t.units,
  }));

test("a first import reconciles and counts every row as new", () => {
  const { imp, schemes } = normalized();
  const plan = buildImportPlan(imp, schemes, []);
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.new_count, 17);
  assert.equal(plan.existing_count, 0);
  assert.deepEqual(plan.funds.map((f) => [f.derived_units, f.reconciled]), [["250", true], ["0", true]]);
});

test("importing the same statement again adds nothing and still reconciles", () => {
  const { imp, schemes } = normalized();
  const plan = buildImportPlan(imp, schemes, asExisting(imp));
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.new_count, 0);
  assert.equal(plan.existing_count, 17);
  assert.equal(plan.funds[0].derived_units, "250");
});

test("a dropped row is caught as a units mismatch", () => {
  const { imp, schemes } = normalized();
  imp.transactions = imp.transactions.filter((t) => !(t.txn_date === "2026-05-05" && t.txn_type === "buy"));
  const plan = buildImportPlan(imp, schemes, []);
  assert.equal(plan.refusals.length, 1);
  assert.equal(plan.refusals[0].code, "units_mismatch");
  assert.equal(plan.funds[0].reconciled, false);
  assert.equal(plan.funds[0].derived_units, "170");
});

test("a statement that starts mid-history reconciles against rows already stored", () => {
  const { imp, schemes } = normalized();
  const stored = asExisting(imp).filter((row) => row.txn_date < "2026-05-01");
  imp.transactions = imp.transactions.filter((t) => t.txn_date >= "2026-05-01");
  const plan = buildImportPlan(imp, schemes, stored);
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.funds[0].derived_units, "250");
});

test("stored rows dated after the statement's end are not counted toward it", () => {
  const { imp, schemes } = normalized();
  const later: ExistingLedgerRow = {
    source_key: "cas|later",
    identity_key: "isin:INF000A01011",
    account_ref: "1111111 / 0",
    txn_date: "2026-07-05",
    units: "75.000",
  };
  const plan = buildImportPlan(imp, schemes, [later]);
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.funds[0].derived_units, "250");
});

test("the same fund in two folios is reconciled per folio", () => {
  const cas = syntheticCas();
  cas.folios![1].schemes[0].isin = "INF000A01011";
  const result = normalizeCas(cas);
  const plan = buildImportPlan(result.import!, result.schemes, []);
  assert.deepEqual(plan.refusals, []);
  assert.deepEqual(plan.funds.map((f) => [f.account_ref, f.derived_units]), [["1111111 / 0", "250"], ["2222222", "0"]]);
});

test("crypto is short beyond a millionth of a coin, where a fund is allowed 0.001 units", () => {
  const imp: NormalizedImport = {
    source_kind: "coindcx_trades",
    account_ref: "coindcx",
    period_start: "2025-04-01",
    period_end: "2026-03-31",
    assets: [{ identity_key: "crypto:BTC", asset_class: "crypto", name: "Bitcoin", isin: null, currency: "INR" }],
    transactions: [
      { identity_key: "crypto:BTC", account_ref: "coindcx", txn_date: "2025-06-10", txn_type: "sell", raw_type: "SELL", description: null, units: "-0.0005", price: null, amount: "-3000", currency: "INR", amount_inr: "-3000", source_key: "s1" },
    ],
    observations: [],
  };
  const plan = buildImportPlan(imp, [{ identity_key: "crypto:BTC", name: "Bitcoin", isin: null, account_ref: "coindcx", closing_units: null }], []);
  assert.equal(plan.funds[0].short, true);
  assert.equal(plan.notes[0].code, "incomplete_history");
});
