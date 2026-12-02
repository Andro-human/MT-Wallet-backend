import { test } from "node:test";
import assert from "node:assert/strict";
import { runStatementImport, type ImportDeps } from "./importService.js";
import { BadPasswordError, UnreadableStatementError } from "./casParse.js";
import type { NormalizedImport } from "./casNormalize.js";
import type { ExistingLedgerRow } from "./importPlan.js";
import { syntheticCas } from "./__fixtures__/syntheticCas.js";
import { syntheticContractNote } from "./__fixtures__/syntheticContractNote.js";
import { passbookLines, syntheticPassbook, syntheticPassbookSpec, toItems } from "./__fixtures__/syntheticEpfPassbook.js";
import { coinDcxWorkbook, spotRow, standardTrades } from "./__fixtures__/syntheticCoinDcx.js";

function fakeDeps(overrides: Partial<ImportDeps> = {}) {
  const stored: ExistingLedgerRow[] = [];
  const commits: NormalizedImport[] = [];
  const deps: ImportDeps = {
    parse: async () => syntheticCas(),
    fetchExisting: async () => stored,
    commit: async (_userId, payload) => {
      commits.push(payload);
      let added = 0;
      for (const t of payload.transactions) {
        if (stored.some((row) => row.source_key === t.source_key)) continue;
        stored.push({
          source_key: t.source_key, identity_key: t.identity_key,
          account_ref: t.account_ref, txn_date: t.txn_date, units: t.units,
        });
        added += 1;
      }
      return { import_id: `imp-${commits.length}`, added, skipped: payload.transactions.length - added };
    },
    fx: async () => new Map(),
    ...overrides,
  };
  return { deps, commits };
}

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]);
const XLSX = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
const input = (commit: boolean, bytes = PDF) => ({ userId: "u1", bytes, password: "pw", commit });

test("preview reports the statement and writes nothing", async () => {
  const { deps, commits } = fakeDeps();
  const result = await runStatementImport(input(false), deps);
  assert.equal(result.status, 200);
  assert.ok("funds" in result.body);
  assert.equal(result.body.new_count, 17);
  assert.deepEqual(result.body.refusals, []);
  assert.equal(commits.length, 0);
});

test("committing twice adds rows once", async () => {
  const { deps } = fakeDeps();
  const first = await runStatementImport(input(true), deps);
  const second = await runStatementImport(input(true), deps);
  assert.deepEqual(first.body, { success: true, import_id: "imp-1", added: 17, skipped: 0, upgraded: 0 });
  assert.deepEqual(second.body, { success: true, import_id: "imp-2", added: 0, skipped: 17, upgraded: 0 });
});

test("a wrong password and an unreadable file get fixed messages", async () => {
  const bad = await runStatementImport(input(false), fakeDeps({
    parse: async () => { throw new BadPasswordError("x"); },
  }).deps);
  assert.equal(bad.status, 400);
  assert.equal("code" in bad.body && bad.body.code, "bad_password");

  const secret = "TEST PERSON 1234567890 Rs 99,999.00";
  const unreadable = await runStatementImport(input(false), fakeDeps({
    parse: async () => { throw new UnreadableStatementError(secret); },
  }).deps);
  assert.equal(unreadable.status, 400);
  assert.equal(JSON.stringify(unreadable.body).includes("99,999"), false);
});

test("a refused statement is shown in preview and never committed", async () => {
  const broken = syntheticCas();
  broken.folios![0].schemes[0].close = "999.000";
  const { deps, commits } = fakeDeps({ parse: async () => broken });

  const preview = await runStatementImport(input(false), deps);
  assert.equal(preview.status, 200);
  assert.ok("refusals" in preview.body);
  assert.equal(preview.body.refusals[0].code, "units_mismatch");

  const commit = await runStatementImport(input(true), deps);
  assert.equal(commit.status, 422);
  assert.equal(commits.length, 0);
});

test("a summary statement is rejected before any lookup", async () => {
  const summary = syntheticCas();
  summary.cas_type = "SUMMARY";
  let lookedUp = false;
  const result = await runStatementImport(input(true), fakeDeps({
    parse: async () => summary,
    fetchExisting: async () => { lookedUp = true; return []; },
  }).deps);
  assert.equal(result.status, 400);
  assert.equal(lookedUp, false);
});

test("a value the reader cannot interpret fails the import, not the server", async () => {
  const odd = syntheticCas();
  odd.folios![0].schemes[0].transactions[0].amount = "12.3.4";
  const result = await runStatementImport(input(true), fakeDeps({ parse: async () => odd }).deps);
  assert.equal(result.status, 400);
});

test("a file that is neither a PDF nor a workbook is refused without parsing", async () => {
  let parsed = false;
  const result = await runStatementImport(input(false, new Uint8Array([1, 2, 3, 4, 5])), fakeDeps({
    parse: async () => { parsed = true; return syntheticCas(); },
  }).deps);
  assert.equal(result.status, 400);
  assert.equal(parsed, false);
});

const growwOrders = [
  ["Name", "Someone"],
  ["Unique Client Code", "UCC1"],
  [],
  ["Order history for stocks from 01-04-2020 to 30-11-2026"],
  [],
  ["Stock name", "Symbol", "ISIN", "Type", "Quantity", "Value", "Exchange", "Exchange Order Id", "Execution date and time", "Order status"],
  ["EXAMPLE LTD", "EXMPL", "INE000A01011", "BUY", "10.0", "1000.0", "NSE", "1100000000000001", "02-01-2026 10:00 AM", "Executed"],
];

test("a broker workbook is routed to its reader and previewed", async () => {
  const { deps, commits } = fakeDeps({ readSheet: () => growwOrders });
  const result = await runStatementImport(input(false, XLSX), deps);
  assert.equal(result.status, 200);
  assert.ok("funds" in result.body);
  assert.equal(result.body.statement.kind, "groww_orders");
  assert.equal(result.body.new_count, 1);
  assert.equal(result.body.funds[0].reconciled, null);
  assert.equal(commits.length, 0);
});

test("a holdings file that disagrees with the ledger is a note, not a refusal", async () => {
  const holdings = [
    ["Unique Client Code", "UCC1"],
    ["Holdings statement for stocks as on 30-11-2026"],
    ["Stock Name", "ISIN", "Quantity", "Average buy price"],
    ["EXAMPLE LTD", "INE000A01011", "12", "100"],
  ];
  const { deps, commits } = fakeDeps({ readSheet: () => holdings });
  const preview = await runStatementImport(input(false, XLSX), deps);
  assert.ok("notes" in preview.body);
  assert.deepEqual(preview.body.refusals, []);
  assert.equal(preview.body.notes[0].code, "units_differ");
  const commit = await runStatementImport(input(true, XLSX), deps);
  assert.equal(commit.status, 200);
  assert.equal(commits[0].observations[0].units, "12");
});

test("a spreadsheet from somewhere else is unsupported", async () => {
  const result = await runStatementImport(input(false, XLSX), fakeDeps({ readSheet: () => [["Date", "Amount"]] }).deps);
  assert.equal(result.status, 400);
  assert.equal("code" in result.body && result.body.code, "unsupported");
});

const noteDeps = (stored: ExistingLedgerRow[] = []) =>
  fakeDeps({
    readPdf: async () => syntheticContractNote(),
    parse: async () => { throw new Error("a contract note never reaches the CAS parser"); },
    fetchExisting: async () => stored,
  });

const exportRow = (over: Partial<ExistingLedgerRow> = {}): ExistingLedgerRow => ({
  source_key: "groww|NSE|1300000000000001",
  identity_key: "isin:INE000A01011",
  account_ref: "1234567890",
  txn_date: "2026-01-12",
  units: "-10.00000000",
  source_kind: "groww_orders",
  txn_type: "sell",
  amount: "-999.80000000",
  ...over,
});

test("a contract note PDF is routed to its own parser, and the preview counts rows it replaces", async () => {
  const result = await runStatementImport(input(false), noteDeps([exportRow()]).deps);
  assert.equal(result.status, 200);
  assert.ok("funds" in result.body);
  assert.equal(result.body.statement.kind, "groww_contract_note");
  assert.equal(result.body.upgrade_count, 1);
  assert.equal(result.body.existing_count, 0);
  assert.equal(result.body.new_count, 5);
  assert.deepEqual(result.body.refusals, []);
  assert.ok(result.body.notes.some((n) => n.code === "charges"));
});

test("a contract note that disagrees with the stored export is refused at commit", async () => {
  const { deps, commits } = noteDeps([exportRow({ units: "-9.00000000" })]);
  const result = await runStatementImport(input(true), deps);
  assert.equal(result.status, 422);
  assert.equal("refusals" in result.body && result.body.refusals[0].code, "upgrade_mismatch");
  assert.equal(commits.length, 0);
});

test("a contract note that cannot be imported is one fixed error", async () => {
  const result = await runStatementImport(input(false), fakeDeps({ readPdf: async () => syntheticContractNote({ optionsOnly: true }) }).deps);
  assert.equal(result.status, 400);
  assert.equal("code" in result.body && result.body.code, "no_stock_trades");
});

test("a wrong password reported by the PDF reader is a bad password", async () => {
  const result = await runStatementImport(input(false), fakeDeps({ readPdf: async () => { throw new BadPasswordError("x"); } }).deps);
  assert.equal("code" in result.body && result.body.code, "bad_password");
});

test("an EPF passbook PDF is routed to its own parser and commits its rows and balance", async () => {
  const { deps, commits } = fakeDeps({
    readPdf: async () => syntheticPassbook(),
    parse: async () => { throw new Error("a passbook never reaches the CAS parser"); },
  });
  const preview = await runStatementImport(input(false), deps);
  assert.equal(preview.status, 200);
  assert.ok("funds" in preview.body);
  assert.equal(preview.body.statement.kind, "epf_passbook");
  assert.deepEqual(preview.body.refusals, []);
  assert.equal(preview.body.new_count, 17);
  const commit = await runStatementImport(input(true), deps);
  assert.equal(commit.status, 200);
  assert.equal(commits[0].assets[0].asset_class, "epf");
  assert.equal(commits[0].replace_from, "2025-04-01");
  assert.equal(commits[0].observations[0].units, null);
});

test("an EPF passbook that does not add up is one fixed error naming the failed check", async () => {
  const spec = syntheticPassbookSpec();
  spec.headerBalances = [1, 2, 3];
  const result = await runStatementImport(input(false), fakeDeps({ readPdf: async () => toItems(passbookLines(spec)) }).deps);
  assert.equal(result.status, 400);
  assert.equal("code" in result.body && result.body.code, "checks_failed");
});

test("a CoinDCX report is routed by its sheets, not its cover, and previews each coin", async () => {
  const { deps, commits } = fakeDeps({ readWorkbook: () => coinDcxWorkbook(standardTrades()), today: () => "2026-12-01" });
  const preview = await runStatementImport(input(false, XLSX), deps);
  assert.equal(preview.status, 200);
  assert.ok("funds" in preview.body);
  assert.equal(preview.body.statement.kind, "coindcx_trades");
  assert.deepEqual(preview.body.funds.map((f) => [f.name, f.derived_units]), [["Bitcoin", "0.0015"], ["Ethereum", "0.01"], ["Solana", "0.1"]]);
  const commit = await runStatementImport(input(true, XLSX), deps);
  assert.equal(commit.status, 200);
  assert.equal(commits[0].assets[0].asset_class, "crypto");
});

test("a CoinDCX report with a bad row lists the refusal", async () => {
  const wb = coinDcxWorkbook({ spot: [spotRow({ trade: "1", pair: "BTCUSDT", base: "USDT", at: "2025-06-10T10:00:00", price: "1", qty: "1", gross: "1", fee: "0", net: "1" })] });
  const result = await runStatementImport(input(false, XLSX), fakeDeps({ readWorkbook: () => wb }).deps);
  assert.equal(result.status, 422);
  assert.equal("refusals" in result.body && result.body.refusals[0].code, "unsupported_pair");
});

const OWNER_PAN = "ABCDE1234F";
const withFolioPans = (...pans: (string | null)[]) => {
  const cas = syntheticCas();
  cas.folios = (cas.folios ?? []).map((f, i) => ({ ...f, PAN: pans[i % pans.length] }));
  return cas;
};

test("with an owner PAN, every folio must carry it", async () => {
  const mine = await runStatementImport({ ...input(false), ownerPan: OWNER_PAN }, fakeDeps({ parse: async () => withFolioPans(OWNER_PAN) }).deps);
  assert.equal(mine.status, 200);
  const family = await runStatementImport({ ...input(false), ownerPan: OWNER_PAN }, fakeDeps({ parse: async () => withFolioPans(OWNER_PAN, "ZZZZZ9999Z") }).deps);
  assert.equal(family.status === 400 && family.body.code, "not_owner");
  const blank = await runStatementImport({ ...input(false), ownerPan: OWNER_PAN }, fakeDeps({ parse: async () => withFolioPans("") }).deps);
  assert.equal(blank.status === 400 && blank.body.code, "not_owner");
});

test("a file of another kind than expected is refused before anything is written", async () => {
  const { deps, commits } = fakeDeps();
  const result = await runStatementImport({ ...input(true), expect: "groww_contract_note" }, deps);
  assert.equal(result.status === 400 && result.body.code, "unexpected_kind");
  assert.equal(commits.length, 0);
});

test("a CDSL statement previews its holdings and commits only through its own store", async () => {
  const cdsl = {
    file_type: "CDSL",
    statement_period: { from: "01-Oct-2026", to: "31-Oct-2026" },
    accounts: [
      {
        type: "CDSL Demat Account",
        dp_id: "12033200",
        client_id: "00001234",
        owners: [{ name: "Example Owner", PAN: OWNER_PAN }],
        mutual_funds: [{ name: "Example Fund", isin: "INF000A01AA1", balance: "12.5" }],
        equities: [],
      },
    ],
  };
  const stored: unknown[] = [];
  const { deps, commits } = fakeDeps({
    parse: async () => cdsl as never,
    readPdf: async () => [],
    accountSecret: "secret",
    commitCdsl: async (_u, statement) => {
      stored.push(statement);
      return { import_id: "cdsl-1" };
    },
  });
  const preview = await runStatementImport(input(false), deps);
  assert.ok(preview.status === 200 && "funds" in preview.body);
  if (preview.status === 200 && "funds" in preview.body) {
    assert.equal(preview.body.statement.kind, "cdsl_cas");
    assert.deepEqual(preview.body.funds.map((f) => [f.isin, f.closing_units, f.account_ref]), [["INF000A01AA1", "12.5", "••1234"]]);
    assert.equal(preview.body.notes[0].code, "cross_check");
  }
  const committed = await runStatementImport({ ...input(true), expect: "cdsl_cas", ownerPan: OWNER_PAN }, deps);
  assert.deepEqual(committed.body, { success: true, import_id: "cdsl-1", added: 1, skipped: 0, upgraded: 0 });
  assert.equal(stored.length, 1);
  assert.equal(commits.length, 0);
  const wrong = await runStatementImport({ ...input(true), expect: "cas_detailed" }, deps);
  assert.equal(wrong.status === 400 && wrong.body.code, "unexpected_kind");
});

test("a CDSL statement the normalizer cannot handle is refused, not a server error", async () => {
  const cdsl = { file_type: "CDSL", statement_period: { from: "01-Oct-2026", to: "31-Oct-2026" }, accounts: [null] };
  const { deps } = fakeDeps({ parse: async () => cdsl as never, readPdf: async () => [], accountSecret: "secret" });
  const result = await runStatementImport(input(false), deps);
  assert.equal(result.status === 400 && result.body.code, "unreadable");
});

test("a contract note expected from Groww's sender refuses any other statement", async () => {
  const { deps } = fakeDeps({});
  const result = await runStatementImport({ ...input(true), expect: "groww_contract_note" }, deps);
  assert.equal(result.status === 400 && result.body.code, "unexpected_kind");
});
