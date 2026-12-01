import type { PdfItem } from "../contractNote.js";

type Cell = [center: number, str: string] | [center: number, str: string, left: true];
const W = 6;
export const line = (page: number, y: number, cells: Cell[]): PdfItem[] =>
  cells.map(([pos, str, left]) => {
    const width = str.length * W;
    return { page, y, width, str, x: left ? pos : pos - width / 2 };
  });

export interface ContractNoteOptions {
  wrap?: boolean;
  buy?: boolean;
  optionsCharge?: boolean;
  netRate?: string;
  netAmount?: string;
  grossDp?: string;
  extraCharge?: boolean;
  badTotal?: boolean;
  optionsOnly?: boolean;
}

const SUMMARY_X = [451, 538, 641, 751, 867, 974, 1059, 1162, 1272, 1384, 1502, 1578];
const summaryRow = (y: number, isin: string, name: string, nums: string[]) =>
  line(1, y, [[66, isin, true], [220, name, true], ...nums.map((n, i) => [SUMMARY_X[i], n] as Cell)]);

const chargeRow = (y: number, label: string, equity: string | null, options: string | null, net: string) =>
  line(2, y, [[46, label, true], ...(equity === null ? [] : [[728, equity] as Cell]), ...(options === null ? [] : [[838, options] as Cell]), [948, net]]);

const fill = (page: number, y: number, order: string, name: string, exch: string, side: string, qty: string, price: string, net: string, rate = price) =>
  line(page, y, [[112, order], [239, "09:15:42"], [347, "600000001"], [455, "09:15:42"], [604, name, true], [918, exch], [1000, side], [1090, qty], [1190, price], [1286, rate], [1520, net]]);

export function syntheticContractNote(o: ContractNoteOptions = {}): PdfItem[] {
  const items: PdfItem[] = [
    ...line(1, 904, [[43, "Unique Client Code", true], [182, "1234567890", true]]),
    ...line(1, 901, [[934, "Contract Note no.", true], [1294, "CN/26/0000000001", true]]),
    ...line(1, 867, [[954, "Trade Date", true], [1319, "12-01-2026", true]]),
  ];
  if (!o.optionsOnly) {
    items.push(
      ...line(1, 633, [[38, "EQUITY", true]]),
      ...summaryRow(439, "INE000A01011", "EXAMPLE STEEL", o.buy
        ? ["10", "100.00", "0.5000", "100.50", "1005.00", "0", "0.00", "0.00", "0.00", "0.00", "10", "-1005.00"]
        : ["0", "0.00", "0.00", "0.00", "0.00", "-10", "100.00", "0.5000", "99.50", "995.00", "-10", "995.00"]),
      ...line(1, 425, [[287, "LTD", true]]),
      ...summaryRow(391, "INF000B01012", "EXAMPLE ETF NIFTY", o.buy
        ? ["5", "200.00", "1.0000", "201.00", "1005.00", "0", "0.00", "0.00", "0.00", "0.00", "5", "-1005.00"]
        : ["0", "0.00", "0.00", "0.00", "0.00", "-5", "200.00", "1.0000", "199.00", "995.00", "-5", "995.00"]),
    );
  } else {
    items.push(...line(1, 633, [[38, "FUTURE & OPTIONS", true]]));
  }
  const opt = o.optionsCharge ? "-1.00" : null;
  const eq = (v: string) => (o.optionsOnly ? null : v);
  items.push(
    ...line(2, 909, [[838, "Future &"]]),
    ...line(2, 901, [[355, "Description"], [728, "Equity"], [948, "Net Total"]]),
    ...line(2, 893, [[838, "Options"]]),
    ...line(2, 865, [[46, "Settlement Number", true], [728, "2026008"]]),
    ...chargeRow(831, "Pay In / Pay Out Obligation (before Brokerage)", eq(o.buy ? "-2000.00" : "2000.00"), o.optionsOnly ? "0.00" : null, o.optionsOnly ? "0.00" : "2000.00"),
    ...chargeRow(797, "Taxable Value of Supply (Brokerage)", eq("-10.00"), opt, "-10.00"),
    ...chargeRow(763, "Exchange Transaction Charges", eq("-0.06"), null, "-0.06"),
    ...chargeRow(729, "CGST (9% on Brokerage, Exchange transaction charges, SEBI turnover fees and IPFT charges)", eq("0.00"), null, "0.00"),
    ...chargeRow(661, "IGST (18% on Brokerage, Exchange transaction charges, SEBI turnover fees and IPFT charges)", eq("-1.81"), null, "-1.81"),
    ...chargeRow(593, "Securities Transaction Tax", eq("-2.00"), null, "-2.00"),
    ...chargeRow(559, "SEBI Turnover Fees", eq("-0.01"), null, "-0.01"),
    ...(o.extraCharge ? chargeRow(540, "Mystery Levy", eq("-0.50"), null, "-0.50") : []),
    ...chargeRow(525, "Stamp Duty", eq("0.00"), null, "0.00"),
    ...chargeRow(491, "IPFT Charges", eq("0.00"), null, "0.00"),
    ...chargeRow(457, "Net Amount Receivable / Payable By Client", eq(o.netAmount ?? "1986.12"), null, o.netAmount ?? "1986.12"),
  );
  if (!o.optionsOnly && !o.buy) {
    items.push(
      ...line(3, 757, [[150, "SL. no."], [313, "Date"], [720, "Transaction description"], [1197, "Charges"], [1380, "IGST (18%)"], [1560, "Total amount"]]),
      ...line(3, 687, [[125, "1"], [300, "12-01-2026"], [745, "CDSL DP Charges"], [1200, "7.00"], [1380, "1.26"], [1560, "8.26"]]),
      ...line(3, 653, [[125, "2"], [300, "12-01-2026"], [745, "Groww DP Charges"], [1200, "33.00"], [1380, "5.94"], [1560, o.grossDp ?? "38.94"]]),
      ...line(3, 619, [[1440, "Total"], [1560, o.grossDp ? "47.21" : "47.20"]]),
    );
  }
  items.push(...line(4, 1105, [[51, "Annexure A", true]]));
  if (o.optionsOnly) {
    items.push(
      ...line(4, 1046, [[38, "FUTURE & OPTIONS", true]]),
      ...fill(4, 1000, "1200000012345678", "NIFTY 24250 PE", "NSE", "B", "65", "53.15", "-3454.75"),
      ...line(4, 960, [[46, "Net Total", true], [1520, "0.00"]]),
    );
    return items;
  }
  const side = o.buy ? "B" : "S";
  const sign = o.buy ? "" : "-";
  const amt = (v: string) => (o.buy ? `-${v}` : v);
  items.push(
    ...line(4, 1046, [[38, "EQUITY", true]]),
    ...line(5, 1104, [[112, "Order"], [240, "Order"], [347, "Trade"], [455, "Trade"]]),
    ...fill(5, 1030, "1300000000000001", "Example Steel Ltd", "NSE", side, `${sign}4`, "100.00", amt("400.00"), o.netRate),
    ...fill(5, 996, "1300000000000001", "Example Steel Ltd", "NSE", side, `${sign}6`, "100.00", amt("600.00")),
    ...line(5, 962, [[46, "Total", true], [642, "INE000A01011", true], [1090, `${sign}10`], [1520, amt(o.badTotal ? "1000.10" : "1000.00")]]),
    ...fill(5, 900, "1999990000000001", "Example Etf Nifty", "BSE", side, `${sign}5`, "200.00", amt("1000.00")),
    ...(o.wrap === false ? [] : line(5, 886, [[112, "123"]])),
    ...line(5, 850, [[46, "Total", true], [642, "INF000B01012", true], [1090, `${sign}5`], [1520, amt("1000.00")]]),
    ...line(5, 800, [[46, "Net Total", true], [1520, amt("2000.00")]]),
  );
  return items;
}

