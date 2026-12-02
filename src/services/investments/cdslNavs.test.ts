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
  assert.equal(navFor(SERIES, { txn_date: "2026-09-28", kind: "early_payin" })?.date, "2026-09-25");
  assert.equal(navFor(SERIES, { txn_date: "2026-10-05", kind: "settlement_credit" }), null, "more than 5 days stale");
});

function deps(rows: UncheckedMovement[], over: Partial<CdslNavDeps> = {}) {
  const saved: { id: string; nav: string | null; nav_date: string | null }[] = [];
  const after: string[][] = [];
  const attempted: string[] = [];
  const d: CdslNavDeps = {
    candidatesDue: async () => true,
    candidatesChecked: async () => {},
    fundCandidates: async () => [],
    createFunds: async () => {},
    unchecked: async () => rows,
    markAttempted: async (ids) => void attempted.push(...ids),
    knownCodes: async () => new Map([["INF000A01AA1", "100001"]]),
    fetchNavAll: async () => "100002;INF000B01BB2;-;Fund B Direct Growth;20.5;29-Sep-2026",
    mfapi: async (code) => (code === "100001" ? SERIES : [{ date: "2026-09-29", price: "20.500000" }]),
    save: async (r) => void saved.push(...r),
    afterSave: async (u) => void after.push(u),
    sleep: async () => {},
    ...over,
  };
  return { d, saved, after, attempted };
}

const row = (id: string, isin: string, txn_date: string, kind: UncheckedMovement["kind"] = "settlement_credit"): UncheckedMovement => ({
  id,
  user_id: "u1",
  isin,
  txn_date,
  kind,
});

test("prices rows by the asset's code, else AMFI's file, and leaves unpublished NAVs for later", async () => {
  const { d, saved, after, attempted } = deps([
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
  assert.deepEqual(r, { created: 0, checked: 3, priced: 2 });
  assert.deepEqual(after, [["u1"]]);
  assert.deepEqual(attempted, ["3"]);
});

test("creates funds CDSL holds that AMFI files as funds, never ETFs", async () => {
  const created: { isin: string; amfi_code: string; name: string }[] = [];
  const { d } = deps([], {
    fundCandidates: async () => [
      { user_id: "u1", isin: "INF000B01BB2", name: "FUND B - DIRECT GROWTH" },
      { user_id: "u1", isin: "INF000F01016", name: "EXAMPLE GOLD" },
      { user_id: "u1", isin: "INF000Z01ZZ9", name: "NOT IN AMFI" },
    ],
    fetchNavAll: async () =>
      [
        "Open Ended Schemes(Equity Scheme - Flexi Cap Fund)",
        "100002;INF000B01BB2;-;Fund B Direct Growth;Direct Plan;Growth;20.5;29-Sep-2026",
        "Open Ended Schemes(Exchange Traded Funds (ETFs) - Gold ETF)",
        "100005;INF000F01016;-;Example Gold;Regular;Growth;80.1;29-Sep-2026",
      ].join("\n"),
    createFunds: async (f) => void created.push(...f.map(({ isin, amfi_code, name }) => ({ isin, amfi_code, name }))),
  });
  const r = await fillCdslNavs(d);
  assert.deepEqual(created, [{ isin: "INF000B01BB2", amfi_code: "100002", name: "Fund B Direct Growth" }]);
  assert.equal(r.created, 1);
});

test("an ETF row is marked checked without fetching its NAV", async () => {
  const fetched: string[] = [];
  const { d, saved } = deps([row("1", "INF000F01016", "2026-09-28", "early_payin")], {
    knownCodes: async () => new Map(),
    fetchNavAll: async () =>
      ["Open Ended Schemes(Exchange Traded Funds (ETFs) - Gold ETF)", "100005;INF000F01016;-;Example Gold;Regular;Growth;80.1;29-Sep-2026"].join("\n"),
    mfapi: async (code) => {
      fetched.push(code);
      return SERIES;
    },
  });
  await fillCdslNavs(d);
  assert.deepEqual(fetched, []);
  assert.deepEqual(saved, [{ id: "1", nav: null, nav_date: null }]);
});

test("a failed fetch leaves the scheme's rows unchecked, even when old, and records the attempt", async () => {
  const { d, saved, attempted } = deps([row("1", "INF000A01AA1", "2026-09-28")], {
    mfapi: async () => {
      throw new Error("down");
    },
  });
  await fillCdslNavs(d, new Date("2026-12-01T00:00:00Z"));
  assert.deepEqual(saved, []);
  assert.deepEqual(attempted, ["1"]);
});

test("a scheme whose fetched NAVs stop short of a movement over ten days old is given up on", async () => {
  const movements = [row("1", "INF000A01AA1", "2026-10-02", "redemption")];
  const recent = deps(movements);
  await fillCdslNavs(recent.d, new Date("2026-10-12T00:00:00Z"));
  assert.deepEqual(recent.saved, []);
  assert.deepEqual(recent.attempted, ["1"]);

  const old = deps(movements);
  await fillCdslNavs(old.d, new Date("2026-10-13T00:00:00Z"));
  assert.deepEqual(old.saved, [{ id: "1", nav: null, nav_date: null }]);
  assert.deepEqual(old.attempted, []);
});

test("fund candidates are looked up only when due", async () => {
  let looked = 0;
  let marked = 0;
  const { d } = deps([], {
    candidatesDue: async () => false,
    candidatesChecked: async () => void marked++,
    fundCandidates: async () => {
      looked += 1;
      return [];
    },
  });
  await fillCdslNavs(d);
  assert.equal(looked, 0);
  assert.equal(marked, 0);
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

test("during an AMFI outage rows needing AMFI's code are retried later, not checked empty", async () => {
  const { d, saved, attempted } = deps([row("1", "INF000B01BB2", "2026-09-30"), row("2", "INF000A01AA1", "2026-09-28")], {
    fetchNavAll: async () => {
      throw new Error("AMFI down");
    },
  });
  await fillCdslNavs(d, new Date("2026-10-03T00:00:00Z"));
  assert.deepEqual(attempted, ["1"]);
  assert.deepEqual(saved, [{ id: "2", nav: "11.000000", nav_date: "2026-09-25" }]);
});

test("a scheme AMFI still publishes is not given up on while mfapi lags", async () => {
  const { d, saved, attempted } = deps([row("1", "INF000B01BB2", "2026-10-02", "redemption")], {
    fetchNavAll: async () => "100002;INF000B01BB2;-;Fund B Direct Growth;20.5;20-Oct-2026",
    mfapi: async () => [{ date: "2026-09-29", price: "20.500000" }],
  });
  await fillCdslNavs(d, new Date("2026-10-20T00:00:00Z"));
  assert.deepEqual(saved, []);
  assert.deepEqual(attempted, ["1"]);
});

test("the candidate check is recorded only after it succeeds", async () => {
  let marked = 0;
  const { d } = deps([], {
    fundCandidates: async () => [{ user_id: "u1", isin: "INF000B01BB2", name: "B" }],
    fetchNavAll: async () => {
      throw new Error("AMFI down");
    },
    candidatesChecked: async () => void marked++,
  });
  await assert.rejects(fillCdslNavs(d));
  assert.equal(marked, 0);
});
