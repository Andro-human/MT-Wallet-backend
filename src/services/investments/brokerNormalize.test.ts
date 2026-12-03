import { test } from "node:test";
import assert from "node:assert/strict";
import {
  detectBrokerFile,
  indmoneyMatchKey,
  normalizeGrowwHoldings,
  normalizeGrowwOrders,
  normalizeIndmoneyHoldings,
  normalizeIndmoneyTrades,
  splitIndmoneyTicker,
  type FxLookup,
} from "./brokerNormalize.js";
import { pickRates } from "./fx.js";
import type { Cell } from "./xlsx.js";

const GROWW_HEADER = ["Stock name", "Symbol", "ISIN", "Type", "Quantity", "Value", "Exchange", "Exchange Order Id", "Execution date and time", "Order status"];
const growwFile = (...orders: Cell[][]): Cell[][] => [
  ["Name", "Someone"],
  ["Unique Client Code", "UCC1"],
  [],
  ["Order history for stocks from 01-04-2020 to 30-11-2026"],
  [],
  GROWW_HEADER,
  ...orders,
];
const order = (over: Partial<Record<string, string>> = {}): Cell[] => {
  const o = {
    name: "EXAMPLE LTD", symbol: "EXMPL", isin: "INE000A01011", side: "BUY", qty: "10.0", value: "4321.09",
    exchange: "NSE", id: "1100000000000001", at: "02-01-2026 10:00 AM", status: "Executed", ...over,
  };
  return [o.name, o.symbol, o.isin, o.side, o.qty, o.value, o.exchange, o.id, o.at, o.status];
};

test("each file kind is recognised by its header row", () => {
  assert.equal(detectBrokerFile(growwFile()), "groww_orders");
  assert.equal(detectBrokerFile([["Stock Name", "ISIN", "Quantity"]]), "groww_holdings");
  assert.equal(detectBrokerFile([["Trade Date", "Ticker", "Side"]]), "indmoney_trades");
  assert.equal(detectBrokerFile([["Symbol", "Name", "Quantity"]]), "indmoney_holdings");
  assert.equal(detectBrokerFile([["Date", "Narration"]]), null);
});

test("a Groww order becomes one ledger row keyed by exchange and order id", () => {
  const r = normalizeGrowwOrders(growwFile(order({ qty: "154.0" })));
  assert.deepEqual(r.refusals, []);
  const [t] = r.import!.transactions;
  assert.equal(t.source_key, "groww|NSE|1100000000000001");
  assert.equal(t.txn_type, "buy");
  assert.equal(t.units, "154");
  assert.equal(t.amount, "4321.09");
  assert.equal(t.price, "28.059026");
  assert.equal(t.txn_date, "2026-01-02");
  assert.equal(r.import!.period_start, "2020-04-01");
  assert.equal(r.import!.period_end, "2026-11-30");
  assert.equal(r.import!.assets[0].price_source, "nse");
  assert.equal(r.schemes[0].closing_units, null);
});

test("a sale is negative units and negative amount", () => {
  const t = normalizeGrowwOrders(growwFile(order({ side: "SELL", value: "1200" }))).import!.transactions[0];
  assert.equal(t.txn_type, "sell");
  assert.equal(t.units, "-10");
  assert.equal(t.amount, "-1200");
});

test("zero-value units of a known dividend ETF are reinvested dividends", () => {
  const r = normalizeGrowwOrders(growwFile(
    order({ isin: "INF732E01037", qty: "0.01", value: "0.0", id: "11111111", at: "02-01-2023 03:30 PM" }),
    order({ isin: "INF732E01037", qty: "0.01", value: "0.0", id: "22222222", at: "09-01-2023 03:30 PM" }),
  ));
  assert.deepEqual(r.refusals, []);
  const [a, b] = r.import!.transactions;
  assert.equal(a.txn_type, "dividend_reinvest");
  assert.equal(a.amount, "0");
  assert.equal(a.price, null);
  assert.equal(a.source_key, "groww|INF732E01037|2023-01-02|BUY|0.01|0");
  assert.notEqual(a.source_key, b.source_key);
});

test("any other zero-value credit is refused, since it may be a split or bonus", () => {
  const r = normalizeGrowwOrders(growwFile(order({ value: "0" })));
  assert.equal(r.import, null);
  assert.equal(r.refusals[0].code, "unexplained_credit");
});

test("orders that did not execute are left out", () => {
  const r = normalizeGrowwOrders(growwFile(order(), order({ id: "1100000000000002", status: "Cancelled" })));
  assert.equal(r.import!.transactions.length, 1);
});

test("an unreadable order row refuses the file and names the row, not its values", () => {
  const r = normalizeGrowwOrders(growwFile(order({ isin: "garbage" })));
  assert.equal(r.import, null);
  assert.equal(r.refusals[0].code, "unsupported_row");
  assert.equal(r.refusals[0].message, "Row 7 could not be read.");
});

test("a repeated order id gets an ordinal, not a collision", () => {
  const r = normalizeGrowwOrders(growwFile(order(), order()));
  assert.deepEqual(r.import!.transactions.map((t) => t.source_key), [
    "groww|NSE|1100000000000001",
    "groww|NSE|1100000000000001|1",
  ]);
});

test("Groww holdings become unit observations on the statement date", () => {
  const r = normalizeGrowwHoldings([
    ["Unique Client Code", "UCC1"],
    ["Holdings statement for stocks as on 30-11-2026"],
    ["Stock Name", "ISIN", "Quantity", "Average buy price"],
    ["EXAMPLE LTD", "INE000A01011", "26.0", "574.0"],
  ]);
  assert.deepEqual(r.import!.observations, [
    { identity_key: "isin:INE000A01011", account_ref: "UCC1", as_of: "2026-11-30", opening_units: null, units: "26", value: null },
  ]);
  assert.equal(r.schemes[0].closing_units, "26");
  assert.equal(r.import!.transactions.length, 0);
});

const INDMONEY_HEADER = ["Trade Date", "Ticker", "Side", "Quantity", "($) Price", "($) Amount", "($) Commission", "Status", "Broker"];
const fixedFx: FxLookup = async (dates) => new Map(dates.map((d) => [d, { rate: "93", rate_date: d }]));

test("an INDmoney trade is converted at that day's rate, with its commission as a fee", async () => {
  const r = await normalizeIndmoneyTrades([
    ["Total Trades", "1"],
    INDMONEY_HEADER,
    ["2026-05-11", "ACME", "Buy", "2.468135791", "98.765", "243.765431398115", "0.74", "FILLED", "INDMONEY GLOBAL"],
  ], fixedFx);
  assert.deepEqual(r.refusals, []);
  const [trade, fee] = r.import!.transactions;
  assert.equal(trade.identity_key, "ticker:US:ACME");
  assert.equal(trade.units, "2.46813579");
  assert.equal(trade.amount, "243.77");
  assert.equal(trade.currency, "USD");
  assert.equal(trade.fx_rate, "93");
  assert.equal(trade.amount_inr, "22670.61");
  assert.equal(trade.match_key, "indmoney|2026-05-11|US:ACME|buy|2.468136");
  assert.equal(fee.txn_type, "fee");
  assert.equal(fee.amount, "0.74");
  assert.equal(fee.amount_inr, "68.82");
  assert.equal(fee.match_key, `${trade.match_key}|commission`);
  assert.equal(r.import!.assets[0].price_source, "alphavantage");
});

test("a London listing keeps its exchange, and no commission means no fee row", async () => {
  const r = await normalizeIndmoneyTrades([
    INDMONEY_HEADER,
    ["2026-06-01", "LSE~WRLD", "Buy", "3.14159265", "101.25", "318.0862558125", "0", "FILLED", "INDMONEY GLOBAL"],
  ], fixedFx);
  assert.equal(r.import!.transactions.length, 1);
  assert.equal(r.import!.transactions[0].identity_key, "ticker:LSE:WRLD");
  assert.equal(r.import!.assets[0].exchange, "LSE");
});

test("a trade with no published rate within a week refuses the file", async () => {
  const r = await normalizeIndmoneyTrades([
    INDMONEY_HEADER,
    ["2026-05-11", "ACME", "Buy", "1", "100", "100", "0", "FILLED", "INDMONEY GLOBAL"],
  ], async () => new Map());
  assert.equal(r.import, null);
  assert.equal(r.refusals[0].code, "fx_missing");
});

test("the email's rounded shares and the report's full shares share a match key", () => {
  assert.equal(
    indmoneyMatchKey("2026-05-11", "US", "ACME", "buy", "2.468136"),
    indmoneyMatchKey("2026-05-11", "US", "ACME", "buy", "2.46813579"),
  );
});

test("INDmoney tickers split into exchange and symbol", () => {
  assert.deepEqual(splitIndmoneyTicker("LSE~WRLD"), { exchange: "LSE", symbol: "WRLD" });
  assert.deepEqual(splitIndmoneyTicker("ACME"), { exchange: "US", symbol: "ACME" });
  assert.equal(splitIndmoneyTicker("bad ticker!"), null);
});

test("INDmoney holdings become observations named from the report", () => {
  const r = normalizeIndmoneyHoldings([
    ["Holdings Details"],
    ["As Of Date", "2026-12-01"],
    ["Symbol", "Name", "Quantity", "($) Cost Price", "($) Invested Value", "($) Market Price", "($) Market Value", "($) Unrealized Returns", "Broker"],
    ["ACME", "Acme Corp", "2.468135791", "98.765", "243.77", "95.00", "234.47", "-9.30", "INDMONEY GLOBAL"],
  ]);
  assert.equal(r.import!.observations[0].units, "2.46813579");
  assert.equal(r.import!.observations[0].account_ref, "INDMONEY GLOBAL");
  assert.equal(r.import!.assets[0].name, "Acme Corp");
});

test("a trade on a day with no published rate uses the latest earlier one and records its date", () => {
  const published = new Map([["2026-04-30", "94.92"], ["2026-05-04", "95.09"]]);
  assert.deepEqual(pickRates(published, ["2026-05-01"]).get("2026-05-01"), { rate: "94.92", rate_date: "2026-04-30" });
  assert.equal(pickRates(published, ["2026-04-01"]).has("2026-04-01"), false);
});

test("a Groww order with a quantity no statement can hold is refused at once, not thrown", () => {
  const started = performance.now();
  const r = normalizeGrowwOrders(growwFile(order({ qty: "1e300000000" })));
  assert.ok(performance.now() - started < 500);
  assert.equal(r.import, null);
  assert.deepEqual(r.refusals.map((x) => x.code), ["unsupported_row"]);
});
