import type { PdfItem } from "../contractNote.js";

/** A made-up EPFO passbook laid out like the real one: left x positions, lines top to bottom. */

export const SYNTHETIC_MEMBER_ID = "XXABC00000000000000001";

const fmt = (n: number) => n.toLocaleString("en-IN");

type Cells = [number, string][];
export type PassbookLine = { page: number; cells: Cells };

const header = (page: number, cells: Cells): PassbookLine => ({ page, cells });

export const monthRow = (
  wageMonth: string,
  date: string,
  shares: [number, number, number],
  particulars = "Cont. for the Due-Month 000000",
  type: "CR" | "DR" = "CR",
): Cells => [
  [37, wageMonth],
  [87, date],
  [149, type],
  [177, particulars],
  [338, fmt(15000)],
  [404, "0"],
  [445, fmt(shares[0])],
  [499, fmt(shares[1])],
  [562, fmt(shares[2])],
];

export interface YearSpec {
  fy: string;
  rows: Cells[];
  contributions: [number, number, number];
  transfers?: [number, number, number];
  withdrawals?: [number, number, number];
  interest: [number, number, number];
  closing: [number, number, number];
  closingDate: string;
}

export interface PassbookSpec {
  memberId?: string;
  establishment?: string;
  /** Null leaves the "Printed On:" label out. */
  printedOn?: string | null;
  headerDate?: string;
  headerBalances: [number, number, number];
  years: YearSpec[];
  extraLines?: PassbookLine[];
}

const totals = (label: string, v: [number, number, number]): Cells => [
  [32, label],
  [439, fmt(v[0])],
  [493, fmt(v[1])],
  [559, fmt(v[2])],
];

export function passbookLines(spec: PassbookSpec): PassbookLine[] {
  const lines: PassbookLine[] = [
    header(1, [[190, "Employees' Provident Fund Organisation"]]),
    header(
      1,
      spec.printedOn === null
        ? [[106, "/ Member Passbook"]]
        : [[106, "/ Member Passbook"], [457, "Printed On:"], [499, `${spec.printedOn ?? "09-11-2026"} 10:00:00`]],
    ),
    header(1, [[26, "ESTABLISHMENT ID/NAME"], [165, "MEMBER ID/NAME"], [304, "DATE OF BIRTH"], [444, "UAN"]]),
    header(1, [[26, spec.establishment ?? "EXAMPLE SOFTWARE PRIVATE LIMITED"], [165, spec.memberId ?? SYNTHETIC_MEMBER_ID], [304, "01-01-1990"], [444, "100000000001"]]),
    header(1, [[38, `Closing Balance as on ${spec.headerDate ?? "31/03/2027"}`], [497, "All amounts in ₹ (INR)"]]),
    header(1, [[38, "EMPLOYEE BALANCE"], [215, "EMPLOYER BALANCE"], [392, "PENSION BALANCE"]]),
    header(1, [[38, fmt(spec.headerBalances[0])], [215, fmt(spec.headerBalances[1])], [392, fmt(spec.headerBalances[2])]]),
  ];
  for (const y of spec.years) {
    lines.push(header(1, [[173, `/ EPF Passbook [ Financial Year - ${y.fy} ]`]]));
    lines.push(header(1, [[146, "TYPE"], [422, "EMPLOYEE"], [476, "EMPLOYER"], [530, "PENSION"]]));
    for (const row of y.rows) lines.push({ page: 1, cells: row });
    const year = y.fy.slice(5);
    lines.push({ page: 1, cells: totals(`Total Contributions for the year [ ${year} ]`, y.contributions) });
    lines.push({ page: 1, cells: totals(`Total Transfer-Ins/VDRs for the year [ ${year} ]`, y.transfers ?? [0, 0, 0]) });
    lines.push({ page: 1, cells: totals(`Total Withdrawals for the year [ ${year} ]`, y.withdrawals ?? [0, 0, 0]) });
    lines.push({ page: 1, cells: totals(`Interest credited for the year [ ${year} ]`, y.interest) });
    lines.push({ page: 1, cells: totals(`Closing Balance as on ${y.closingDate}`, y.closing) });
  }
  lines.push(...(spec.extraLines ?? []));
  lines.push(header(1, [[26, spec.memberId ?? SYNTHETIC_MEMBER_ID], [538, "Page 1 of 1"]]));
  return lines;
}

export function toItems(lines: PassbookLine[]): PdfItem[] {
  return lines.flatMap((line, i) =>
    line.cells.map(([x, str]) => ({ page: line.page, x, y: 800 - i * 16, width: str.length * 5, str })),
  );
}

/** Two years: Jul-Mar with interest, then Apr-Jun of the current year with none yet. */
export function syntheticPassbookSpec(): PassbookSpec {
  const first = [
    monthRow("Jul-2025", "14-08-2025", [1800, 550, 1250]),
    monthRow("Aug-2025", "15-09-2025", [1800, 550, 1250]),
    monthRow("Sep-2025", "15-10-2025", [1800, 550, 1250]),
  ];
  const second = [
    monthRow("Apr-2026", "15-05-2026", [2000, 600, 1250]),
    monthRow("May-2026", "15-06-2026", [2000, 600, 1250]),
  ];
  return {
    headerBalances: [9900, 3000, 6250],
    years: [
      {
        fy: "2025-2026",
        rows: first,
        contributions: [5400, 1650, 3750],
        interest: [500, 150, 0],
        closing: [5900, 1800, 3750],
        closingDate: "31/03/2026",
      },
      {
        fy: "2026-2027",
        rows: second,
        contributions: [4000, 1200, 2500],
        interest: [0, 0, 0],
        closing: [9900, 3000, 6250],
        closingDate: "31/03/2027",
      },
    ],
  };
}

export const syntheticPassbook = (spec: PassbookSpec = syntheticPassbookSpec()) => toItems(passbookLines(spec));
