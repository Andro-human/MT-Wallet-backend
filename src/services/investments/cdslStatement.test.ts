import { test } from "node:test";
import assert from "node:assert/strict";
import { accountRef, movementKind, normalizeCdsl, type ParsedCdsl } from "./cdslStatement.js";
import type { PdfItem } from "./contractNote.js";

const PAN = "ABCDE1234F";
const BO_ID = "1203320000001234";
const FUND_A = "INF000A01AA1";
const FUND_B = "INF000B01BB2";

const item = (page: number, y: number, x: number, str: string, width = 30): PdfItem => ({ page, x, y, width, str });

function row(page: number, y: number, r: { isin?: string; op?: string; cr?: string; dr?: string; cl: string; desc?: string[] }): PdfItem[] {
  const desc = r.desc ?? (r.dr ? ["NSEDR"] : ["BSECH-CR IN000001", "SETT 2026000000001"]);
  return [
    ...(r.isin ? [item(page, y, 22, r.isin)] : []),
    item(page, y, 222, r.dr ? "CM:M00001" : "12 00000001C001", 60),
    ...desc.map((text, i) => item(page, y - 8 * (i + 1), 222, text, 60)),
    item(page, y, 316, "05-10-2026"),
    ...(r.op ? [item(page, y, 370, r.op)] : []),
    item(page, y, 420, r.cr ?? "--", r.cr ? 30 : 8),
    item(page, y, 462, r.dr ?? "--", r.dr ? 30 : 8),
    item(page, y, 505, r.cl),
    item(page, y, 573, "0", 5),
  ];
}

function statement(rows: { page: number; y: number; r: Parameters<typeof row>[2] }[]): PdfItem[] {
  return [
    item(1, 720, 300, "BO ID :"),
    item(1, 720, 380, BO_ID),
    item(1, 700, 100, "STATEMENT OF TRANSACTIONS FOR THE PERIOD FROM 01-10-2026 TO 31-10-2026", 300),
    ...["ISIN", "Security", "Date", "Op. Bal", "Credit", "Debit", "Cl. Bal", "Duty"].map((label, i) =>
      item(1, 680, [51, 142, 327, 368, 415, 458, 500, 548][i], label, 20),
    ),
    ...rows.flatMap((x) => row(x.page, x.y, x.r)),
    item(2, 300, 100, "HOLDING STATEMENT AS ON 31-10-2026", 200),
  ];
}

const parsed = (over: Partial<ParsedCdsl["accounts"] extends (infer A)[] | undefined ? A : never> = {}): ParsedCdsl => ({
  file_type: "CDSL",
  statement_period: { from: "01-Oct-2026", to: "31-Oct-2026" },
  accounts: [
    {
      type: "CDSL Demat Account",
      dp_id: "12033200",
      client_id: "00001234",
      owners: [{ name: "Example Owner", PAN }],
      mutual_funds: [{ name: "Example Fund A", isin: FUND_A, balance: "160.5" }],
      equities: [],
      ...over,
    },
  ],
});

const ROWS = [
  { page: 1, y: 600, r: { isin: FUND_A, op: "100.000", cr: "50.500", cl: "150.500" } },
  { page: 1, y: 560, r: { isin: FUND_B, op: "20.000", dr: "20.000", cl: "0.000" } },
];

test("movements chain across rows and pages and match the holdings list", () => {
  const items = statement([ROWS[0], { page: 2, y: 700, r: { cr: "10.000", cl: "160.500" } }, { page: 2, y: 650, r: ROWS[1].r }]);
  const { statement: s, refusals } = normalizeCdsl(parsed(), items, "secret", PAN);
  assert.deepEqual(refusals, []);
  assert.equal(s?.period_start, "2026-10-01");
  assert.equal(s?.period_end, "2026-10-31");
  assert.deepEqual(s?.accounts, [{ account_ref: accountRef(BO_ID, "secret"), label: "••1234" }]);
  assert.deepEqual(
    s?.movements.map((m) => [m.isin, m.units, m.closing_units, m.txn_date]),
    [
      [FUND_A, "50.5", "150.5", "2026-10-05"],
      [FUND_A, "10", "160.5", "2026-10-05"],
      [FUND_B, "-20", "0", "2026-10-05"],
    ],
  );
  assert.deepEqual(s?.movements.map((m) => m.kind), ["settlement_credit", "settlement_credit", "redemption"]);
  assert.deepEqual(s?.holdings.map((h) => [h.isin, h.units, h.security_type]), [[FUND_A, "160.5", "mutual_fund"]]);
});

test("the account reference is keyed and never the account number", () => {
  assert.notEqual(accountRef(BO_ID, "secret"), accountRef(BO_ID, "other"));
  assert.ok(!accountRef(BO_ID, "secret").includes("1234"));
});

test("a statement that does not add up, or disagrees with its holdings, is refused", () => {
  const broken = statement([{ page: 1, y: 600, r: { isin: FUND_A, op: "100.000", cr: "50.500", cl: "151.000" } }]);
  assert.equal(normalizeCdsl(parsed(), broken, "secret", PAN).refusals[0].code, "units_do_not_add_up");

  const unchained = statement([ROWS[0], { page: 1, y: 580, r: { op: "99.000", cr: "1.000", cl: "100.000" } }]);
  assert.equal(normalizeCdsl(parsed(), unchained, "secret", PAN).refusals[0].code, "units_do_not_chain");

  const short = statement([ROWS[0]]);
  assert.equal(normalizeCdsl(parsed(), short, "secret", PAN).refusals[0].code, "holdings_differ");
});

test("another owner's PAN, or not a CDSL statement, is refused", () => {
  const items = statement([ROWS[0], { page: 2, y: 700, r: { cr: "10.000", cl: "160.500" } }]);
  assert.equal(normalizeCdsl(parsed({ owners: [{ name: "Someone", PAN: "ZZZZZ9999Z" }] }), items, "secret", PAN).refusals[0].code, "not_owner");
  assert.equal(normalizeCdsl(parsed({ owners: [] }), items, "secret", PAN).refusals[0].code, "not_owner");
  assert.equal(normalizeCdsl({ ...parsed(), file_type: "CAMS" }, items, "secret", PAN).refusals[0].code, "unsupported");
});

test("refusal messages never quote the statement", () => {
  const broken = statement([{ page: 1, y: 600, r: { isin: FUND_A, op: "100.000", cr: "50.500", cl: "151.000" } }]);
  const { message } = normalizeCdsl(parsed(), broken, "secret", PAN).refusals[0];
  assert.ok(!message.includes(FUND_A) && !message.includes("151"));
});

test("only exchange settlement credits and redemptions are costed kinds", () => {
  assert.equal(movementKind(5n, ["12 00000001C001", "NSCCL-CR IN000001", "SETT 2026000000001"]), "settlement_credit");
  assert.equal(movementKind(5n, ["00000001", "INITIAL PUBLIC", "OFFERING", "CREDIT"]), "other");
  assert.equal(movementKind(5n, ["12 00000001C001", "BONUS CREDIT"]), "other");
  assert.equal(movementKind(-5n, ["CM:M00001", "NSEDR"]), "redemption");
  assert.equal(movementKind(5n, ["ON-CR TD:000001", "TX:000001", "0000000000000001", "SET:2024000000001"]), "settlement_credit");
  assert.equal(movementKind(-5n, ["CtBo:1100000000000001", "EP-DR Txn:00000001", "2024000000001"]), "early_payin");
  assert.equal(movementKind(5n, ["CtBo:1100000000000001", "EP-DR Txn:00000001"]), "other");
  assert.equal(movementKind(-5n, ["12 00000001C001", "INTER DEPOSITORY TRANSFER"]), "other");
  assert.equal(movementKind(-5n, ["BSECH-CR IN000001", "SETT 2026000000001"]), "other");

  const transferIn = statement([{ page: 1, y: 600, r: { isin: FUND_A, op: "100.000", cr: "60.500", cl: "160.500", desc: ["OFF MARKET CREDIT"] } }]);
  const { statement: s } = normalizeCdsl(parsed(), transferIn, "secret", PAN);
  assert.deepEqual(s?.movements.map((m) => m.kind), ["other"]);
});

test("a changed layout is refused rather than read as a month with no movements", () => {
  const renamed = statement([ROWS[0]]).map((i) => (i.str === "Cl. Bal" ? { ...i, str: "Closing Bal" } : i));
  assert.equal(normalizeCdsl(parsed(), renamed, "secret", PAN).refusals[0]?.code, "unreadable");
  const retitled = statement([ROWS[0]]).map((i) =>
    i.str.startsWith("STATEMENT OF TRANSACTIONS") ? { ...i, str: "TRANSACTIONS DURING 01-10-2026 TO 31-10-2026" } : i,
  );
  assert.equal(normalizeCdsl(parsed(), retitled, "secret", PAN).refusals[0]?.code, "unreadable");
});

test("a month with no transactions section still reads, with no movements", () => {
  const quiet = [item(1, 720, 300, "BO ID :"), item(1, 720, 380, BO_ID), item(2, 300, 100, "HOLDING STATEMENT AS ON 31-10-2026", 200)];
  const { statement: s, refusals } = normalizeCdsl(parsed(), quiet, "secret", PAN);
  assert.deepEqual(refusals, []);
  assert.deepEqual(s?.movements, []);
});

test("an idle second demat account whose section says it has no transactions does not block the statement", () => {
  const idle = [
    item(1, 760, 100, "STATEMENT OF TRANSACTIONS FOR THE PERIOD FROM 01-10-2026 TO 31-10-2026", 300),
    item(1, 745, 100, "No Transaction during the period", 150),
    item(1, 735, 100, "Nil Holding", 60),
  ];
  const active = statement([{ page: 1, y: 600, r: { isin: FUND_A, op: "100.000", cr: "60.500", cl: "160.500" } }]);
  const { statement: s, refusals } = normalizeCdsl(parsed(), [...idle, ...active], "secret", PAN);
  assert.deepEqual(refusals, []);
  assert.equal(s?.movements.length, 1);
});

test("a headerless section without the no-transactions line, or one that claims both, is still refused", () => {
  const bare = [item(1, 760, 100, "STATEMENT OF TRANSACTIONS FOR THE PERIOD FROM 01-10-2026 TO 31-10-2026", 300), item(1, 745, 100, "Nil Holding", 60)];
  assert.equal(normalizeCdsl(parsed(), [...bare, ...statement(ROWS.slice(0, 1))], "secret", PAN).refusals[0]?.code, "unreadable");
  const both = statement(ROWS.slice(0, 1)).flatMap((i) =>
    i.str.startsWith("STATEMENT OF TRANSACTIONS") ? [i, item(1, 690, 100, "No Transaction during the period", 150)] : [i],
  );
  assert.equal(normalizeCdsl(parsed(), both, "secret", PAN).refusals[0]?.code, "unreadable");
});
