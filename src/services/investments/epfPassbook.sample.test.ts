import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { readPdfItems } from "./contractNote.js";
import { normalizeEpfPassbook } from "./epfPassbook.js";
import { SAMPLE_DIR, expected, sampleFile } from "./__fixtures__/privateSamples.js";

// Runs only on the owner's machine. The password is read from a file beside
// the passbook; nothing here prints either.
const want = expected?.epfPassbook;
const file = sampleFile(want?.file);
const passwordFile = resolve(SAMPLE_DIR, ".epf-password");

test("the owner's EPF passbook reconciles and reads as expected", { skip: !(file && existsSync(passwordFile)) && "no sample" }, async () => {
  const items = await readPdfItems(new Uint8Array(readFileSync(file!)), readFileSync(passwordFile, "utf-8").trim());
  const r = normalizeEpfPassbook(items, want.asOf);
  // Failures name the check only: the figures are the owner's.
  assert.ok(r.refusals.length === 0, `refused: ${r.refusals.map((x) => x.code).join(", ")}`);
  const imp = r.import!;
  const contributions = imp.transactions.filter((t) => t.txn_type === "contribution" && t.raw_type !== "pension");
  assert.ok(new Set(contributions.map((t) => t.txn_date)).size === want.contributionMonths, "contribution month count");
  assert.ok(imp.transactions.filter((t) => t.txn_type === "interest").length === want.interestYears * 2, "interest row count");
  assert.ok(imp.observations[0].as_of === want.asOf, "balance date");
  const header = String(Number(want.employeeBalance) + Number(want.employerBalance));
  assert.ok(imp.observations[0].value === header, "balance equals the header");
  const ledger = imp.transactions.reduce((s, t) => (t.raw_type === "pension" ? s : s + Number(t.amount)), 0);
  assert.ok(String(ledger) === header, "rows add up to the header balance");
});
