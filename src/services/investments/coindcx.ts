import type {
  NormalizedAsset,
  NormalizedImport,
  NormalizedTransaction,
  Refusal,
  SchemeSummary,
} from "./casNormalize.js";
import { excelDateTime, type Cell, type Workbook } from "./xlsx.js";
import { formatScaled, multiplyDecimal, roundDecimal, scaledAt } from "./units.js";

/**
 * CoinDCX Trade Report (.xlsx, one per financial year). Sheet 1 is a cover
 * holding the account's name and email and is never read. "Spot Orders" has
 * one row per trade (an order filled in parts has several), "Instant Orders"
 * one per Quick Buy/Sell. CoinDCX charges fees in the base currency on top of
 * the gross amount, so Quantity is the coins received; TDS is claimable and
 * "does not affect your P&L" (the report's note), so it is recorded but is
 * not a cost.
 */

export const COINDCX_SOURCE = "coindcx_trades";
const ACCOUNT = "coindcx";
const UNITS = 8;
const MONEY = 2;
/** Gross is the average price times quantity; CoinDCX rounds the average. */
const GROSS_TOLERANCE_BPS = 50n;
const PAISA = 1n;
/** Prices are stored at 6 decimals; below ₹0.0001 that rounding exceeds 0.5%. */
const MIN_PRICE_SCALED = 100n;
const COIN_RE = /^[A-Z0-9]{2,15}$/;

const COIN_NAMES: Record<string, string> = {
  BTC: "Bitcoin",
  ETH: "Ethereum",
  SOL: "Solana",
  XRP: "XRP",
  DOGE: "Dogecoin",
  ADA: "Cardano",
  MATIC: "Polygon",
  POL: "Polygon",
  DOT: "Polkadot",
  USDT: "Tether",
  BNB: "BNB",
  SHIB: "Shiba Inu",
  LTC: "Litecoin",
  TRX: "TRON",
  AVAX: "Avalanche",
  LINK: "Chainlink",
};

const SPOT_HEADER = ["Order ID", "Trade ID", "Crypto Pair", "Base currency", "Trade Completion time", "Side (Buy/Sell)"];
const INSTANT_HEADER = ["Transaction ID", "Crypto", "Transaction time", "Side (Buy/Sell)"];

export interface CoinDcxNormalized {
  import: NormalizedImport | null;
  schemes: SchemeSummary[];
  refusals: Refusal[];
}

const text = (cell: Cell | undefined) => (cell === null || cell === undefined ? "" : String(cell).trim());

function headerRow(rows: Cell[][], expected: string[]): number {
  return rows.findIndex((row) => expected.every((label, i) => text(row[i]) === label));
}

function sheet(wb: Workbook, name: string): Cell[][] | null {
  return wb.sheets.find((s) => s.name.trim() === name)?.rows ?? null;
}

export function isCoinDcxReport(wb: Workbook): boolean {
  const spot = sheet(wb, "Spot Orders");
  const instant = sheet(wb, "Instant Orders");
  return (spot !== null && headerRow(spot, SPOT_HEADER) >= 0) || (instant !== null && headerRow(instant, INSTANT_HEADER) >= 0);
}

const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

/** "1-Apr-2025 to 31-Mar-2026", the first cell of each trade sheet. */
function period(rows: Cell[][]): { start: string; end: string } | null {
  const m = /(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+to\s+(\d{1,2})-([A-Za-z]{3})-(\d{4})/.exec(text(rows[0]?.[0]));
  if (!m) return null;
  const iso = (d: string, mon: string, y: string) => {
    const mm = MONTHS[mon.toLowerCase()];
    return mm ? `${y}-${mm}-${d.padStart(2, "0")}` : null;
  };
  const start = iso(m[1], m[2], m[3]);
  const end = iso(m[4], m[5], m[6]);
  return start && end ? { start, end } : null;
}

/** Column index by header label, matched on its start (CoinDCX suffixes units like "(in INR)"). */
function column(header: Cell[], label: string): number {
  return header.findIndex((cell) => text(cell).replace(/^\*+/, "").startsWith(label));
}

interface Trade {
  line: string;
  sheet: "spot" | "instant";
  key: string;
  coin: string;
  date: string;
  side: "buy" | "sell";
  price: string;
  units: string;
  gross: string;
  fee: string;
  net: string;
  tds: string;
}

const abs = (v: bigint) => (v < 0n ? -v : v);

export function normalizeCoinDcx(wb: Workbook, today: string): CoinDcxNormalized {
  const refusals: Refusal[] = [];
  const trades: Trade[] = [];
  const span: { start: string | null; end: string | null } = { start: null, end: null };

  const read = (
    name: "Spot Orders" | "Instant Orders",
    expected: string[],
    rowOf: (row: Cell[], header: Cell[], line: number) => Omit<Trade, "price" | "units" | "gross" | "fee" | "net" | "tds" | "line"> | Refusal | null,
  ) => {
    const rows = sheet(wb, name);
    if (!rows) return;
    const h = headerRow(rows, expected);
    if (h < 0) {
      refusals.push({ code: "unsupported_layout", message: `The ${name} sheet's columns are not the layout this import knows.` });
      return;
    }
    const p = period(rows);
    if (p) {
      if (!span.start || p.start < span.start) span.start = p.start;
      if (!span.end || p.end > span.end) span.end = p.end;
    }
    const header = rows[h];
    const at = {
      price: column(header, "Avg Buying/Selling Price"),
      units: column(header, "Quantity"),
      gross: column(header, "Gross Amount"),
      fee: column(header, "Fees"),
      net: column(header, "Net Amount Paid/Received by the user(in"),
      tds: column(header, "TDS"),
    };
    if (Object.values(at).some((i) => i < 0)) {
      refusals.push({ code: "unsupported_layout", message: `The ${name} sheet is missing a column this import needs.` });
      return;
    }
    rows.slice(h + 1).forEach((row, i) => {
      const line = h + i + 2;
      if (text(row[0]).startsWith("*") || row.every((cell) => text(cell) === "")) return;
      const base = rowOf(row, header, line);
      if (base === null) return;
      if ("code" in base) {
        refusals.push(base);
        return;
      }
      const price = roundDecimal(text(row[at.price]), 6);
      const units = roundDecimal(text(row[at.units]), UNITS);
      const gross = roundDecimal(text(row[at.gross]), 6);
      const fee = roundDecimal(text(row[at.fee]) || "0", 6);
      const net = roundDecimal(text(row[at.net]), 6);
      const tds = roundDecimal(text(row[at.tds]) || "0", 6);
      if (!price || !units || !gross || !fee || !net || !tds) {
        refusals.push({ code: "unsupported_row", message: `${name} row ${line} has a figure that could not be read.` });
        return;
      }
      trades.push({ ...base, line: `${name} row ${line}`, price, units, gross, fee, net, tds });
    });
  };

  read("Spot Orders", SPOT_HEADER, (row, header, line) => {
    const pair = text(row[2]).toUpperCase();
    const baseCurrency = text(row[3]).toUpperCase();
    const coin = pair.slice(0, -3);
    if (baseCurrency !== "INR" || !pair.endsWith("INR") || !COIN_RE.test(coin)) {
      return { code: "unsupported_pair", message: `Spot Orders row ${line} trades ${pair || "an unknown pair"}: only INR markets are supported.` };
    }
    const tradeId = text(row[1]);
    if (!/^\d+$/.test(tradeId)) return { code: "unsupported_row", message: `Spot Orders row ${line} has no readable trade ID.` };
    const when = excelDateTime(row[header.indexOf("Trade Completion time")] ?? null, wb.date1904);
    const side = text(row[5]).toLowerCase();
    if (!when || (side !== "buy" && side !== "sell")) {
      return { code: "unsupported_row", message: `Spot Orders row ${line} has no readable date or side.` };
    }
    return { sheet: "spot", key: `coindcx:spot:${tradeId}`, coin, date: when.date, side };
  });

  read("Instant Orders", INSTANT_HEADER, (row, _header, line) => {
    const id = text(row[0]);
    const coin = text(row[1]).toUpperCase();
    const when = excelDateTime(row[2] ?? null, wb.date1904);
    const side = text(row[3]).toLowerCase();
    if (!/^[0-9a-f-]{8,}$/i.test(id) || !COIN_RE.test(coin) || !when || (side !== "buy" && side !== "sell")) {
      return { code: "unsupported_row", message: `Instant Orders row ${line} could not be read.` };
    }
    return { sheet: "instant", key: `coindcx:instant:${id.toLowerCase()}`, coin, date: when.date, side };
  });

  if (!span.start || !span.end) {
    refusals.push({ code: "unsupported_layout", message: "The report's period could not be read." });
  }
  if (refusals.length === 0 && trades.length === 0) {
    refusals.push({ code: "no_trades", message: "This report has no filled trades, so there is nothing to import." });
  }

  const seen = new Set<string>();
  const assets = new Map<string, NormalizedAsset>();
  const transactions: NormalizedTransaction[] = [];
  for (const t of trades) {
    if (seen.has(t.key)) {
      refusals.push({ code: "duplicate_trade", message: `${t.line} repeats a trade already in this file.` });
      continue;
    }
    seen.add(t.key);

    const units = scaledAt(t.units, UNITS);
    const price = scaledAt(t.price, 6);
    const gross = scaledAt(t.gross, 6);
    const fee = scaledAt(t.fee, 6);
    const net = scaledAt(t.net, 6);
    const tds = scaledAt(t.tds, 6);
    if (units <= 0n || gross <= 0n || fee < 0n || tds < 0n) {
      refusals.push({ code: "unsupported_row", message: `${t.line} has a zero or negative figure.` });
      continue;
    }
    if (price < MIN_PRICE_SCALED) {
      refusals.push({ code: "unsupported_coin", message: `${t.line}: ${t.coin} is priced below ₹0.0001, which cannot be valued yet.` });
      continue;
    }
    const expectedGross = scaledAt(multiplyDecimal(t.price, t.units, 6), 6);
    if (abs(expectedGross - gross) * 10_000n > gross * GROSS_TOLERANCE_BPS) {
      refusals.push({ code: "checks_failed", message: `${t.line}: price times quantity does not match the gross amount.` });
      continue;
    }
    const tolerance = PAISA * 10_000n;
    const netOk =
      t.side === "buy"
        ? abs(net - (gross + fee)) <= tolerance
        : abs(net - (gross - fee)) <= tolerance || abs(net - (gross - fee - tds)) <= tolerance;
    if (!netOk) {
      refusals.push({
        code: "checks_failed",
        message:
          t.side === "sell" && tds > 0n
            ? `${t.line}: the net amount matches neither gross minus fee nor gross minus fee and TDS.`
            : `${t.line}: the net amount is not the gross ${t.side === "buy" ? "plus" : "minus"} the fee.`,
      });
      continue;
    }

    const identityKey = `crypto:${t.coin}`;
    if (!assets.has(identityKey)) {
      assets.set(identityKey, {
        identity_key: identityKey,
        asset_class: "crypto",
        name: COIN_NAMES[t.coin] ?? t.coin,
        isin: null,
        ticker: t.coin,
        exchange: "COINDCX",
        currency: "INR",
        price_source: "coindcx",
      });
    }
    const money = (v: bigint) => formatScaled((v + (v >= 0n ? 5_000n : -5_000n)) / 10_000n, MONEY);
    const sell = t.side === "sell";
    const row = (over: Partial<NormalizedTransaction> & Pick<NormalizedTransaction, "txn_type" | "raw_type" | "amount" | "source_key">): NormalizedTransaction => ({
      identity_key: identityKey,
      account_ref: ACCOUNT,
      txn_date: t.date,
      description: t.sheet === "spot" ? "Spot" : "Instant",
      units: null,
      price: null,
      currency: "INR",
      amount_inr: over.amount,
      ...over,
    });
    transactions.push(
      row({
        txn_type: sell ? "sell" : "buy",
        raw_type: sell ? "SELL" : "BUY",
        units: sell ? `-${formatScaled(units, UNITS)}` : formatScaled(units, UNITS),
        price: t.price,
        amount: money(sell ? -gross : gross),
        source_key: t.key,
      }),
    );
    if (fee > 0n) {
      transactions.push(row({ txn_type: "fee", raw_type: "FEE", amount: money(fee), source_key: `${t.key}:fee` }));
    }
    if (tds > 0n) {
      transactions.push(row({ txn_type: "tax", raw_type: "TDS_TAX", amount: money(tds), source_key: `${t.key}:tds` }));
    }
  }

  if (refusals.length > 0 || !span.start || !span.end) return { import: null, schemes: [], refusals };
  const end = span.end < today ? span.end : today;
  const schemes: SchemeSummary[] = [...assets.values()].map((a) => ({
    identity_key: a.identity_key,
    name: a.name,
    isin: null,
    account_ref: ACCOUNT,
    closing_units: null,
  }));
  return {
    import: {
      source_kind: COINDCX_SOURCE,
      account_ref: ACCOUNT,
      period_start: span.start,
      period_end: end,
      assets: [...assets.values()],
      transactions,
      observations: [],
    },
    schemes,
    refusals: [],
  };
}
