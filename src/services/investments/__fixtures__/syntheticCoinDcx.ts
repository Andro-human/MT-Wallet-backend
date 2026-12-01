import type { Cell, Workbook } from "../xlsx.js";

/** A made-up CoinDCX Trade Report laid out like the real one, as parsed sheets. */

export const SPOT_COLUMNS = [
  "Order ID",
  "Trade ID",
  "Crypto Pair",
  "Base currency",
  "Trade Completion time",
  "Side (Buy/Sell)",
  "Avg Buying/Selling Price(in base currency)",
  "Quantity",
  "Gross Amount Paid/Received by the user(in base currency)",
  "Fees(in base currency)",
  "Net Amount Paid/Received by the user(in base currency)",
  "*Net Amount Paid/Received by the user (in INR)",
  "**TDS(in base currency)",
  "**TDS (in INR)",
];

export const INSTANT_COLUMNS = [
  "Transaction ID",
  "Crypto",
  "Transaction time",
  "Side (Buy/Sell)",
  "Avg Buying/Selling Price(in INR)",
  "Quantity",
  "Gross Amount Paid/Received by the user(in INR)",
  "Fees(in INR)",
  "Net Amount Paid/Received by the user(in INR)",
  "**TDS(in INR)",
];

/** Excel serial for a wall-clock IST date-time. */
export const serial = (iso: string) => String((Date.parse(`${iso}Z`) - Date.UTC(1899, 11, 30)) / 86_400_000);

export interface SpotRow {
  order?: string;
  trade: string;
  pair?: string;
  base?: string;
  at: string;
  side?: string;
  price: string;
  qty: string;
  gross: string;
  fee: string;
  net: string;
  tds?: string;
}

export const spotRow = (r: SpotRow): Cell[] => [
  r.order ?? "900000001",
  r.trade,
  r.pair ?? "BTCINR",
  r.base ?? "INR",
  serial(r.at),
  r.side ?? "buy",
  r.price,
  r.qty,
  r.gross,
  r.fee,
  r.net,
  r.net,
  r.tds ?? null,
  r.tds ?? null,
];

export const instantRow = (r: { id: string; coin: string; at: string; side?: string; price: string; qty: string; gross: string; fee: string; net: string }): Cell[] => [
  r.id,
  r.coin,
  serial(r.at),
  r.side ?? "Buy",
  r.price,
  r.qty,
  r.gross,
  r.fee,
  r.net,
  null,
];

const notes = (period: string): Cell[][] => [
  [period, null, null, "Coin", "DCX"],
  ["Please note - "],
  [],
  ["For calculating net amount, fees is added to Gross amount in a Buy order and subtracted in a sell order."],
  [],
];

export function coinDcxWorkbook(o: {
  period?: string;
  spot?: Cell[][];
  instant?: Cell[][] | null;
  footnote?: boolean;
}): Workbook {
  const period = o.period ?? "1-Apr-2025 to 31-Mar-2026";
  const sheets: Workbook["sheets"] = [
    {
      name: "CoinDCX Trade Report",
      rows: [[], [null, "Coin", "DCX"], [null, "NAME"], [null, "Example Person"], [null, "EMAIL ID"], [null, "person@example.com"]],
    },
  ];
  if (o.instant) sheets.push({ name: "Instant Orders", rows: [...notes(period), INSTANT_COLUMNS, ...o.instant] });
  sheets.push({
    name: "Spot Orders",
    rows: [...notes(period), SPOT_COLUMNS, ...(o.spot ?? []), ...(o.footnote ? [["*Values are indicative"]] : [])],
  });
  return { sheets, date1904: false };
}

/** Two BTC fills of one order, an ETH buy, and an instant SOL buy. */
export const standardTrades = () => ({
  spot: [
    spotRow({ order: "900000001", trade: "100000001", at: "2025-06-10T10:15:00", price: "5000000", qty: "0.001", gross: "5000", fee: "25", net: "5025" }),
    spotRow({ order: "900000001", trade: "100000002", at: "2025-06-10T10:15:02", price: "5000000", qty: "0.0005", gross: "2500", fee: "12.5", net: "2512.5" }),
    spotRow({ order: "900000002", trade: "100000003", pair: "ETHINR", at: "2025-09-01T23:59:59", price: "200000", qty: "0.01", gross: "2000", fee: "10", net: "2010" }),
  ],
  instant: [
    instantRow({ id: "ab12cd34-0000-4000-8000-000000000001", coin: "SOL", at: "2025-12-05T08:00:00", price: "10000", qty: "0.1", gross: "1000", fee: "5", net: "1005" }),
  ],
});
