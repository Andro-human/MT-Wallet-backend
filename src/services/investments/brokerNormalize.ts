import type {
  NormalizedAsset,
  NormalizedImport,
  NormalizedObservation,
  NormalizedTransaction,
  Refusal,
  SchemeSummary,
  SourceKind,
} from "./casNormalize.js";
import { divideDecimal, multiplyDecimal, roundDecimal } from "./units.js";
import type { Cell } from "./xlsx.js";

export type BrokerFileKind = "groww_orders" | "groww_holdings" | "indmoney_trades" | "indmoney_holdings";

export interface BrokerNormalized {
  import: NormalizedImport | null;
  schemes: SchemeSummary[];
  refusals: Refusal[];
}

export interface FxRate {
  /** INR per USD. */
  rate: string;
  /** The date the rate was published, on or before the trade date. */
  rate_date: string;
}

/** INR per USD for each requested trade date; a date missing from the map has no rate. */
export type FxLookup = (dates: string[]) => Promise<Map<string, FxRate>>;

/**
 * ETFs whose dividends arrive as fractional units with zero value. Any other
 * zero-value credit could be a split or bonus, so it is refused rather than
 * guessed (PLAN-investments.md, phase 2 rules).
 */
const DIVIDEND_UNIT_ISINS = new Set(["INF732E01037"]);

const ISIN_RE = /^IN[A-Z0-9]{10}$/;
const UNITS = 8;
const MATCH_UNITS = 6;

const text = (cell: Cell | undefined) => (cell === null || cell === undefined ? "" : String(cell).trim());

function findRow(rows: Cell[][], test: (row: Cell[]) => boolean): number {
  return rows.findIndex((row) => test(row));
}

const labelValue = (rows: Cell[][], label: string) => {
  const row = rows.find((r) => text(r[0]).toLowerCase() === label.toLowerCase());
  return row ? text(row[1]) : "";
};

/** dd-mm-yyyy (optionally followed by a time) to yyyy-mm-dd. */
function ddmmyyyy(value: string): string | null {
  const m = /^(\d{2})-(\d{2})-(\d{4})\b/.exec(value);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

const isoDate = (value: string) => (/^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null);

export function detectBrokerFile(rows: Cell[][]): BrokerFileKind | null {
  const first = (row: Cell[]) => text(row[0]);
  if (rows.some((r) => first(r) === "Stock name" && text(r[2]) === "ISIN" && text(r[7]) === "Exchange Order Id")) {
    return "groww_orders";
  }
  if (rows.some((r) => first(r) === "Stock Name" && text(r[1]) === "ISIN" && text(r[2]) === "Quantity")) {
    return "groww_holdings";
  }
  if (rows.some((r) => first(r) === "Trade Date" && text(r[1]) === "Ticker" && text(r[2]) === "Side")) {
    return "indmoney_trades";
  }
  if (rows.some((r) => first(r) === "Symbol" && text(r[1]) === "Name" && text(r[2]) === "Quantity")) {
    return "indmoney_holdings";
  }
  return null;
}

const refuse = (code: string, message: string): BrokerNormalized => ({
  import: null,
  schemes: [],
  refusals: [{ code, message }],
});

export function stockAsset(isin: string, name: string, ticker: string | null): NormalizedAsset {
  return {
    identity_key: `isin:${isin}`,
    asset_class: "in_stock",
    name,
    isin,
    ticker,
    exchange: "NSE",
    currency: "INR",
    price_source: "nse",
  };
}

/** "LSE~WRLD" -> LSE / WRLD; a bare symbol is US-listed. */
export function splitIndmoneyTicker(raw: string): { exchange: string; symbol: string } | null {
  const m = /^(?:([A-Z]+)~)?([A-Z][A-Z0-9.]*)$/.exec(raw.trim().toUpperCase());
  if (!m) return null;
  return { exchange: m[1] ?? "US", symbol: m[2] };
}

export function usAsset(exchange: string, symbol: string, name?: string): NormalizedAsset {
  return {
    identity_key: `ticker:${exchange}:${symbol}`,
    asset_class: "us_stock",
    name: name || symbol,
    isin: null,
    ticker: symbol,
    exchange,
    currency: "USD",
    price_source: "alphavantage",
  };
}

function finish(
  kind: SourceKind,
  accountRef: string,
  periodStart: string,
  periodEnd: string,
  assets: Map<string, NormalizedAsset>,
  transactions: NormalizedTransaction[],
  observations: NormalizedObservation[],
  schemes: SchemeSummary[],
  refusals: Refusal[],
): BrokerNormalized {
  if (refusals.length > 0) return { import: null, schemes, refusals };
  return {
    import: {
      source_kind: kind,
      account_ref: accountRef,
      period_start: periodStart,
      period_end: periodEnd,
      assets: [...assets.values()],
      transactions,
      observations,
    },
    schemes,
    refusals,
  };
}

/**
 * Groww's stock order history. One row per order: value is average price x
 * quantity, so price is derived and the value is stored as the amount.
 */
export function normalizeGrowwOrders(rows: Cell[][]): BrokerNormalized {
  const header = findRow(rows, (r) => text(r[0]) === "Stock name" && text(r[7]) === "Exchange Order Id");
  const accountRef = labelValue(rows, "Unique Client Code");
  if (header < 0 || !accountRef) return refuse("unsupported", "This is not a Groww stock order history.");

  const title = rows.map((r) => text(r[0])).find((t) => t.startsWith("Order history for stocks from")) ?? "";
  const titleDates = [...title.matchAll(/(\d{2}-\d{2}-\d{4})/g)].map((m) => ddmmyyyy(m[1]));

  const refusals: Refusal[] = [];
  const assets = new Map<string, NormalizedAsset>();
  const transactions: NormalizedTransaction[] = [];
  const seenKeys = new Map<string, number>();
  const dates: string[] = [];

  rows.slice(header + 1).forEach((row, i) => {
    const line = header + i + 2;
    if (row.every((c) => text(c) === "")) return;
    const [name, symbol, isin, side, qtyRaw, valueRaw, exchange, orderId, executedAt, status] = row.map(text);
    if (status !== "Executed") return;

    const date = ddmmyyyy(executedAt);
    const units = roundDecimal(qtyRaw, UNITS);
    const value = roundDecimal(valueRaw, 2);
    if (!ISIN_RE.test(isin) || !date || !units || !value || (side !== "BUY" && side !== "SELL") || !orderId
      || Number(units) <= 0 || Number(value) < 0) {
      refusals.push({ code: "unsupported_row", message: `Row ${line} could not be read.` });
      return;
    }
    dates.push(date);

    const asset = stockAsset(isin, name, symbol || null);
    // Symbols are rewritten retroactively by Groww (renames), so the newest row's wins.
    assets.set(asset.identity_key, { ...(assets.get(asset.identity_key) ?? asset), ticker: symbol || null });

    const zeroValue = Number(value) === 0;
    if (zeroValue && (side === "SELL" || !DIVIDEND_UNIT_ISINS.has(isin))) {
      refusals.push({
        code: "unexplained_credit",
        message: `Row ${line}: ${name} has a ${side.toLowerCase()} of ${units} with no value. It may be a split or bonus, which is not handled yet, so nothing was imported.`,
      });
      return;
    }

    // Exchange order ids are 16 (NSE) or 19 (BSE) digits. Dividend-unit and
    // IPO rows carry a short internal id, so they key on what was printed.
    const exchangeId = /^\d{15,}$/.test(orderId);
    const base = exchangeId
      ? `groww|${exchange}|${orderId}`
      : `groww|${isin}|${date}|${side}|${units}|${value}`;
    const n = seenKeys.get(base) ?? 0;
    seenKeys.set(base, n + 1);

    const sell = side === "SELL";
    transactions.push({
      identity_key: asset.identity_key,
      account_ref: accountRef,
      txn_date: date,
      txn_type: zeroValue ? "dividend_reinvest" : sell ? "sell" : "buy",
      raw_type: side,
      description: exchange || null,
      units: sell ? `-${units}` : units,
      price: zeroValue ? null : divideDecimal(value, units, 6),
      amount: zeroValue ? "0" : sell ? `-${value}` : value,
      currency: "INR",
      amount_inr: zeroValue ? "0" : sell ? `-${value}` : value,
      source_key: n === 0 ? base : `${base}|${n}`,
    });
  });

  dates.sort();
  const periodStart = titleDates[0] ?? dates[0];
  const periodEnd = titleDates[1] ?? dates[dates.length - 1];
  if (!periodStart || !periodEnd) return refuse("no_period", "No orders were found in this file.");

  const schemes: SchemeSummary[] = [...assets.values()].map((a) => ({
    identity_key: a.identity_key,
    name: a.name,
    isin: a.isin,
    account_ref: accountRef,
    closing_units: null,
  }));
  return finish("groww_orders", accountRef, periodStart, periodEnd, assets, transactions, [], schemes, refusals);
}

/** Groww's stock holdings statement: units held on one date, used only as a check. */
export function normalizeGrowwHoldings(rows: Cell[][]): BrokerNormalized {
  const header = findRow(rows, (r) => text(r[0]) === "Stock Name" && text(r[1]) === "ISIN");
  const accountRef = labelValue(rows, "Unique Client Code");
  const title = rows.map((r) => text(r[0])).find((t) => t.startsWith("Holdings statement for stocks as on")) ?? "";
  const asOf = ddmmyyyy(/(\d{2}-\d{2}-\d{4})/.exec(title)?.[1] ?? "");
  if (header < 0 || !accountRef || !asOf) return refuse("unsupported", "This is not a Groww stock holdings statement.");

  const refusals: Refusal[] = [];
  const assets = new Map<string, NormalizedAsset>();
  const observations: NormalizedObservation[] = [];
  rows.slice(header + 1).forEach((row, i) => {
    if (row.every((c) => text(c) === "")) return;
    const [name, isin, qtyRaw] = row.map(text);
    const units = roundDecimal(qtyRaw, UNITS);
    if (!ISIN_RE.test(isin) || units === null) {
      refusals.push({ code: "unsupported_row", message: `Row ${header + i + 2} could not be read.` });
      return;
    }
    const asset = stockAsset(isin, name, null);
    assets.set(asset.identity_key, asset);
    observations.push({ identity_key: asset.identity_key, account_ref: accountRef, as_of: asOf, opening_units: null, units, value: null });
  });

  const schemes: SchemeSummary[] = observations.map((o) => ({
    identity_key: o.identity_key,
    name: assets.get(o.identity_key)?.name ?? o.identity_key,
    isin: assets.get(o.identity_key)?.isin ?? null,
    account_ref: accountRef,
    closing_units: o.units,
  }));
  return finish("groww_holdings", accountRef, asOf, asOf, assets, [], observations, schemes, refusals);
}

export const indmoneyMatchKey = (date: string, exchange: string, symbol: string, side: string, units: string) =>
  `indmoney|${date}|${exchange}:${symbol}|${side}|${roundDecimal(units, MATCH_UNITS)}`;

/**
 * INDmoney's US trades report. Amounts are dollars; each trade is converted
 * at that day's reference rate, fixed here. Commission is its own fee row.
 */
export async function normalizeIndmoneyTrades(rows: Cell[][], fx: FxLookup): Promise<BrokerNormalized> {
  const header = findRow(rows, (r) => text(r[0]) === "Trade Date" && text(r[1]) === "Ticker");
  if (header < 0) return refuse("unsupported", "This is not an INDmoney trades report.");

  const refusals: Refusal[] = [];
  const assets = new Map<string, NormalizedAsset>();
  const parsed: {
    line: number;
    date: string;
    asset: NormalizedAsset;
    exchange: string;
    symbol: string;
    side: "buy" | "sell";
    units: string;
    price: string;
    amount: string;
    commission: string;
    account: string;
  }[] = [];

  rows.slice(header + 1).forEach((row, i) => {
    const line = header + i + 2;
    const cells = row.map(text);
    if (cells.every((c) => c === "")) return;
    if (cells[0].startsWith("Disclaimer") || cells[0].startsWith("*")) return;
    const [dateRaw, tickerRaw, sideRaw, qtyRaw, priceRaw, amountRaw, commissionRaw, status, broker] = cells;
    if (status !== "FILLED") return;
    const date = isoDate(dateRaw);
    const ticker = splitIndmoneyTicker(tickerRaw);
    const side = sideRaw.toLowerCase();
    const units = roundDecimal(qtyRaw, UNITS);
    const price = roundDecimal(priceRaw, 6);
    const amount = roundDecimal(amountRaw, 2);
    const commission = roundDecimal(commissionRaw || "0", 2);
    if (!date || !ticker || (side !== "buy" && side !== "sell") || !units || !price || !amount || commission === null
      || Number(units) <= 0 || Number(amount) <= 0) {
      refusals.push({ code: "unsupported_row", message: `Row ${line} could not be read.` });
      return;
    }
    const asset = assets.get(`ticker:${ticker.exchange}:${ticker.symbol}`) ?? usAsset(ticker.exchange, ticker.symbol);
    assets.set(asset.identity_key, asset);
    parsed.push({ line, date, asset, ...ticker, side, units, price, amount, commission, account: broker || "INDMONEY" });
  });
  if (refusals.length > 0) return { import: null, schemes: [], refusals };
  if (parsed.length === 0) return refuse("no_period", "No filled trades were found in this file.");

  const rates = await fx([...new Set(parsed.map((p) => p.date))]);
  const transactions: NormalizedTransaction[] = [];
  const seenKeys = new Map<string, number>();
  for (const p of parsed) {
    const rate = rates.get(p.date);
    if (!rate) {
      refusals.push({ code: "fx_missing", message: `No USD/INR rate was found for ${p.date}.` });
      continue;
    }
    const base = `indmoney|${p.date}|${p.exchange}:${p.symbol}|${p.side}|${p.units}|${p.price}`;
    const n = seenKeys.get(base) ?? 0;
    seenKeys.set(base, n + 1);
    const key = `${base}|${n}`;
    const match = indmoneyMatchKey(p.date, p.exchange, p.symbol, p.side, p.units);
    const sign = p.side === "sell" ? "-" : "";
    const fxFields = { currency: "USD" as const, fx_rate: rate.rate, fx_rate_date: rate.rate_date };
    transactions.push({
      identity_key: p.asset.identity_key,
      account_ref: p.account,
      txn_date: p.date,
      txn_type: p.side,
      raw_type: p.side === "sell" ? "Sell" : "Buy",
      description: null,
      units: `${sign}${p.units}`,
      price: p.price,
      amount: `${sign}${p.amount}`,
      ...fxFields,
      amount_inr: multiplyDecimal(`${sign}${p.amount}`, rate.rate, 2),
      source_key: key,
      match_key: match,
    });
    if (Number(p.commission) > 0) {
      transactions.push({
        identity_key: p.asset.identity_key,
        account_ref: p.account,
        txn_date: p.date,
        txn_type: "fee",
        raw_type: "COMMISSION",
        description: null,
        units: null,
        price: null,
        amount: p.commission,
        ...fxFields,
        amount_inr: multiplyDecimal(p.commission, rate.rate, 2),
        source_key: `${key}|commission`,
        match_key: `${match}|commission`,
      });
    }
  }

  const dates = parsed.map((p) => p.date).sort();
  const account = parsed[0].account;
  const schemes: SchemeSummary[] = [...assets.values()].map((a) => ({
    identity_key: a.identity_key,
    name: a.name,
    isin: null,
    account_ref: account,
    closing_units: null,
  }));
  return finish("indmoney_trades", account, dates[0], dates[dates.length - 1], assets, transactions, [], schemes, refusals);
}

/** INDmoney's holdings report: units held on its as-of date, used only as a check. */
export function normalizeIndmoneyHoldings(rows: Cell[][]): BrokerNormalized {
  const header = findRow(rows, (r) => text(r[0]) === "Symbol" && text(r[1]) === "Name");
  const asOf = isoDate(labelValue(rows, "As Of Date"));
  if (header < 0 || !asOf) return refuse("unsupported", "This is not an INDmoney holdings report.");

  const refusals: Refusal[] = [];
  const assets = new Map<string, NormalizedAsset>();
  const observations: NormalizedObservation[] = [];
  let account = "INDMONEY";
  rows.slice(header + 1).forEach((row, i) => {
    const cells = row.map(text);
    if (cells.every((c) => c === "")) return;
    if (cells[0].startsWith("Disclaimer") || cells[0].startsWith("*")) return;
    const [symbolRaw, name, qtyRaw, , , , , , broker] = cells;
    const ticker = splitIndmoneyTicker(symbolRaw);
    const units = roundDecimal(qtyRaw, UNITS);
    if (!ticker || units === null) {
      refusals.push({ code: "unsupported_row", message: `Row ${header + i + 2} could not be read.` });
      return;
    }
    if (broker) account = broker;
    const asset = usAsset(ticker.exchange, ticker.symbol, name);
    assets.set(asset.identity_key, asset);
    observations.push({ identity_key: asset.identity_key, account_ref: account, as_of: asOf, opening_units: null, units, value: null });
  });
  for (const o of observations) o.account_ref = account;

  const schemes: SchemeSummary[] = observations.map((o) => ({
    identity_key: o.identity_key,
    name: assets.get(o.identity_key)?.name ?? o.identity_key,
    isin: null,
    account_ref: account,
    closing_units: o.units,
  }));
  return finish("indmoney_holdings", account, asOf, asOf, assets, [], observations, schemes, refusals);
}

const DAY_MS = 86_400_000;
const EMAIL_MATCH_UNITS = 1_000_000n;
const COMMISSION = "|commission";

interface StoredForAdoption {
  source_key: string;
  identity_key: string;
  txn_date: string;
  txn_type?: string;
  units: string | null;
  source_kind?: string;
  match_key?: string | null;
}

const microUnits = (v: string) => {
  const r = roundDecimal(v, 6)!;
  const [w, f = ""] = r.replace("-", "").split(".");
  const n = BigInt(w) * EMAIL_MATCH_UNITS + BigInt(f.padEnd(6, "0"));
  return r.startsWith("-") ? -n : n;
};

/**
 * A trade an earlier report stored keeps that row's key, so a later report printing a
 * different price for it updates nothing instead of adding a copy. Pairing is one to one
 * on asset, side, day and units, so a second identical trade on a day stays a new row.
 */
function keepStoredExportKeys(transactions: NormalizedTransaction[], stored: StoredForAdoption[]): NormalizedTransaction[] {
  const keys = new Set(stored.map((r) => r.source_key));
  const free = stored
    .filter((r) => r.source_kind === "indmoney_trades" && (r.txn_type === "buy" || r.txn_type === "sell") && r.units)
    .filter((r) => !transactions.some((t) => t.source_key === r.source_key))
    .sort((a, b) => a.source_key.localeCompare(b.source_key));
  const renamed = new Map<string, string>();
  const out = transactions.map((t) => {
    if ((t.txn_type !== "buy" && t.txn_type !== "sell") || !t.units || keys.has(t.source_key)) return t;
    const at = free.findIndex(
      (r) => r.identity_key === t.identity_key && r.txn_type === t.txn_type && r.txn_date === t.txn_date && microUnits(r.units!) === microUnits(t.units!),
    );
    if (at < 0) return t;
    const [hit] = free.splice(at, 1);
    renamed.set(t.source_key, hit.source_key);
    return { ...t, source_key: hit.source_key };
  });
  return out.map((t) => {
    if (t.txn_type !== "fee" || !t.source_key.endsWith(COMMISSION)) return t;
    const trade = renamed.get(t.source_key.slice(0, -COMMISSION.length));
    return trade ? { ...t, source_key: `${trade}${COMMISSION}` } : t;
  });
}

/**
 * Emailed INDmoney trades carry a match_key unique to their email, so before
 * the trades report is committed each of its trades is paired with at most
 * one stored email row (same asset and side, a day either side, shares
 * within 1e-6, nearest first) and takes that row's key. The commit then
 * replaces the email row instead of adding a second copy. Pairing is one to
 * one, so two identical buys on a day stay two trades, and a trade an earlier
 * export already stored is not paired again. Where the email
 * inferred a commission and the report has none, a zero fee row is added so
 * the email's commission is replaced too.
 */
export function adoptEmailMatchKeys(incoming: NormalizedTransaction[], stored: StoredForAdoption[]): NormalizedTransaction[] {
  const transactions = keepStoredExportKeys(incoming, stored);
  const emails = stored.filter((r) => r.source_kind === "indmoney_email" && r.match_key && (r.txn_type === "buy" || r.txn_type === "sell"));
  const emailFees = new Set(stored.filter((r) => r.source_kind === "indmoney_email" && r.txn_type === "fee" && r.match_key).map((r) => r.match_key!));
  const days = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS;
  const gap = (a: string, b: string) => {
    const d = microUnits(a) - microUnits(b);
    return d < 0n ? -d : d;
  };
  const used = new Set<string>();
  const rekeyed = new Map<string, string>();
  const alreadyStored = new Set(stored.map((r) => r.source_key));

  const out = transactions.map((t) => {
    if ((t.txn_type !== "buy" && t.txn_type !== "sell") || !t.units || !t.match_key) return t;
    if (alreadyStored.has(t.source_key)) return t;
    const hit = emails
      .filter((e) => !used.has(e.source_key) && e.identity_key === t.identity_key && e.txn_type === t.txn_type && e.units
        && days(e.txn_date, t.txn_date) <= 1 && gap(e.units, t.units!) <= 1n)
      .sort((a, b) => days(a.txn_date, t.txn_date) - days(b.txn_date, t.txn_date)
        || Number(gap(a.units!, t.units!) - gap(b.units!, t.units!)) || a.source_key.localeCompare(b.source_key))[0];
    if (!hit) return t;
    used.add(hit.source_key);
    rekeyed.set(t.source_key, hit.match_key!);
    return { ...t, match_key: hit.match_key! };
  });

  const withFees = out.map((t) => {
    if (t.txn_type !== "fee" || !t.source_key.endsWith(COMMISSION)) return t;
    const key = rekeyed.get(t.source_key.slice(0, -COMMISSION.length));
    return key ? { ...t, match_key: `${key}${COMMISSION}` } : t;
  });
  const fees = new Set(withFees.filter((t) => t.txn_type === "fee").map((t) => t.source_key));
  for (const [tradeKey, key] of rekeyed) {
    if (fees.has(`${tradeKey}${COMMISSION}`) || !emailFees.has(`${key}${COMMISSION}`)) continue;
    const trade = withFees.find((t) => t.source_key === tradeKey)!;
    withFees.push({
      ...trade,
      txn_type: "fee",
      raw_type: "COMMISSION",
      units: null,
      price: null,
      amount: "0",
      amount_inr: "0",
      source_key: `${tradeKey}${COMMISSION}`,
      match_key: `${key}${COMMISSION}`,
    });
  }
  return withFees;
}
