import { test } from "node:test";
import assert from "node:assert/strict";
import { checkAgainstStoredPassbook, isEpfPassbook, normalizeEpfPassbook } from "./epfPassbook.js";
import type { ExistingLedgerRow } from "./importPlan.js";
import {
  SYNTHETIC_MEMBER_ID,
  monthRow,
  passbookLines,
  syntheticPassbook,
  syntheticPassbookSpec,
  toItems,
} from "./__fixtures__/syntheticEpfPassbook.js";

const TODAY = "2026-12-01";

const ok = (items = syntheticPassbook()) => {
  const r = normalizeEpfPassbook(items, TODAY);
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
  const r = normalizeEpfPassbook(toItems(passbookLines(spec)), TODAY);
  assert.equal(r.import, null);
  assert.equal(r.refusals[0].code, "checks_failed");
  assert.match(r.refusals[0].message, /2025-2026/);
});

test("a first year that closes above its rows is refused as an unsupported opening balance", () => {
  const spec = syntheticPassbookSpec();
  spec.years[0].closing = [15900, 1800, 3750];
  spec.years[1].closing = [19900, 3000, 6250];
  spec.headerBalances = [19900, 3000, 6250];
  const r = normalizeEpfPassbook(toItems(passbookLines(spec)), TODAY);
  assert.equal(r.refusals[0].code, "checks_failed");
  assert.match(r.refusals[0].message, /opening balance/);
});

test("a header balance that differs from the last closing balance is refused", () => {
  const spec = syntheticPassbookSpec();
  spec.headerBalances = [9901, 3000, 6250];
  assert.match(normalizeEpfPassbook(toItems(passbookLines(spec)), TODAY).refusals[0].message, /header/);
});

test("a taxable contributions section, an unknown row or a missing member ID is refused, naming no personal data", () => {
  const taxable = syntheticPassbookSpec();
  taxable.extraLines = [{ page: 1, cells: [[32, "Taxable Data"]] }];
  assert.equal(normalizeEpfPassbook(toItems(passbookLines(taxable)), TODAY).refusals[0].code, "unsupported_layout");

  const unknown = syntheticPassbookSpec();
  unknown.years[0].rows.push([[32, "Something new"], [445, "100"]]);
  assert.match(normalizeEpfPassbook(toItems(passbookLines(unknown)), TODAY).refusals[0].message, /could not be recognised/);

  const noMember = syntheticPassbookSpec();
  noMember.memberId = "not an id";
  const r = normalizeEpfPassbook(toItems(passbookLines(noMember)), TODAY);
  assert.match(r.refusals[0].message, /member ID/);
  assert.ok(!r.refusals[0].message.includes("EXAMPLE"));
});

test("cells a fraction of a point apart, a split heading and differently cased labels still read", () => {
  const items = syntheticPassbook().flatMap((item) => {
    if (item.str === "1,800") return [{ ...item, y: item.y + 0.6 }];
    if (item.str.includes("Financial Year - 2025-2026")) {
      return [
        { ...item, str: "/ EPF Passbook [ Financial Year -" },
        { ...item, x: item.x + 200, str: "2025-2026 ]" },
      ];
    }
    if (item.str.startsWith("Cont. for the Due-Month")) return [{ ...item, str: "Cont. For Due-Month 000000" }];
    return [item];
  });
  const imp = ok(items);
  assert.equal(imp.transactions.filter((t) => t.txn_type === "contribution").length, 15);
});

test("a year printed as its own item in a total label is not read as a fourth column", () => {
  const items = syntheticPassbook().flatMap((item) =>
    item.str === "Total Contributions for the year [ 2026 ]"
      ? [{ ...item, str: "Total Contributions for the year [" }, { ...item, x: item.x + 180, str: "2026" }, { ...item, x: item.x + 200, str: "]" }]
      : [item],
  );
  ok(items);
});

test("every column, pension included, must reconcile", () => {
  const spec = syntheticPassbookSpec();
  spec.headerBalances = [9900, 3000, 9999];
  assert.equal(normalizeEpfPassbook(toItems(passbookLines(spec)), TODAY).refusals[0].code, "checks_failed");

  const transfers = syntheticPassbookSpec();
  transfers.years[1].rows.push(monthRow("", "20-06-2026", [0, 0, 777], "Transfer In", "CR"));
  assert.equal(normalizeEpfPassbook(toItems(passbookLines(transfers)), TODAY).refusals[0].code, "checks_failed");
});

test("without a readable print date, the balance is dated today, never at a future year end", () => {
  const spec = syntheticPassbookSpec();
  spec.printedOn = null;
  spec.years[1].interest = [10, 5, 0];
  spec.years[1].closing = [9910, 3005, 6250];
  spec.headerBalances = [9910, 3005, 6250];
  const imp = ok(toItems(passbookLines(spec)));
  assert.equal(imp.observations[0].as_of, TODAY);
  const interest = imp.transactions.filter((t) => t.txn_type === "interest" && t.description === "Interest for 2026-2027");
  assert.deepEqual(interest.map((t) => t.txn_date), [TODAY, TODAY]);
});

test("a withdrawals total printed as negative reconciles with its DR rows", () => {
  const spec = syntheticPassbookSpec();
  spec.years[1].rows.push(monthRow("", "25-06-2026", [2000, 0, 0], "Claim: Against PARA 68J", "DR"));
  spec.years[1].withdrawals = [-2000, 0, 0];
  spec.years[1].closing = [7900, 3000, 6250];
  spec.headerBalances = [7900, 3000, 6250];
  ok(toItems(passbookLines(spec)));
});

test("an establishment printed as ID / NAME keeps only the name", () => {
  const spec = syntheticPassbookSpec();
  spec.establishment = "XXABC0000000 / EXAMPLE SOFTWARE PRIVATE LIMITED";
  assert.equal(ok(toItems(passbookLines(spec))).assets[0].name, "EPF · Example Software Private Limited");
  spec.establishment = "XXABC0000000";
  assert.equal(ok(toItems(passbookLines(spec))).assets[0].name, "EPF");
});

test("a commit replaces this member ID's rows across the covered dates, and an older passbook is refused", () => {
  const imp = ok();
  const id = imp.assets[0].identity_key;
  assert.equal(imp.replace_from, "2025-04-01");
  const row = (over: Partial<ExistingLedgerRow>): ExistingLedgerRow => ({
    source_key: "k",
    identity_key: id,
    account_ref: "",
    txn_date: "2026-03-31",
    units: null,
    source_kind: "epf_passbook",
    ...over,
  });

  const revised = checkAgainstStoredPassbook(imp, [
    row({ source_key: "epf:old-interest" }),
    row({ source_key: imp.transactions[0].source_key }),
    row({ source_key: "other", identity_key: "epf:someone-else" }),
  ]);
  assert.deepEqual(revised.refusals, []);
  assert.match(revised.notes[0].message, /^1 stored row /);

  const newer = checkAgainstStoredPassbook(imp, [row({ txn_date: "2026-12-15" })]);
  assert.equal(newer.refusals[0].code, "older_passbook");
});
