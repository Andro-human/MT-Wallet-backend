import { createHash } from "node:crypto";
import type {
  NormalizedImport,
  NormalizedTransaction,
  Refusal,
  SchemeSummary,
} from "./casNormalize.js";
import type { ExistingLedgerRow } from "./importPlan.js";
import type { PdfItem } from "./contractNote.js";

/**
 * The EPFO member passbook (one PDF per member ID). Each financial year has
 * monthly CR rows (wage month, credit date, wages, then employee, employer and
 * pension shares) and a totals block; the header states today's balances.
 * Every year is reconciled against its printed totals and closing balance, and
 * the last closing balance against the header, or the file is refused.
 * Member ID, UAN and establishment never reach logs or refusal messages.
 */

export const EPF_SOURCE = "epf_passbook";

/** Matches PENSION_RAW_TYPE in the frontend's investmentMath. */
const COLUMNS = ["employee", "employer", "pension"] as const;
type Column = (typeof COLUMNS)[number];
type Shares = [bigint, bigint, bigint];

interface Row {
  wageMonth: string | null;
  date: string;
  kind: "contribution" | "transfer_in" | "withdrawal";
  shares: Shares;
}

interface Section {
  fy: string;
  rows: Row[];
  contributions: Shares | null;
  transfers: Shares | null;
  withdrawals: Shares | null;
  interest: Shares | null;
  closing: Shares | null;
  closingDate: string | null;
}

export interface EpfNormalized {
  import: NormalizedImport | null;
  schemes: SchemeSummary[];
  refusals: Refusal[];
}

const MONEY_RE = /^-?[\d,]+(?:\.\d{1,2})?$/;
const ROW_DATE_RE = /^(\d{2})-(\d{2})-(\d{4})$/;
const CLOSING_RE = /Closing Balance as on\s*(\d{2})\/(\d{2})\/(\d{4})/i;
const FY_RE = /Financial Year\s*-\s*(\d{4})\s*-\s*(\d{4})/i;
const CONTRIBUTION_RE = /cont\.?\s*for\s*(?:the\s*)?due[\s-]*month/i;
const ESTABLISHMENT_ID_RE = /^[A-Z]{5}\d{5,}$/;
/** pdfjs places cells of one printed row a fraction of a point apart. */
const LINE_TOLERANCE = 2;
const WAGE_MONTH_RE = /^[A-Z][a-z]{2}-\d{4}$/;
const MEMBER_ID_RE = /^[A-Z]{5}[A-Z0-9]{5,20}$/;

const TOTAL_LABELS: [RegExp, "contributions" | "transfers" | "withdrawals" | "interest"][] = [
  [/Total Contributions for the year/i, "contributions"],
  [/Total Transfer-Ins/i, "transfers"],
  [/Total Withdrawals for the year/i, "withdrawals"],
  [/Interest credited for the year/i, "interest"],
];

const fail = (code: string, message: string): EpfNormalized => ({ import: null, schemes: [], refusals: [{ code, message }] });
const layout = (what: string) =>
  fail("unsupported_layout", `This EPF passbook's layout is not supported yet (${what}). Nothing was imported.`);
const check = (what: string) => fail("checks_failed", `This EPF passbook does not add up: ${what}. Nothing was imported.`);

function paise(text: string): bigint {
  const [whole, frac = ""] = text.replace(/,/g, "").replace(/^-/, "").split(".");
  const value = BigInt(whole || "0") * 100n + BigInt((frac + "00").slice(0, 2));
  return text.startsWith("-") ? -value : value;
}

const rupees = (p: bigint) => {
  const abs = p < 0n ? -p : p;
  const text = `${abs / 100n}.${(abs % 100n).toString().padStart(2, "0")}`.replace(/\.00$/, "");
  return p < 0n ? `-${text}` : text;
};

const isoFromRow = (text: string) => {
  const m = ROW_DATE_RE.exec(text);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
};
const isoFromClosing = (text: string): string | null => {
  const m = CLOSING_RE.exec(text);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
};

const add = (a: Shares, b: Shares): Shares => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Shares, b: Shares): Shares => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const ZERO: Shares = [0n, 0n, 0n];
const sumOf = (rows: Row[], kind: Row["kind"]) => rows.filter((r) => r.kind === kind).reduce((s, r) => add(s, r.shares), ZERO);
const same = (a: Shares, b: Shares) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
const magnitude = (v: Shares): Shares => v.map((x) => (x < 0n ? -x : x)) as Shares;

const titleCase = (text: string) =>
  text.toLowerCase().replace(/\b([a-z])/g, (c) => c.toUpperCase()).replace(/\s+/g, " ").trim();

interface PassbookLine {
  texts: string[];
  joined: string;
}

/** Items within LINE_TOLERANCE of a line's first item belong to that line, read left to right. */
function groupLines(items: PdfItem[]): PassbookLine[] {
  const sorted = [...items].sort((a, b) => a.page - b.page || b.y - a.y || a.x - b.x);
  const lines: { page: number; y: number; items: PdfItem[] }[] = [];
  for (const item of sorted) {
    const last = lines[lines.length - 1];
    if (last && last.page === item.page && last.y - item.y <= LINE_TOLERANCE) last.items.push(item);
    else lines.push({ page: item.page, y: item.y, items: [item] });
  }
  return lines.map((line) => {
    const texts = line.items.sort((a, b) => a.x - b.x).map((item) => item.str);
    return { texts, joined: texts.join(" ") };
  });
}

export function isEpfPassbook(items: PdfItem[]): boolean {
  const first = items.filter((item) => item.page === 1).map((item) => item.str);
  return first.includes("ESTABLISHMENT ID/NAME") && first.some((s) => s.includes("EPF Passbook"));
}

/** The value printed under a header label on page 1: the nearest item below it in the same column. */
function valueUnder(items: PdfItem[], label: string): string | null {
  const head = items.find((item) => item.page === 1 && item.str === label);
  if (!head) return null;
  const below = items
    .filter((item) => item.page === 1 && item.y < head.y && head.y - item.y <= 30 && Math.abs(item.x - head.x) <= 15)
    .sort((a, b) => b.y - a.y);
  return below[0]?.str ?? null;
}

/** The item right of a label on the same line, e.g. the date after "Printed On:". */
function valueAfterLabel(items: PdfItem[], label: string): string | null {
  const head = items.find((item) => item.str === label);
  if (!head) return null;
  const right = items
    .filter((item) => item.page === head.page && Math.abs(item.y - head.y) <= 2 && item.x > head.x)
    .sort((a, b) => a.x - b.x);
  return right[0]?.str ?? null;
}

/** `today` (yyyy-MM-dd) dates the balance when the passbook's print date cannot be read. */
export function normalizeEpfPassbook(items: PdfItem[], today: string): EpfNormalized {
  if (items.some((item) => /taxable/i.test(item.str))) {
    return layout("it has a taxable contributions section");
  }

  const memberText = valueUnder(items, "MEMBER ID/NAME");
  const memberId = memberText?.split("/")[0].trim() ?? "";
  if (!MEMBER_ID_RE.test(memberId)) return layout("the member ID could not be read");
  const establishment =
    (valueUnder(items, "ESTABLISHMENT ID/NAME") ?? "")
      .split("/")
      .map((part) => part.trim())
      .filter((part) => part && !ESTABLISHMENT_ID_RE.test(part))
      .pop() ?? "";

  const lines = groupLines(items);
  let headerDate: string | null = null;
  let headerBalances: Shares | null = null;
  const sections: Section[] = [];
  let current: Section | null = null;

  for (let i = 0; i < lines.length; i++) {
    const { texts, joined } = lines[i];
    const fy = FY_RE.exec(joined);
    if (fy) {
      current = {
        fy: `${fy[1]}-${fy[2]}`,
        rows: [],
        contributions: null,
        transfers: null,
        withdrawals: null,
        interest: null,
        closing: null,
        closingDate: null,
      };
      sections.push(current);
      continue;
    }

    const numbers = texts.filter((t) => MONEY_RE.test(t)).map(paise);
    const closingDate = isoFromClosing(joined);

    if (!current) {
      if (closingDate && !headerDate) {
        headerDate = closingDate;
        for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
          const values = lines[j].texts.filter((t) => MONEY_RE.test(t));
          if (values.length === 3) {
            headerBalances = values.map(paise) as Shares;
            break;
          }
        }
      }
      continue;
    }

    // A year printed as its own item ("[ 2026 ]" split apart) reads as a number, so a total is its last three.
    if (closingDate) {
      if (numbers.length < 3) return layout("a closing balance row has too few columns");
      current.closing = numbers.slice(-3) as Shares;
      current.closingDate = closingDate;
      continue;
    }

    const total = TOTAL_LABELS.find(([re]) => re.test(joined));
    if (total) {
      if (numbers.length < 3) return layout("a yearly total has too few columns");
      const values = numbers.slice(-3) as Shares;
      current[total[1]] = total[1] === "withdrawals" ? magnitude(values) : values;
      continue;
    }

    const typeAt = texts.findIndex((t) => t === "CR" || t === "DR");
    const date = texts.map(isoFromRow).find(Boolean);
    if (typeAt < 0 || !date) {
      if (numbers.length > 0 && !texts.some((t) => /^Page \d+ of \d+$/.test(t))) {
        return layout("a row could not be recognised");
      }
      continue;
    }
    if (numbers.length < 3) return layout("a passbook row has too few columns");
    const particulars = texts.slice(typeAt + 1).filter((t) => !MONEY_RE.test(t)).join(" ");
    const shares = numbers.slice(-3) as Shares;
    const kind: Row["kind"] =
      texts[typeAt] === "DR" ? "withdrawal" : CONTRIBUTION_RE.test(particulars) ? "contribution" : "transfer_in";
    current.rows.push({
      wageMonth: texts.find((t) => WAGE_MONTH_RE.test(t)) ?? null,
      date,
      kind,
      shares: kind === "withdrawal" ? magnitude(shares) : shares,
    });
  }

  if (!headerDate || !headerBalances) return layout("the current balances could not be read");
  // The header dates its balances at the end of the current financial year,
  // which can still be ahead; the balance is as of the day it was printed.
  const printedOn = isoFromRow(valueAfterLabel(items, "Printed On:")?.split(" ")[0] ?? "") ?? today;
  const asOf = printedOn < headerDate ? printedOn : headerDate;
  if (sections.length === 0) return layout("no financial year was found");

  let opening: Shares = ZERO;
  for (const s of sections) {
    if (!s.contributions || !s.transfers || !s.withdrawals || !s.interest || !s.closing || !s.closingDate) {
      return layout(`the totals for financial year ${s.fy} are incomplete`);
    }
    const contributed = sumOf(s.rows, "contribution");
    const transferred = sumOf(s.rows, "transfer_in");
    const withdrawn = sumOf(s.rows, "withdrawal");
    if (!same(contributed, s.contributions)) {
      return check(`the monthly contributions for ${s.fy} do not match the year's total`);
    }
    if (!same(transferred, s.transfers)) return check(`the transfers in for ${s.fy} do not match the year's total`);
    if (!same(withdrawn, s.withdrawals)) return check(`the withdrawals for ${s.fy} do not match the year's total`);
    const expected = add(sub(add(add(opening, s.contributions), s.transfers), s.withdrawals), s.interest);
    if (!same(expected, s.closing)) {
      return check(
        s === sections[0]
          ? `${s.fy} does not close on its own rows; a passbook that starts with an opening balance is not supported yet`
          : `${s.fy} does not close on its opening balance plus the year's rows`,
      );
    }
    opening = s.closing;
  }
  if (!same(opening, headerBalances)) return check("the last closing balance differs from the balance in the header");

  const hash = createHash("sha256").update(memberId).digest("hex").slice(0, 16);
  const identityKey = `epf:${hash}`;
  const transactions: NormalizedTransaction[] = [];
  const seen = new Map<string, number>();
  const push = (key: string, txn: Omit<NormalizedTransaction, "source_key" | "identity_key" | "account_ref" | "units" | "price" | "currency" | "amount_inr">) => {
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    transactions.push({
      ...txn,
      identity_key: identityKey,
      account_ref: "",
      units: null,
      price: null,
      currency: "INR",
      amount_inr: txn.amount,
      source_key: n === 1 ? key : `${key}:${n}`,
    });
  };

  for (const s of sections) {
    for (const row of s.rows) {
      COLUMNS.forEach((column: Column, c) => {
        const amount = row.shares[c];
        if (amount === 0n) return;
        const signed = row.kind === "withdrawal" ? -amount : amount;
        push(`epf:${hash}:${row.kind}:${row.wageMonth ?? ""}:${row.date}:${column}:${rupees(amount)}`, {
          txn_date: row.date,
          txn_type: row.kind,
          raw_type: column,
          description:
            row.kind === "contribution" && row.wageMonth
              ? `Contribution for ${row.wageMonth}`
              : row.kind === "transfer_in"
                ? "Transfer in"
                : "Withdrawal",
          amount: rupees(signed),
        });
      });
    }
    COLUMNS.forEach((column, c) => {
      const amount = s.interest![c];
      if (amount === 0n || column === "pension") return;
      push(`epf:${hash}:interest:${s.fy}:${column}:${rupees(amount)}`, {
        txn_date: s.closingDate! < asOf ? s.closingDate! : asOf,
        txn_type: "interest",
        raw_type: column,
        description: `Interest for ${s.fy}`,
        amount: rupees(amount),
      });
    });
  }

  const name = establishment ? `EPF · ${titleCase(establishment)}` : "EPF";
  const periodStart = `${sections[0].fy.slice(0, 4)}-04-01`;
  return {
    import: {
      source_kind: EPF_SOURCE,
      account_ref: null,
      period_start: periodStart,
      period_end: asOf,
      replace_from: periodStart,
      assets: [{ identity_key: identityKey, asset_class: "epf", name, isin: null, currency: "INR" }],
      transactions,
      observations: [
        {
          identity_key: identityKey,
          account_ref: "",
          as_of: asOf,
          opening_units: null,
          units: null,
          value: rupees(headerBalances[0] + headerBalances[1]),
        },
      ],
    },
    schemes: [{ identity_key: identityKey, name, isin: null, account_ref: "", closing_units: null }],
    refusals: [],
  };
}

/**
 * A passbook is the whole record for its member ID across the dates it
 * covers, so a commit replaces the stored rows in that span (EPFO revises
 * interest and corrects contributions after the fact). A passbook older than
 * one already stored is refused, since it would undo the newer figures.
 */
export function checkAgainstStoredPassbook(
  normalized: NormalizedImport,
  existing: ExistingLedgerRow[],
): { refusals: Refusal[]; notes: Refusal[] } {
  if (normalized.source_kind !== EPF_SOURCE || !normalized.replace_from) return { refusals: [], notes: [] };
  const identities = new Set(normalized.assets.map((asset) => asset.identity_key));
  const stored = existing.filter((row) => identities.has(row.identity_key) && row.source_kind === EPF_SOURCE);
  if (stored.some((row) => row.txn_date > normalized.period_end)) {
    return {
      refusals: [
        {
          code: "older_passbook",
          message: "A newer passbook for this member ID is already imported, and this one would undo its figures. Nothing was imported.",
        },
      ],
      notes: [],
    };
  }
  const incoming = new Set(normalized.transactions.map((t) => t.source_key));
  const from = normalized.replace_from;
  const dropped = stored.filter((row) => row.txn_date >= from && !incoming.has(row.source_key)).length;
  return {
    refusals: [],
    notes:
      dropped > 0
        ? [
            {
              code: "replaces_rows",
              message: `${dropped} stored row${dropped === 1 ? "" : "s"} for this member ID differ from this passbook and will be replaced by its figures.`,
            },
          ]
        : [],
  };
}
