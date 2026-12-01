import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFirstSheet } from "./xlsx.js";
import { normalizeContractNote, readPdfItems } from "./contractNote.js";
import { fromScaled, toScaled } from "./units.js";
import { expected, sampleFile } from "./__fixtures__/privateSamples.js";

// Runs only on the owner's machine. The password comes from the owner's Groww
// workbook beside the notes; nothing here prints either file.
const workbook = sampleFile("^Mutual_Funds_\\d+_");

const password = () => {
  const rows = readFirstSheet(new Uint8Array(readFileSync(workbook!)));
  return String(rows.find((r) => r[0] === "PAN")?.[1] ?? "").trim().toUpperCase();
};
const sum = (values: (string | null)[]) => fromScaled(values.reduce((a, v) => a + toScaled(v ?? "0"), 0n));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
for (const [i, want] of ((expected?.contractNotes ?? []) as any[]).entries()) {
  const file = sampleFile(want.file);
  test(`private contract note ${i + 1} reads as expected`, { skip: !(file && workbook) && "no sample" }, async () => {
    const r = normalizeContractNote(await readPdfItems(new Uint8Array(readFileSync(file!)), password()));
    if (want.refused) {
      assert.equal(r.import, null);
      assert.equal(r.refusals[0].code, want.refused);
      return;
    }
    assert.deepEqual(r.refusals, []);
    const t = r.import!.transactions;
    const trades = t.filter((x) => x.txn_type === want.side);
    assert.equal(trades.length, want.orders);
    assert.equal(new Set(trades.map((x) => x.source_key)).size, want.orders);
    assert.equal(sum(trades.map((x) => x.amount)), want.total);
    assert.equal(r.import!.period_end, want.date);
    if (want.oneOrder) assert.equal(trades.find((x) => x.identity_key === want.oneOrder.identity_key)!.amount, want.oneOrder.amount);
    if (want.bse19) assert.ok(trades.some((x) => /^groww\|BSE\|\d{19}$/.test(x.source_key)));
    if (want.nse16) assert.ok(trades.every((x) => /^groww\|NSE\|\d{16}$/.test(x.source_key)));
    if (want.charges) assert.equal(sum(t.filter((x) => x.txn_type === "fee").map((x) => x.amount)), want.charges);
    const dp = t.filter((x) => x.raw_type === "contract_note_dp");
    if (want.noDp) assert.equal(dp.length, 0);
    if (want.levies) {
      const levies = t.filter((x) => x.raw_type === "contract_note_levies");
      assert.equal(levies.length, want.levies.rows);
      assert.equal(sum(levies.map((x) => x.amount)), want.levies.total);
    }
    if (want.dp) {
      assert.equal(sum(dp.map((x) => x.amount)), want.dp.total);
      assert.ok(dp.every((x) => x.amount === want.dp.each));
    }
  });
}
