import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeCas, parseStatementDate } from "./casNormalize.js";
import { syntheticCas } from "./__fixtures__/syntheticCas.js";

test("statement dates become ISO dates", () => {
  assert.equal(parseStatementDate("01-Apr-2016"), "2016-04-01");
  assert.equal(parseStatementDate("31-DEC-2026"), "2026-12-31");
  assert.equal(parseStatementDate("2026-12-31"), null);
});

test("a detailed CAS becomes assets, ledger rows and closing observations", () => {
  const { import: imp, schemes, refusals } = normalizeCas(syntheticCas());
  assert.deepEqual(refusals, []);
  assert.ok(imp);
  assert.equal(imp.period_start, "2020-01-01");
  assert.equal(imp.period_end, "2026-06-30");
  assert.deepEqual(imp.assets.map((a) => a.identity_key), ["isin:INF000A01011", "isin:INF000B01012"]);
  assert.equal(imp.transactions.length, 17);
  assert.equal(schemes[0].account_ref, "1111111 / 0");
  assert.deepEqual(
    imp.observations.map((o) => [o.identity_key, o.as_of, o.units]),
    [["isin:INF000A01011", "2026-06-30", "250"], ["isin:INF000B01012", "2026-06-30", "0"]],
  );
});

test("each statement row type maps to a ledger type and keeps the printed type", () => {
  const { import: imp } = normalizeCas(syntheticCas());
  const byRaw = new Map(imp!.transactions.map((t) => [t.raw_type, t.txn_type]));
  assert.equal(byRaw.get("PURCHASE_SIP"), "buy");
  assert.equal(byRaw.get("PURCHASE"), "buy");
  assert.equal(byRaw.get("REDEMPTION"), "sell");
  assert.equal(byRaw.get("STAMP_DUTY_TAX"), "tax");
  assert.equal(byRaw.get("STT_TAX"), "tax");
  assert.equal(byRaw.get("REVERSAL"), "reversal");
});

test("a cancelled-SIP notice is not a ledger row", () => {
  const { import: imp } = normalizeCas(syntheticCas());
  assert.equal(imp!.transactions.some((t) => t.raw_type === "MISC"), false);
});

test("every row gets a distinct key, including identical same-day stamp duty rows", () => {
  const { import: imp } = normalizeCas(syntheticCas());
  const keys = imp!.transactions.map((t) => t.source_key);
  assert.equal(new Set(keys).size, keys.length);
  const duty = imp!.transactions.filter((t) => t.txn_date === "2026-02-05" && t.raw_type === "STAMP_DUTY_TAX");
  assert.deepEqual(duty.map((t) => t.source_key.slice(-2)), ["|0", "|1"]);
});

test("keys do not depend on the parser's classification or number formatting", () => {
  const original = normalizeCas(syntheticCas()).import!.transactions.map((t) => t.source_key);
  const changed = syntheticCas();
  for (const folio of changed.folios!) {
    for (const scheme of folio.schemes) {
      for (const txn of scheme.transactions) {
        if (txn.type === "PURCHASE_SIP") txn.type = "PURCHASE";
        if (txn.amount === "9999.50") txn.amount = "9999.5";
      }
    }
  }
  assert.deepEqual(normalizeCas(changed).import!.transactions.map((t) => t.source_key), original);
});

test("a summary statement is refused with an explanation", () => {
  const cas = syntheticCas();
  cas.cas_type = "SUMMARY";
  const result = normalizeCas(cas);
  assert.equal(result.import, null);
  assert.equal(result.refusals[0].code, "not_detailed");
});

test("a depository statement is refused as unsupported", () => {
  const result = normalizeCas({ file_type: "CDSL" });
  assert.equal(result.import, null);
  assert.equal(result.refusals[0].code, "unsupported");
});

test("parser warnings, a missing ISIN, a zero-unit buy and an unknown row each refuse", () => {
  const warned = syntheticCas();
  warned.parse_warnings = ["something"];
  assert.equal(normalizeCas(warned).refusals[0].code, "parser_warnings");

  const noIsin = syntheticCas();
  noIsin.folios![0].schemes[0].isin = null;
  assert.equal(normalizeCas(noIsin).refusals[0].code, "no_isin");

  const zero = syntheticCas();
  zero.folios![0].schemes[0].transactions[0].units = "0.000";
  assert.equal(normalizeCas(zero).refusals[0].code, "zero_row");

  const unknown = syntheticCas();
  unknown.folios![0].schemes[0].transactions[0].type = "SEGREGATION";
  assert.equal(normalizeCas(unknown).refusals[0].code, "unsupported_row");
});
