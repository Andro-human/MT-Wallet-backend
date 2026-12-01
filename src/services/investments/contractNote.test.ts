import { test } from "node:test";
import assert from "node:assert/strict";
import { checkAgainstStoredGroww, completeBseOrderKeys, isContractNote, normalizeContractNote, splitPaise, type PdfItem } from "./contractNote.js";
import type { ExistingLedgerRow } from "./importPlan.js";
import type { NormalizedImport } from "./casNormalize.js";
import { line, syntheticContractNote } from "./__fixtures__/syntheticContractNote.js";

const note = syntheticContractNote;

const ok = (items: PdfItem[]) => {
  const r = normalizeContractNote(items);
  assert.deepEqual(r.refusals, []);
  return r.import!;
};
const refusedWith = (items: PdfItem[], code: string) => {
  const r = normalizeContractNote(items);
  assert.equal(r.import, null);
  assert.equal(r.refusals[0].code, code, r.refusals[0].message);
};

test("a contract note is recognised by its first-page labels", () => {
  assert.equal(isContractNote(note()), true);
  assert.equal(isContractNote(line(1, 10, [[10, "Consolidated Account Statement"]])), false);
});

test("each order becomes one sell row keyed like the export, with fills combined", () => {
  const imp = ok(note());
  const trades = imp.transactions.filter((t) => t.txn_type === "sell");
  assert.deepEqual(trades.map((t) => [t.source_key, t.units, t.amount, t.price, t.description]), [
    ["groww|NSE|1300000000000001", "-10", "-1000", "100", "NSE"],
    ["groww|BSE|1999990000000001123", "-5", "-1000", "200", "BSE"],
  ]);
  assert.equal(imp.source_kind, "groww_contract_note");
  assert.equal(imp.account_ref, "1234567890");
  assert.equal(imp.period_start, "2026-01-12");
  assert.equal(imp.assets[0].name, "EXAMPLE STEEL LTD");
  assert.equal(imp.assets[0].price_source, "nse");
  assert.ok(trades.every((t) => t.currency === "INR" && t.amount_inr === t.amount));
});

test("charges become one levies row and one DP row per stock, summing to the printed figures", () => {
  const fees = ok(note()).transactions.filter((t) => t.txn_type === "fee");
  const by = (kind: string) => Object.fromEntries(fees.filter((f) => f.raw_type === kind).map((f) => [f.identity_key, f.amount]));
  assert.deepEqual(by("contract_note_levies"), { "isin:INE000A01011": "6.95", "isin:INF000B01012": "6.93" });
  assert.deepEqual(by("contract_note_dp"), { "isin:INE000A01011": "23.6", "isin:INF000B01012": "23.6" });
  const levies = fees.find((f) => f.identity_key === "isin:INE000A01011" && f.raw_type === "contract_note_levies")!;
  assert.equal(levies.description, "Contract note CN/26/0000000001: brokerage 5.00, exchange 0.03, GST 0.91, STT 1.00, SEBI 0.01");
  assert.equal(levies.source_key, "groww-cn|1234567890|2026-01-12|levies|INE000A01011");
  assert.ok(fees.every((f) => f.units === null && f.price === null));
});

const shortNote = () => ok(note({ wrap: false }));
const exportBse = (key: string, over: Partial<ExistingLedgerRow> = {}): ExistingLedgerRow => ({
  source_key: key, identity_key: "isin:INF000B01012", account_ref: "1234567890", txn_date: "2026-01-12",
  units: "-5.00000000", source_kind: "groww_orders", txn_type: "sell", amount: "-1000.00000000", ...over,
});

test("a BSE order number cut to 16 digits is completed from the one stored order it begins", () => {
  assert.ok(shortNote().transactions.some((t) => t.source_key === "groww|BSE|1999990000000001"));
  const r = completeBseOrderKeys(shortNote(), [exportBse("groww|BSE|1999990000000001123")]);
  assert.deepEqual(r.refusals, []);
  assert.ok(r.transactions.some((t) => t.source_key === "groww|BSE|1999990000000001123"));
});

test("a cut BSE order number with no stored order, or several, refuses the note", () => {
  assert.equal(completeBseOrderKeys(shortNote(), [])[`refusals`][0].code, "bse_order_truncated");
  const two = [exportBse("groww|BSE|1999990000000001123"), exportBse("groww|BSE|1999990000000001456")];
  assert.equal(completeBseOrderKeys(shortNote(), two).refusals[0].code, "bse_order_truncated");
  const otherDay = [exportBse("groww|BSE|1999990000000001123", { txn_date: "2026-01-13" })];
  assert.equal(completeBseOrderKeys(shortNote(), otherDay).refusals[0].code, "bse_order_truncated");
});

test("a DP invoice line without a depository name is read", () => {
  const items = note().map((i) => (i.str === "CDSL DP Charges" ? { ...i, str: "DP Charges" } : i));
  const dp = ok(items).transactions.filter((t) => t.raw_type === "contract_note_dp");
  assert.equal(dp.length, 2);
  assert.ok(dp[0].description!.includes("DP 4.13"));
});

test("fills that do not add up to their total are refused", () => {
  refusedWith(note({ badTotal: true }), "checks_failed");
});

test("a net amount that does not equal the obligation less charges is refused", () => {
  refusedWith(note({ netAmount: "1986.13" }), "checks_failed");
});

test("a net rate that differs from the trade price is an unsupported layout", () => {
  refusedWith(note({ netRate: "99.69" }), "unsupported_layout");
});

test("an unknown charge row is an unsupported layout", () => {
  refusedWith(note({ extraCharge: true, netAmount: "1985.62" }), "unsupported_layout");
});

test("a DP charge before GST that does not split evenly across the stocks sold is refused", () => {
  const items = note().map((i) => (i.str === "33.00" ? { ...i, str: "33.01" } : i.str === "38.94" ? { ...i, str: "38.95" } : i));
  refusedWith(items.map((i) => (i.str === "47.20" ? { ...i, str: "47.21" } : i)), "checks_failed");
});

test("GST that does not divide evenly is split in paise so the parts still sum", () => {
  const items = note().map((i) => (i.str === "5.94" ? { ...i, str: "5.95" } : i.str === "38.94" ? { ...i, str: "38.95" } : i.str === "47.20" ? { ...i, str: "47.21" } : i));
  const dp = ok(items).transactions.filter((t) => t.raw_type === "contract_note_dp").map((t) => t.amount);
  assert.deepEqual(dp.sort(), ["23.6", "23.61"]);
});

test("a value in the options column makes it a mixed day, which is refused", () => {
  refusedWith(note({ optionsCharge: true }), "unsupported_day");
});

test("a buy day stores positive amounts and has no DP charges", () => {
  const imp = ok(note({ buy: true, netAmount: "-2013.88" }));
  const buys = imp.transactions.filter((t) => t.txn_type === "buy");
  assert.deepEqual(buys.map((t) => [t.units, t.amount]), [["10", "1000"], ["5", "1000"]]);
  assert.equal(imp.transactions.filter((t) => t.raw_type === "contract_note_dp").length, 0);
});

test("buying and selling the same stock on one day is refused as intraday", () => {
  const items = note().map((i) => (i.page === 5 && i.y === 996 && i.str === "S" ? { ...i, str: "B" } : i));
  refusedWith(items, "unsupported_day");
});

test("an options-only note has nothing to import", () => {
  refusedWith(note({ optionsOnly: true }), "no_stock_trades");
});

test("splitting in paise gives the remainder to the largest fractions, ties to the lower ISIN", () => {
  const parts = splitPaise(181n, [["INF000B01012", 1000n], ["INE000A01011", 1000n]]);
  assert.equal(parts.get("INE000A01011"), 91n);
  assert.equal(parts.get("INF000B01012"), 90n);
  const three = splitPaise(100n, [["A", 1n], ["B", 1n], ["C", 1n]]);
  assert.equal([...three.values()].reduce((a, b) => a + b, 0n), 100n);
  assert.throws(() => splitPaise(5n, [["A", 0n]]));
});

const incoming = (): NormalizedImport => ok(note());
const stored = (over: Partial<ExistingLedgerRow> = {}): ExistingLedgerRow => ({
  source_key: "groww|NSE|1300000000000001",
  identity_key: "isin:INE000A01011",
  account_ref: "1234567890",
  txn_date: "2026-01-12",
  units: "-10.00000000",
  source_kind: "groww_orders",
  txn_type: "sell",
  amount: "-999.80000000",
  ...over,
});

test("a note replacing matching export rows passes the cross-check", () => {
  assert.deepEqual(checkAgainstStoredGroww(incoming(), [stored()]), []);
});

test("a client code that differs from the stored Groww rows is refused", () => {
  assert.equal(checkAgainstStoredGroww(incoming(), [stored({ account_ref: "999" })])[0].code, "account_mismatch");
});

test("a stored order on the same day that the note does not produce is refused as a key mismatch", () => {
  const codes = checkAgainstStoredGroww(incoming(), [stored({ source_key: "groww|NSE|1300000000000099" })]).map((r) => r.code);
  assert.deepEqual(codes, ["key_mismatch"]);
  const ordinal = checkAgainstStoredGroww(incoming(), [stored(), stored({ source_key: "groww|NSE|1300000000000001|1" })]);
  assert.deepEqual(ordinal.map((r) => r.code), ["key_mismatch"]);
});

test("a replacement that changes units, or moves the amount beyond price rounding, is refused", () => {
  assert.equal(checkAgainstStoredGroww(incoming(), [stored({ units: "-9.00000000" })])[0].code, "upgrade_mismatch");
  assert.deepEqual(checkAgainstStoredGroww(incoming(), [stored({ amount: "-1005.00000000" })]), [], "10 shares may move ₹5");
  assert.equal(checkAgainstStoredGroww(incoming(), [stored({ amount: "-1005.01000000" })])[0].code, "upgrade_mismatch");
});

test("an export imported over stored contract-note rows gets the same check in reverse", () => {
  const exportImport: NormalizedImport = { ...incoming(), source_kind: "groww_orders", transactions: incoming().transactions.slice(0, 1) };
  const cn = stored({ source_kind: "groww_contract_note", source_key: "groww|NSE|1300000000000001", amount: "-1000.00000000" });
  assert.deepEqual(checkAgainstStoredGroww(exportImport, [cn]), []);
  const extra = stored({ source_kind: "groww_contract_note", source_key: "groww|NSE|1300000000000077" });
  assert.equal(checkAgainstStoredGroww(exportImport, [cn, extra])[0].code, "key_mismatch");
});

test("rows from other sources are not cross-checked", () => {
  assert.deepEqual(checkAgainstStoredGroww(incoming(), [stored({ source_kind: "cas_detailed", account_ref: "x" })]), []);
});
