import { test } from "node:test";
import assert from "node:assert/strict";
import { fillCdslNavs, navFor, type CdslNavDeps, type UncheckedMovement } from "./cdslNavs.js";
import { withDepositoryUnits } from "./priceBackfill.js";

const SERIES = [
  { date: "2026-09-21", price: "10.000000" },
  { date: "2026-09-25", price: "11.000000" },
  { date: "2026-09-28", price: "12.000000" },
];

test("a credit takes the latest NAV strictly before it, a redemption its own day's", () => {
  assert.equal(navFor(SERIES, { txn_date: "2026-09-28", kind: "settlement_credit" })?.date, "2026-09-25");
  assert.equal(navFor(SERIES, { txn_date: "2026-09-26", kind: "settlement_credit" })?.date, "2026-09-25");
  assert.equal(navFor(SERIES, { txn_date: "2026-09-28", kind: "redemption" })?.date, "2026-09-28");
  assert.equal(navFor(SERIES, { txn_date: "2026-09-27", kind: "redemption" }), null);
  assert.equal(navFor(SERIES, { txn_date: "2026-10-05", kind: "settlement_credit" }), null, "more than 5 days stale");
});

function deps(rows: UncheckedMovement[], over: Partial<CdslNavDeps> = {}) {
  const saved: { id: string; nav: string | null; nav_date: string | null }[] = [];
  const after: string[][] = [];
  const d: CdslNavDeps = {
    unchecked: async () => rows,
    knownCodes: async () => new Map([["INF000A01AA1", "100001"]]),
    fetchNavAll: async () => "100002;INF000B01BB2;-;Fund B Direct Growth;20.5;29-Sep-2026",
    mfapi: async (code) => (code === "100001" ? SERIES : [{ date: "2026-09-29", price: "20.500000" }]),
    save: async (r) => void saved.push(...r),
    afterSave: async (u) => void after.push(u),
    sleep: async () => {},
    ...over,
  };
  return { d, saved, after };
}

const row = (id: string, isin: string, txn_date: string, kind: UncheckedMovement["kind"] = "settlement_credit"): UncheckedMovement => ({
  id,
  user_id: "u1",
  isin,
  txn_date,
  kind,
});

test("prices rows by the asset's code, else AMFI's file, and leaves unpublished NAVs for later", async () => {
  const { d, saved, after } = deps([
    row("1", "INF000A01AA1", "2026-09-28"),
    row("2", "INF000B01BB2", "2026-09-30"),
    row("3", "INF000A01AA1", "2026-10-02", "redemption"),
    row("4", "INF000C01CC3", "2026-09-30"),
  ]);
  const r = await fillCdslNavs(d, new Date("2026-10-03T00:00:00Z"));
  assert.deepEqual(saved, [
    { id: "1", nav: "11.000000", nav_date: "2026-09-25" },
    { id: "2", nav: "20.500000", nav_date: "2026-09-29" },
    { id: "4", nav: null, nav_date: null },
  ]);
  assert.deepEqual(r, { checked: 3, priced: 2 });
  assert.deepEqual(after, [["u1"]]);
});

test("a failed fetch leaves the scheme's rows unchecked", async () => {
  const { d, saved } = deps([row("1", "INF000A01AA1", "2026-09-28")], {
    mfapi: async () => {
      throw new Error("down");
    },
  });
  await fillCdslNavs(d);
  assert.deepEqual(saved, []);
});

test("movements after an asset's last ledger row count toward its held months", () => {
  const ledger = [{ asset_id: "a", txn_date: "2026-05-10", units: "5" }];
  const depository = [
    { asset_id: "a", txn_date: "2026-05-01", units: "5" },
    { asset_id: "a", txn_date: "2026-05-11", units: "5" },
    { asset_id: "a", txn_date: "2026-06-11", units: "2" },
    { asset_id: "b", txn_date: "2026-06-11", units: "3" },
  ];
  assert.deepEqual(
    withDepositoryUnits(ledger, depository).map((r) => `${r.asset_id}@${r.txn_date}`),
    ["a@2026-05-10", "a@2026-05-11", "a@2026-06-11", "b@2026-06-11"],
  );
});
