import { test } from "node:test";
import assert from "node:assert/strict";
import { isEtfCategory, parseNavAll, refreshMutualFundNavs, type NavRefreshDeps } from "./navRefresh.js";

const FILE = [
  "Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Plan;Option;Net Asset Value;Date",
  "",
  "Open Ended Schemes(Equity Scheme - Flexi Cap Fund)",
  "Example Mutual Fund",
  "100001;INF000A01011;-;Example Flexi Cap Fund;Direct Plan;Growth;120.5000;30-Nov-2026",
  "100002;INF000C01013;INF000C01021;Example Income Fund;Regular Plan;IDCW;10.1234;27-Nov-2026",
  "100003;INF000D01014;-;Example Closed Fund;Direct Plan;Growth;N.A.;30-Nov-2026",
  "100004;INF000E01015;-;Old Format Fund;15.5000;30-Nov-2026",
].join("\r\n");

test("the NAV file is read by ISIN, in both column layouts", () => {
  const navs = parseNavAll(FILE);
  assert.deepEqual(navs.get("INF000A01011"), {
    amfi_code: "100001",
    name: "Example Flexi Cap Fund",
    nav: "120.5000",
    date: "2026-11-30",
    category: "Equity Scheme - Flexi Cap Fund",
  });
  assert.equal(navs.get("INF000C01021")?.amfi_code, "100002");
  assert.equal(navs.get("INF000E01015")?.nav, "15.5000");
  assert.equal(navs.get("INF000E01015")?.name, "Old Format Fund");
  assert.equal(navs.has("INF000D01014"), false);
  assert.equal(navs.has("-"), false);
});

test("ETF headings are told apart from index funds and fund of funds", () => {
  const navs = parseNavAll(
    [
      "Open Ended Schemes(Exchange Traded Funds (ETFs) - Gold ETF)",
      "100005;INF000F01016;-;Example Gold;Regular;Growth;80.1000;30-Nov-2026",
      "Open Ended Schemes(Other Scheme - Other  ETFs)",
      "100006;INF000G01017;-;Example Nifty;Regular;Growth;250.0000;30-Nov-2026",
      "Open Ended Schemes(Other Scheme - Index Funds)",
      "100007;INF000H01018;-;Example Index Fund;Direct Plan;Growth;15.0000;30-Nov-2026",
    ].join("\n"),
  );
  assert.deepEqual(
    ["INF000F01016", "INF000G01017", "INF000H01018"].map((isin) => isEtfCategory(navs.get(isin)!.category)),
    [true, true, false],
  );
});

const ADDED = "2026-11-01T00:00:00Z";

const status = (lastSuccess: string | null, lastError: string | null = null) => async () => [
  { source: "amfi", lastSuccess: lastSuccess ? new Date(lastSuccess) : null, lastError: lastError ? new Date(lastError) : null },
];

function fakeDeps(overrides: Partial<NavRefreshDeps> = {}) {
  const calls = { fetches: 0, prices: [] as unknown[], identities: [] as { amfi_code: string; name: string }[], results: [] as (string | null)[] };
  const deps: NavRefreshDeps = {
    listFunds: async () => [
      { id: "a1", isin: "INF000A01011", amfi_code: null, name: "Example FlexiCap Fund-Direct", created_at: ADDED },
      { id: "a2", isin: "INF000Z09999", amfi_code: null, name: "Unknown Fund", created_at: ADDED },
    ],
    assetIdsWithAnyPrice: async () => new Set<string>(),
    statuses: async () => [],
    fetchNavAll: async () => { calls.fetches += 1; return FILE; },
    upsertPrices: async (rows) => { calls.prices.push(...rows); },
    setFundIdentity: async (_id, identity) => { calls.identities.push(identity); },
    recordResult: async (_source, error) => { calls.results.push(error); },
    now: () => new Date("2026-12-01T06:00:00Z"),
    ...overrides,
  };
  return { deps, calls };
}

test("held funds get the latest NAV, AMFI code and AMFI name; unknown ISINs are counted", async () => {
  const { deps, calls } = fakeDeps();
  const result = await refreshMutualFundNavs(deps);
  assert.deepEqual(result, { fetched: true, priced: 1, missing: 1 });
  assert.deepEqual(calls.prices, [{ asset_id: "a1", price_date: "2026-11-30", price: "120.5000", source: "amfi" }]);
  assert.deepEqual(calls.identities, [{ amfi_code: "100001", name: "Example Flexi Cap Fund" }]);
  assert.deepEqual(calls.results, [null]);
});

test("a fund already carrying AMFI's code and name is not rewritten", async () => {
  const { deps, calls } = fakeDeps({
    listFunds: async () => [
      { id: "a1", isin: "INF000A01011", amfi_code: "100001", name: "Example Flexi Cap Fund", created_at: ADDED },
    ],
  });
  await refreshMutualFundNavs(deps);
  assert.deepEqual(calls.identities, []);
});

test("nothing is fetched when every fund is priced and the last fetch was recent", async () => {
  const { deps, calls } = fakeDeps({
    assetIdsWithAnyPrice: async () => new Set(["a1", "a2"]),
    statuses: status("2026-12-01T03:00:00Z"),
  });
  assert.equal((await refreshMutualFundNavs(deps)).fetched, false);
  assert.equal(calls.fetches, 0);
});

test("a fund imported since the last fetch, with no price, gets a fetch even when recent", async () => {
  const { deps, calls } = fakeDeps({
    listFunds: async () => [
      { id: "a1", isin: "INF000A01011", amfi_code: null, name: "Example", created_at: ADDED },
      { id: "a2", isin: "INF000Z09999", amfi_code: null, name: "New", created_at: "2026-12-01T05:59:30Z" },
    ],
    assetIdsWithAnyPrice: async () => new Set(["a1"]),
    statuses: status("2026-12-01T05:59:00Z"),
  });
  await refreshMutualFundNavs(deps);
  assert.equal(calls.fetches, 1);
});

test("a fund AMFI does not list is not fetched again once tried", async () => {
  const { deps, calls } = fakeDeps({
    assetIdsWithAnyPrice: async () => new Set(["a1"]),
    statuses: status("2026-12-01T05:00:00Z"),
  });
  assert.equal((await refreshMutualFundNavs(deps)).fetched, false);
  assert.equal(calls.fetches, 0);
});

test("a stale last fetch is caught up", async () => {
  const { deps, calls } = fakeDeps({
    assetIdsWithAnyPrice: async () => new Set(["a1", "a2"]),
    statuses: status("2026-11-28T06:00:00Z"),
  });
  await refreshMutualFundNavs(deps);
  assert.equal(calls.fetches, 1);
});

test("after a failure the next fetch waits an hour, then goes ahead", async () => {
  const failing = { assetIdsWithAnyPrice: async () => new Set(["a1", "a2"]), statuses: status("2026-11-28T06:00:00Z", "2026-12-01T05:30:00Z") };
  const soon = fakeDeps(failing);
  assert.equal((await refreshMutualFundNavs(soon.deps)).fetched, false);
  const later = fakeDeps({ ...failing, now: () => new Date("2026-12-01T06:31:00Z") });
  assert.equal((await refreshMutualFundNavs(later.deps)).fetched, true);
});

test("a forced fetch skips a source tried in the last ten minutes", async () => {
  const recent = fakeDeps({ assetIdsWithAnyPrice: async () => new Set(["a1", "a2"]), statuses: status("2026-12-01T05:55:00Z") });
  assert.equal((await refreshMutualFundNavs(recent.deps, true)).fetched, false);
  const older = fakeDeps({ assetIdsWithAnyPrice: async () => new Set(["a1", "a2"]), statuses: status("2026-12-01T05:45:00Z") });
  assert.equal((await refreshMutualFundNavs(older.deps, true)).fetched, true);
});

test("a failed fetch records the error and leaves stored prices alone", async () => {
  const { deps, calls } = fakeDeps({ fetchNavAll: async () => { throw new Error("HTTP 503"); } });
  await assert.rejects(refreshMutualFundNavs(deps), /503/);
  assert.deepEqual(calls.prices, []);
  assert.deepEqual(calls.results, ["HTTP 503"]);
});

test("no funds means no fetch", async () => {
  const { deps, calls } = fakeDeps({ listFunds: async () => [] });
  assert.equal((await refreshMutualFundNavs(deps)).fetched, false);
  assert.equal(calls.fetches, 0);
});

test("a new fund whose first fetch failed is retried once the hour's wait is over", async () => {
  const newFund = {
    listFunds: async () => [{ id: "a2", isin: "INF000A01011", amfi_code: null, name: "New", created_at: "2026-12-01T03:00:00Z" }],
    statuses: status("2026-12-01T02:00:00Z", "2026-12-01T03:00:05Z"),
  };
  const waiting = fakeDeps({ ...newFund, now: () => new Date("2026-12-01T03:30:00Z") });
  assert.equal((await refreshMutualFundNavs(waiting.deps)).fetched, false);
  const after = fakeDeps({ ...newFund, now: () => new Date("2026-12-01T04:01:00Z") });
  assert.equal((await refreshMutualFundNavs(after.deps)).fetched, true);
});

test("the attempt is recorded at the time the run started", async () => {
  const at: Date[] = [];
  const { deps } = fakeDeps({ recordResult: async (_s, _e, when) => void at.push(when!) });
  await refreshMutualFundNavs(deps);
  assert.deepEqual(at, [new Date("2026-12-01T06:00:00Z")]);
});
