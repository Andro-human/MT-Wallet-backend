import { test } from "node:test";
import assert from "node:assert/strict";
import { isEpfPassbook, normalizeEpfPassbook } from "./epfPassbook.js";
import {
  SYNTHETIC_MEMBER_ID,
  monthRow,
  passbookLines,
  syntheticPassbook,
  syntheticPassbookSpec,
  toItems,
} from "./__fixtures__/syntheticEpfPassbook.js";

const ok = (items = syntheticPassbook()) => {
  const r = normalizeEpfPassbook(items);
  assert.deepEqual(r.refusals, []);
  assert.ok(r.import);
  return r.import;
};

test("a passbook is recognised, and other PDFs are not", () => {
  assert.equal(isEpfPassbook(syntheticPassbook()), true);
  assert.equal(isEpfPassbook([{ page: 1, x: 0, y: 0, width: 10, str: "Contract Note no." }]), false);
});

test("each share of each month becomes a contribution, and pension rows carry the pension raw type", () => {
  const imp = ok();
  const contributions = imp.transactions.filter((t) => t.txn_type === "contribution");
  assert.equal(contributions.length, 15);
  const first = contributions.filter((t) => t.txn_date === "2025-08-14");
  assert.deepEqual(
    first.map((t) => [t.raw_type, t.amount]),
    [["employee", "1800"], ["employer", "550"], ["pension", "1250"]],
  );
  assert.equal(first[0].description, "Contribution for Jul-2025");
  assert.ok(contributions.every((t) => t.units === null && t.amount_inr === t.amount && t.currency === "INR"));
});

test("interest is one row per share for a finished year, dated at its close, and none for a year with no interest yet", () => {
  const interest = ok().transactions.filter((t) => t.txn_type === "interest");
  assert.deepEqual(
    interest.map((t) => [t.raw_type, t.txn_date, t.amount]),
    [["employee", "2026-03-31", "500"], ["employer", "2026-03-31", "150"]],
  );
});

test("the balance is dated when the passbook was printed, not at the year end the header names", () => {
  const imp = ok();
  assert.equal(imp.period_end, "2026-11-09");
  assert.deepEqual(imp.observations, [
    { identity_key: imp.assets[0].identity_key, account_ref: "", as_of: "2026-11-09", opening_units: null, units: null, value: "12900" },
  ]);
});

test("the member ID is hashed into the identity and keys, never stored as printed", () => {
  const imp = ok();
  assert.match(imp.assets[0].identity_key, /^epf:[0-9a-f]{16}$/);
  assert.equal(imp.assets[0].asset_class, "epf");
  assert.equal(imp.assets[0].name, "EPF · Example Software Private Limited");
  assert.ok(!JSON.stringify(imp).includes(SYNTHETIC_MEMBER_ID));
});

test("keys are stable across re-imports, and identical rows get an ordinal", () => {
  const spec = syntheticPassbookSpec();
  spec.years[0].rows.push(monthRow("Sep-2025", "15-10-2025", [1800, 550, 1250]));
  spec.years[0].contributions = [7200, 2200, 5000];
  spec.years[0].closing = [7700, 2350, 5000];
  spec.years[1].closing = [11700, 3550, 7500];
  spec.headerBalances = [11700, 3550, 7500];
  const once = ok(toItems(passbookLines(spec))).transactions.map((t) => t.source_key);
  const twice = ok(toItems(passbookLines(spec))).transactions.map((t) => t.source_key);
  assert.deepEqual(once, twice);
  assert.equal(new Set(once).size, once.length);
  assert.ok(once.some((k) => k.endsWith(":2")));
});

test("a transfer in and a withdrawal are read from their own rows", () => {
  const spec = syntheticPassbookSpec();
  spec.years[1].rows.push(monthRow("", "20-06-2026", [10000, 3000, 0], "Claim: Against PARA 57(1)", "CR"));
  spec.years[1].rows.push(monthRow("", "25-06-2026", [2000, 0, 0], "Claim: Against PARA 68J", "DR"));
  spec.years[1].transfers = [10000, 3000, 0];
  spec.years[1].withdrawals = [2000, 0, 0];
  spec.years[1].closing = [17900, 6000, 6250];
  spec.headerBalances = [17900, 6000, 6250];
  const txns = ok(toItems(passbookLines(spec))).transactions;
  assert.deepEqual(
    txns.filter((t) => t.txn_type === "transfer_in").map((t) => t.amount),
    ["10000", "3000"],
  );
  assert.deepEqual(
    txns.filter((t) => t.txn_type === "withdrawal").map((t) => [t.raw_type, t.amount]),
    [["employee", "-2000"]],
  );
});

test("a year whose rows do not match its printed total is refused", () => {
  const spec = syntheticPassbookSpec();
  spec.years[0].contributions = [5401, 1650, 3750];
  const r = normalizeEpfPassbook(toItems(passbookLines(spec)));
  assert.equal(r.import, null);
  assert.equal(r.refusals[0].code, "checks_failed");
  assert.match(r.refusals[0].message, /2025-2026/);
});

test("a first year that closes above its rows is refused as an unsupported opening balance", () => {
  const spec = syntheticPassbookSpec();
  spec.years[0].closing = [15900, 1800, 3750];
  spec.years[1].closing = [19900, 3000, 6250];
  spec.headerBalances = [19900, 3000, 6250];
  const r = normalizeEpfPassbook(toItems(passbookLines(spec)));
  assert.equal(r.refusals[0].code, "checks_failed");
  assert.match(r.refusals[0].message, /opening balance/);
});

test("a header balance that differs from the last closing balance is refused", () => {
  const spec = syntheticPassbookSpec();
  spec.headerBalances = [9901, 3000, 6250];
  assert.match(normalizeEpfPassbook(toItems(passbookLines(spec))).refusals[0].message, /header/);
});

test("a taxable contributions section, an unknown row or a missing member ID is refused, naming no personal data", () => {
  const taxable = syntheticPassbookSpec();
  taxable.extraLines = [{ page: 1, cells: [[32, "Taxable Data"]] }];
  assert.equal(normalizeEpfPassbook(toItems(passbookLines(taxable))).refusals[0].code, "unsupported_layout");

  const unknown = syntheticPassbookSpec();
  unknown.years[0].rows.push([[32, "Something new"], [445, "100"]]);
  assert.match(normalizeEpfPassbook(toItems(passbookLines(unknown))).refusals[0].message, /could not be recognised/);

  const noMember = syntheticPassbookSpec();
  noMember.memberId = "not an id";
  const r = normalizeEpfPassbook(toItems(passbookLines(noMember)));
  assert.match(r.refusals[0].message, /member ID/);
  assert.ok(!r.refusals[0].message.includes("EXAMPLE"));
});
