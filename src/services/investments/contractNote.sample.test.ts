import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readFirstSheet } from "./xlsx.js";
import { normalizeContractNote, readPdfItems } from "./contractNote.js";
import { fromScaled, toScaled } from "./units.js";

// Runs only on the owner's machine against real contract notes in ../investment-samples.
// The password comes from the owner's Groww workbook there; nothing here prints either file.
const dir = resolve(process.cwd(), "../investment-samples");
const find = (re: RegExp) => (existsSync(dir) ? readdirSync(dir).find((f) => re.test(f)) : undefined);
const sellDay = find(/^CONTRACT NOTE \d+\.pdf$/);
const optionsDay = find(/^Contract_Note_\d+_13-Aug-2026\.pdf$/);
const buyMar2024 = find(/^CONTRACT NOTE \d+ \(1\)\.pdf$/);
const buyJun2024 = find(/^CONTRACT NOTE \d+ \(2\)\.pdf$/);
const workbook = find(/^Mutual_Funds_\d+_/);

const password = () => {
  const rows = readFirstSheet(new Uint8Array(readFileSync(resolve(dir, workbook!))));
  return String(rows.find((r) => r[0] === "PAN")?.[1] ?? "");
};
const items = async (file: string) => readPdfItems(new Uint8Array(readFileSync(resolve(dir, file))), password());
const sum = (values: (string | null)[]) => fromScaled(values.reduce((a, v) => a + toScaled(v ?? "0"), 0n));

test("the 12 Jan 2026 sell-day note gives the exact fills and every charge", { skip: !(sellDay && workbook) && "no sample" }, async () => {
  const r = normalizeContractNote(await items(sellDay!));
  assert.deepEqual(r.refusals, []);
  const t = r.import!.transactions;
  const trades = t.filter((x) => x.txn_type === "sell");
  assert.equal(trades.length, 7);
  assert.equal(sum(trades.map((x) => x.amount)), "-26456.69");
  assert.equal(trades.find((x) => x.identity_key === "isin:INF769K01HI8")!.amount, "-4355.64");
  assert.ok(trades.some((x) => /^groww\|BSE\|\d{19}$/.test(x.source_key)));
  const levies = t.filter((x) => x.raw_type === "contract_note_levies");
  const dp = t.filter((x) => x.raw_type === "contract_note_dp");
  assert.equal(levies.length, 7);
  assert.equal(sum(levies.map((x) => x.amount)), "53.68");
  assert.equal(sum(dp.map((x) => x.amount)), "165.2");
  assert.ok(dp.every((x) => x.amount === "23.6"));
  assert.equal(r.import!.period_end, "2026-01-12");
});

test("the 13 Aug 2026 options-only note has nothing to import", { skip: !(optionsDay && workbook) && "no sample" }, async () => {
  const r = normalizeContractNote(await items(optionsDay!));
  assert.equal(r.import, null);
  assert.equal(r.refusals[0].code, "no_stock_trades");
});

const buyDay = (file: string | undefined, date: string, orders: number, invested: string, charges: string) =>
  test(`the ${date} buy-day note (2024 layout) gives every order and its charges`, { skip: !(file && workbook) && "no sample" }, async () => {
    const r = normalizeContractNote(await items(file!));
    assert.deepEqual(r.refusals, []);
    const t = r.import!.transactions;
    const buys = t.filter((x) => x.txn_type === "buy");
    assert.equal(buys.length, orders);
    assert.equal(new Set(buys.map((x) => x.source_key)).size, orders);
    assert.ok(buys.every((x) => /^groww\|NSE\|\d{16}$/.test(x.source_key)));
    assert.equal(sum(buys.map((x) => x.amount)), invested);
    assert.equal(sum(t.filter((x) => x.txn_type === "fee").map((x) => x.amount)), charges);
    assert.equal(t.filter((x) => x.raw_type === "contract_note_dp").length, 0);
    assert.equal(r.import!.period_end, date);
  });

buyDay(buyMar2024, "2024-03-06", 18, "28182.47", "21.78");
buyDay(buyJun2024, "2024-06-18", 4, "5968.25", "4.76");
