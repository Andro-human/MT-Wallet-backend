import { test } from "node:test";
import assert from "node:assert/strict";
import { isCoinDcxReport, normalizeCoinDcx } from "./coindcx.js";
import { coinDcxWorkbook, instantRow, spotRow, standardTrades } from "./__fixtures__/syntheticCoinDcx.js";

const TODAY = "2026-12-01";

const ok = (wb = coinDcxWorkbook(standardTrades())) => {
  const r = normalizeCoinDcx(wb, TODAY);
  assert.deepEqual(r.refusals, []);
  assert.ok(r.import);
  return r.import;
};

const refusalOf = (spot: ReturnType<typeof spotRow>[]) => normalizeCoinDcx(coinDcxWorkbook({ spot }), TODAY).refusals[0];

test("a CoinDCX trade report is recognised by its trade sheets", () => {
  assert.equal(isCoinDcxReport(coinDcxWorkbook(standardTrades())), true);
  assert.equal(isCoinDcxReport({ sheets: [{ name: "Sheet1", rows: [["Stock name", null, "ISIN"]] }], date1904: false }), false);
});

test("each fill is a buy at its gross with the fee as its own row, keyed by trade ID", () => {
  const imp = ok();
  const btc = imp.transactions.filter((t) => t.identity_key === "crypto:BTC");
  assert.deepEqual(
    btc.map((t) => [t.txn_type, t.units, t.amount, t.source_key]),
    [
      ["buy", "0.001", "5000", "coindcx:spot:100000001"],
      ["fee", null, "25", "coindcx:spot:100000001:fee"],
      ["buy", "0.0005", "2500", "coindcx:spot:100000002"],
      ["fee", null, "12.5", "coindcx:spot:100000002:fee"],
    ],
  );
  assert.ok(btc.every((t) => t.account_ref === "coindcx" && t.currency === "INR" && t.amount_inr === t.amount));
});

test("dates are the trade's own wall-clock date, even one second before midnight", () => {
  const eth = ok().transactions.find((t) => t.identity_key === "crypto:ETH" && t.txn_type === "buy");
  assert.equal(eth?.txn_date, "2025-09-01");
});

test("instant orders are read too, keyed by their transaction ID", () => {
  const sol = ok().transactions.find((t) => t.identity_key === "crypto:SOL" && t.txn_type === "buy");
  assert.equal(sol?.source_key, "coindcx:instant:ab12cd34-0000-4000-8000-000000000001");
  assert.equal(sol?.description, "Instant");
});

test("coins become crypto assets priced from CoinDCX, and the cover's name and email never reach the import", () => {
  const imp = ok();
  assert.deepEqual(
    imp.assets.map((a) => [a.identity_key, a.asset_class, a.name, a.ticker, a.price_source]),
    [
      ["crypto:BTC", "crypto", "Bitcoin", "BTC", "coindcx"],
      ["crypto:ETH", "crypto", "Ethereum", "ETH", "coindcx"],
      ["crypto:SOL", "crypto", "Solana", "SOL", "coindcx"],
    ],
  );
  const json = JSON.stringify(imp);
  assert.ok(!json.includes("Example Person") && !json.includes("person@example.com"));
});

test("the period runs from the report's start to its end or today, whichever is earlier", () => {
  assert.deepEqual([ok().period_start, ok().period_end], ["2025-04-01", "2026-03-31"]);
  const current = ok(coinDcxWorkbook({ ...standardTrades(), period: "1-Apr-2026 to 31-Dec-2026" }));
  assert.equal(current.period_end, TODAY);
});

test("a sell records negative units and proceeds, its fee, and TDS as a tax row, whether net holds TDS or not", () => {
  for (const net of ["2988", "2958"]) {
    const imp = ok(
      coinDcxWorkbook({
        spot: [
          ...standardTrades().spot,
          spotRow({ trade: "100000009", side: "sell", at: "2026-01-05T12:00:00", price: "6000000", qty: "0.0005", gross: "3000", fee: "12", net, tds: "30" }),
        ],
      }),
    );
    const sell = imp.transactions.filter((t) => t.source_key.startsWith("coindcx:spot:100000009"));
    assert.deepEqual(
      sell.map((t) => [t.txn_type, t.raw_type, t.units, t.amount]),
      [["sell", "SELL", "-0.0005", "-3000"], ["fee", "FEE", null, "12"], ["tax", "TDS_TAX", null, "30"]],
    );
  }
});

test("a zero fee adds no fee row, and a footnote row is skipped", () => {
  const imp = ok(
    coinDcxWorkbook({
      spot: [spotRow({ trade: "100000004", at: "2025-07-01T09:00:00", price: "5000000", qty: "0.001", gross: "5000", fee: "0", net: "5000" })],
      footnote: true,
    }),
  );
  assert.deepEqual(imp.transactions.map((t) => t.txn_type), ["buy"]);
});

test("a non-INR pair refuses the file", () => {
  const r = refusalOf([spotRow({ trade: "1", pair: "BTCUSDT", base: "USDT", at: "2025-06-10T10:00:00", price: "60000", qty: "0.001", gross: "60", fee: "0.1", net: "60.1" })]);
  assert.equal(r.code, "unsupported_pair");
  assert.match(r.message, /BTCUSDT/);
});

test("rows that do not add up are refused", () => {
  const base = { trade: "1", at: "2025-06-10T10:00:00", price: "5000000", qty: "0.001", fee: "25" };
  assert.equal(refusalOf([spotRow({ ...base, gross: "5100", net: "5125" })]).code, "checks_failed");
  assert.equal(refusalOf([spotRow({ ...base, gross: "5000", net: "5030" })]).code, "checks_failed");
  assert.match(
    refusalOf([spotRow({ ...base, side: "sell", gross: "5000", net: "4900", tds: "50" })]).message,
    /TDS/,
  );
});

test("a price and quantity whose product no statement can hold are refused as a row, not the file", () => {
  const big = { trade: "1", at: "2025-06-10T10:00:00", price: "1000000000", qty: "10000000", gross: "5000", net: "5025", fee: "25" };
  assert.equal(refusalOf([spotRow(big)]).code, "checks_failed");
});

test("gross within CoinDCX's rounding of the average price, and net within a paisa, are accepted", () => {
  ok(coinDcxWorkbook({ spot: [spotRow({ trade: "1", at: "2025-06-10T10:00:00", price: "5000123.45", qty: "0.00123456", gross: "6172.83", fee: "30.864", net: "6203.70" })] }));
});

test("the same trade twice in one file, a coin under a paisa, an empty report and an unreadable trade ID are refused", () => {
  const row = spotRow({ trade: "1", at: "2025-06-10T10:00:00", price: "5000000", qty: "0.001", gross: "5000", fee: "25", net: "5025" });
  assert.equal(refusalOf([row, row]).code, "duplicate_trade");
  assert.equal(
    refusalOf([spotRow({ trade: "2", pair: "SHIBINR", at: "2025-06-10T10:00:00", price: "0.00009", qty: "10000000", gross: "900", fee: "4.5", net: "904.5" })]).code,
    "unsupported_coin",
  );
  assert.equal(normalizeCoinDcx(coinDcxWorkbook({ spot: [] }), TODAY).refusals[0].code, "no_trades");
  assert.equal(refusalOf([spotRow({ trade: "1.5e9", at: "2025-06-10T10:00:00", price: "1", qty: "1", gross: "1", fee: "0", net: "1" })]).code, "unsupported_row");
});

test("an instant row with a bad ID is refused, naming only its row", () => {
  const r = normalizeCoinDcx(
    coinDcxWorkbook({ spot: [], instant: [instantRow({ id: "x", coin: "BTC", at: "2025-06-10T10:00:00", price: "1", qty: "1", gross: "1", fee: "0", net: "1" })] }),
    TODAY,
  );
  assert.equal(r.refusals[0].code, "unsupported_row");
  assert.match(r.refusals[0].message, /^Instant Orders row \d+/);
});

test("a coin priced in fractions of a paisa imports", () => {
  const imp = ok(coinDcxWorkbook({ spot: [spotRow({ trade: "3", pair: "SHIBINR", at: "2025-06-10T10:00:00", price: "0.000385", qty: "2000000", gross: "770", fee: "3.85", net: "773.85" })] }));
  assert.equal(imp.assets[0].identity_key, "crypto:SHIB");
});

test("a pair whose coin is not a plain symbol is refused", () => {
  for (const pair of ["BTC/INR", "INR"]) {
    assert.equal(refusalOf([spotRow({ trade: "1", pair, at: "2025-06-10T10:00:00", price: "5000000", qty: "0.001", gross: "5000", fee: "25", net: "5025" })]).code, "unsupported_pair");
  }
});

test("an instant quantity finer than 8 decimals rounds to the 8 a CoinDCX balance keeps", () => {
  const imp = ok(coinDcxWorkbook({ spot: [], instant: [instantRow({ id: "ab12cd34-0000-4000-8000-000000000002", coin: "ETH", at: "2025-06-10T10:00:00", price: "175322", qty: "0.00570378161328", gross: "1000", fee: "5", net: "1005" })] }));
  assert.equal(imp.transactions[0].units, "0.00570378");
});

test("a trade sheet whose columns changed refuses the file instead of being skipped", () => {
  const wb = coinDcxWorkbook(standardTrades());
  const spot = wb.sheets.find((s) => s.name === "Spot Orders")!;
  spot.rows = spot.rows.map((row) => row.map((cell) => (cell === "Side (Buy/Sell)" ? "Side" : cell)));
  assert.equal(isCoinDcxReport(wb), true);
  assert.equal(normalizeCoinDcx(wb, TODAY).refusals[0].code, "unsupported_layout");
});

test("a spot row with a blank order ID is still read by its trade ID", () => {
  const imp = ok(coinDcxWorkbook({ spot: [spotRow({ order: "", trade: "100000007", at: "2025-06-10T10:00:00", price: "5000000", qty: "0.001", gross: "5000", fee: "25", net: "5025" })] }));
  assert.equal(imp.transactions[0].source_key, "coindcx:spot:100000007");
});

test("a workbook on the 1904 date system dates trades correctly", () => {
  const wb = coinDcxWorkbook(standardTrades());
  const shift = 1462;
  for (const s of wb.sheets) {
    if (s.name === "Spot Orders") s.rows = s.rows.map((row, i) => (i > 5 ? row.map((c, j) => (j === 4 ? String(Number(c) - shift) : c)) : row));
    if (s.name === "Instant Orders") s.rows = s.rows.map((row, i) => (i > 5 ? row.map((c, j) => (j === 2 ? String(Number(c) - shift) : c)) : row));
  }
  const imp = ok({ ...wb, date1904: true });
  assert.equal(imp.transactions.find((t) => t.identity_key === "crypto:ETH")?.txn_date, "2025-09-01");
});
