import { test } from "node:test";
import assert from "node:assert/strict";
import {
  commonAsOf,
  parseNavAllSchemes,
  peerGroupOf,
  planPeerGroups,
  quantile,
  rankGroup,
  runFundPeers,
  trailingCagr,
  unrankedRow,
} from "./fundPeers.js";

const OPEN = (inner: string) => `Open Ended Schemes(${inner})`;
const row = (code: string, name: string, plan: string, option: string, date = "02-Dec-2026") =>
  `${code};INF000A01${code};-;${name};${plan};${option};100.0;${date}`;

const FILE = [
  "Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Plan;Option;Net Asset Value;Date",
  "",
  OPEN("Equity Scheme - Mid Cap Fund"),
  "",
  "Example One Mutual Fund",
  row("101", "Example One Midcap Fund", "Direct Plan", "Growth Option"),
  row("102", "Example One Midcap Fund", "Regular Plan", "Growth Option"),
  row("103", "Example One Midcap Fund", "Direct Plan", "IDCW Option"),
  row("104", "Example One Growth Midcap Fund", "Regular", "IDCW"),
  row("105", "Example One Old Midcap Fund", "Direct Plan", "Growth Option", "14-Mar-2019"),
  OPEN("Equity Schemes - Mid Cap Fund"),
  "Example Two Mutual Fund",
  row("201", "Example Two Mid Cap Fund", "Direct", "GROWTH"),
  row("202", "Example Two Mid Cap Fund", "", ""),
  OPEN("Index Funds - Equity Funds"),
  "Example Two Mutual Fund",
  row("301", "Example Two Nifty 50 Index Fund", "Direct", "Growth"),
  row("302", "Example Two Nifty 500 Index Fund", "Direct", "Growth"),
  row("303", "Example Two Nifty 50 Equal Weight Index Fund", "Direct", "Growth"),
].join("\n");

test("both category namings land in one peer group, with plan and option read from their columns", () => {
  const { schemes, fileDate } = parseNavAllSchemes(FILE);
  assert.equal(fileDate, "2026-12-02");
  const dg = schemes.filter((s) => s.directGrowth).map((s) => s.code);
  assert.deepEqual(dg, ["101", "105", "201", "301", "302", "303"]);
  assert.equal(schemes.find((s) => s.code === "202")?.planKnown, false);
  const plan = planPeerGroups(schemes, fileDate, ["102", "201"]);
  assert.equal(plan.groups.length, 1);
  const g = plan.groups[0];
  assert.equal(g.group.peerKey, "mid_cap");
  assert.deepEqual(g.members.map((m) => m.code), ["101", "201"]);
  assert.deepEqual(g.extras.map((e) => [e.scheme.code, e.directCode]), [["102", "101"]]);
});

test("index peers share a token-bounded index, longest name first", () => {
  assert.equal(peerGroupOf(OPEN("Index Funds - Equity Funds"), "Example Nifty 50 Index Fund")?.peerKey, "index:nifty_50");
  assert.equal(peerGroupOf(OPEN("Other Scheme - Index Funds"), "Example Nifty 500 Index Fund")?.peerKey, "index:nifty_500");
  assert.equal(
    peerGroupOf(OPEN("Index Funds - Equity Funds"), "Example Nifty 50 Equal Weight Index Fund")?.peerKey,
    "index:nifty_50_equal_weight",
  );
  assert.equal(peerGroupOf(OPEN("Other Scheme - Index Funds"), "Example Some Unlisted Index Fund"), null);
  assert.equal(peerGroupOf(OPEN("Equity Scheme - Sectoral/ Thematic"), "Example Technology Fund")?.peerKey, "sectoral:technology");
  assert.equal(peerGroupOf(OPEN("Solution Oriented Scheme - Retirement Fund"), "Example Retirement Fund"), null);
  assert.equal(peerGroupOf(OPEN("Hybrid Schemes - Arbitrage Fund"), "Example Arbitrage Fund")?.passive, false);
  assert.equal(peerGroupOf(OPEN("Index Funds - Equity Funds"), "Example Nifty 50 Index Fund")?.passive, true);
  assert.equal(peerGroupOf(OPEN("Other Scheme - FoF Overseas"), "Example Nasdaq 100 Fund of Fund")?.peerKey, "index:nasdaq_100");
  assert.equal(peerGroupOf(OPEN("Other Scheme - Index Funds"), "Example NASDAQ 100 Index Fund")?.peerKey, "index:nasdaq_100");
});

const series = (start: string, startNav: number, end: string, endNav: number) => [
  { date: start, price: String(startNav) },
  { date: end, price: String(endNav) },
];

test("CAGR uses the actual days between the two NAVs, and a scheme too young gets none", () => {
  const s = series("2023-12-01", 100, "2026-12-02", 133.1);
  const c = trailingCagr(s, "2026-12-02", 3)!;
  assert.ok(Math.abs(c - (Math.pow(1.331, 365 / 1097) - 1)) < 1e-9);
  assert.equal(trailingCagr(series("2025-06-01", 100, "2026-12-02", 120), "2026-12-02", 3), null);
  assert.equal(trailingCagr(series("2023-12-01", 100, "2026-11-20", 120), "2026-12-02", 3), null);
});

test("quartiles interpolate, and the comparison date is the commonest latest NAV", () => {
  assert.equal(quantile([1, 2, 3, 4, 5], 0.25), 2);
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(commonAsOf(["2026-12-01", "2026-12-02", "2026-12-02", "2026-11-28"]), "2026-12-02");
});

test("a group ranks each member against the others and prices held non-members alongside", () => {
  const { schemes, fileDate } = parseNavAllSchemes(FILE);
  const plan = planPeerGroups(schemes, fileDate, ["102"]);
  const { group } = plan.groups[0];
  const scheme = (code: string) => schemes.find((s) => s.code === code)!;
  const hist = (endNav: number) => series("2025-12-02", 100, "2026-12-02", endNav);
  const members = [
    { scheme: scheme("101"), history: hist(110) },
    { scheme: scheme("201"), history: hist(120) },
    { scheme: { ...scheme("201"), code: "999" }, history: hist(130) },
  ];
  const { rows, stats } = rankGroup(group, members, [{ scheme: scheme("102"), history: hist(109), directCode: "101" }]);
  const s1 = stats.find((s) => s.period === "1Y")!;
  assert.equal(s1.peer_count, 3);
  assert.ok(Math.abs(s1.median! - 0.2) < 1e-6);
  assert.equal(rows.find((r) => r.amfi_code === "999")?.pct_1y, 1);
  assert.equal(rows.find((r) => r.amfi_code === "101")?.pct_1y, 0);
  const held = rows.find((r) => r.amfi_code === "102")!;
  assert.equal(held.peer_member, false);
  assert.equal(held.direct_code, "101");
  assert.equal(stats.find((s) => s.period === "3Y")?.median, null);
});

test("theme keys keep upper-case themes apart, and Sensex Next 50 is not the Sensex", () => {
  const sectoral = OPEN("Equity Scheme - Sectoral/ Thematic");
  assert.equal(peerGroupOf(sectoral, "Example PSU Equity Fund")?.peerKey, "sectoral:psu");
  assert.equal(peerGroupOf(sectoral, "Example MNC Fund")?.peerKey, "sectoral:mnc");
  assert.equal(peerGroupOf(sectoral, "Example Banking & Financial Services Fund")?.peerKey, "sectoral:banking_financial");
  const index = OPEN("Index Funds - Equity Funds");
  assert.equal(peerGroupOf(index, "Example BSE Sensex Next 50 Index Fund")?.peerKey, "index:sensex_next_50");
  assert.equal(peerGroupOf(index, "Example BSE Sensex Index Fund")?.peerKey, "index:sensex");
  assert.equal(peerGroupOf(OPEN("Other Scheme - FoF Overseas"), "Example World Gold Mining FoF")?.peerKey, "index:gold_mining");
});

test("a held fund in a known category with no peer group is stored unranked with its own CAGRs", () => {
  const file = [
    OPEN("Equity Scheme - Sectoral/ Thematic"),
    "Example Three Mutual Fund",
    row("401", "Example Three Defence Fund", "Direct", "Growth"),
    OPEN("Solution Oriented Scheme - Retirement Fund"),
    "Example Three Mutual Fund",
    row("402", "Example Three Retirement Fund", "Direct", "Growth"),
  ].join("\n");
  const { schemes, fileDate } = parseNavAllSchemes(file);
  const plan = planPeerGroups(schemes, fileDate, ["401", "402"]);
  assert.equal(plan.groups.length, 0);
  assert.deepEqual(plan.unmatched.map((u) => u.code), ["401", "402"]);
  assert.deepEqual(plan.unranked.map((u) => [u.scheme.code, u.category]), [["401", "sectoral"]]);
  const r = unrankedRow(plan.unranked[0].scheme, "sectoral", [
    { date: "2026-12-01", price: "120" },
    { date: "2025-12-01", price: "100" },
  ]);
  assert.equal(r?.peer_key, "unranked:sectoral");
  assert.equal(r?.peer_member, false);
  assert.equal(r?.as_of, "2026-12-01");
  assert.ok(Math.abs((r?.cagr_1y ?? 0) - 0.2) < 1e-6);
  assert.equal(r?.cagr_3y, null);
});

test("a run that loses its lease stops before saving, so no group is ranked on part of its peers", async () => {
  let checks = 0;
  const saved: string[] = [];
  const result = await runFundPeers(
    {
      heldCodes: async () => ["101"],
      navAll: async () => FILE,
      history: async () => series("2025-12-02", 100, "2026-12-02", 110),
      save: async (rows) => void saved.push(rows[0].peer_key),
      saveUnranked: async () => {},
      log: () => {},
      keepLease: async () => ++checks < 2,
    },
    true,
  );
  assert.equal(result.stopped, true);
  assert.deepEqual(saved, []);
});
