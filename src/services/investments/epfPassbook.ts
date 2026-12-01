import { createHash } from "node:crypto";
import type {
  NormalizedImport,
  NormalizedTransaction,
  Refusal,
  SchemeSummary,
} from "./casNormalize.js";
import { toLines, type PdfItem } from "./contractNote.js";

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
const CLOSING_RE = /^Closing Balance as on (\d{2})\/(\d{2})\/(\d{4})$/;
const FY_RE = /Financial Year - (\d{4})-(\d{4})/;
const WAGE_MONTH_RE = /^[A-Z][a-z]{2}-\d{4}$/;
const MEMBER_ID_RE = /^[A-Z]{5}[A-Z0-9]{5,20}$/;

const TOTAL_LABELS: [RegExp, "contributions" | "transfers" | "withdrawals" | "interest"][] = [
  [/^Total Contributions for the year/, "contributions"],
  [/^Total Transfer-Ins/, "transfers"],
  [/^Total Withdrawals for the year/, "withdrawals"],
  [/^Interest credited for the year/, "interest"],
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
const isoFromClosing = (text: string) => {
  const m = CLOSING_RE.exec(text);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
};

const add = (a: Shares, b: Shares): Shares => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Shares, b: Shares): Shares => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const ZERO: Shares = [0n, 0n, 0n];
const sumOf = (rows: Row[], kind: Row["kind"]) => rows.filter((r) => r.kind === kind).reduce((s, r) => add(s, r.shares), ZERO);
const sameFunds = (a: Shares, b: Shares) => a[0] === b[0] && a[1] === b[1];

const titleCase = (text: string) =>
  text.toLowerCase().replace(/\b([a-z])/g, (c) => c.toUpperCase()).replace(/\s+/g, " ").trim();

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

export function normalizeEpfPassbook(items: PdfItem[]): EpfNormalized {
  if (items.some((item) => /taxable/i.test(item.str))) {
    return layout("it has a taxable contributions section");
  }

  const memberText = valueUnder(items, "MEMBER ID/NAME");
  const memberId = memberText?.split("/")[0].trim() ?? "";
  if (!MEMBER_ID_RE.test(memberId)) return layout("the member ID could not be read");
  const establishment = valueUnder(items, "ESTABLISHMENT ID/NAME")?.split("/").pop()?.trim() ?? "";

  const lines = toLines(items);
  let headerDate: string | null = null;
  let headerBalances: Shares | null = null;
  const sections: Section[] = [];
  let current: Section | null = null;

  for (let i = 0; i < lines.length; i++) {
    const texts = lines[i].items.map((item) => item.str);
    const fy = texts.map((t) => FY_RE.exec(t)).find(Boolean);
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
    const closingDate = texts.map(isoFromClosing).find(Boolean) ?? null;

    if (!current) {
      if (closingDate && !headerDate) {
        headerDate = closingDate;
        for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
          const values = lines[j].items.map((item) => item.str).filter((t) => MONEY_RE.test(t));
          if (values.length === 3) {
            headerBalances = values.map(paise) as Shares;
            break;
          }
        }
      }
      continue;
    }

    if (closingDate) {
      if (numbers.length !== 3) return layout("a closing balance row has an unexpected number of columns");
      current.closing = numbers as Shares;
      current.closingDate = closingDate;
      continue;
    }

    const total = TOTAL_LABELS.find(([re]) => texts.some((t) => re.test(t)));
    if (total) {
      if (numbers.length !== 3) return layout("a yearly total has an unexpected number of columns");
      current[total[1]] = numbers as Shares;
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
      texts[typeAt] === "DR" ? "withdrawal" : /^Cont\. for the Due-Month/.test(particulars) ? "contribution" : "transfer_in";
    current.rows.push({
      wageMonth: texts.find((t) => WAGE_MONTH_RE.test(t)) ?? null,
      date,
      kind,
      shares: kind === "withdrawal" ? (shares.map((v) => (v < 0n ? -v : v)) as Shares) : shares,
    });
  }

  if (!headerDate || !headerBalances) return layout("the current balances could not be read");
  // The header dates its balances at the end of the current financial year,
  // which can still be ahead; the balance is as of the day it was printed.
  const printedOn = isoFromRow(valueAfterLabel(items, "Printed On:")?.split(" ")[0] ?? "");
  const asOf = printedOn && printedOn < headerDate ? printedOn : headerDate;
  if (sections.length === 0) return layout("no financial year was found");

  let opening: Shares = ZERO;
  for (const s of sections) {
    if (!s.contributions || !s.transfers || !s.withdrawals || !s.interest || !s.closing || !s.closingDate) {
      return layout(`the totals for financial year ${s.fy} are incomplete`);
    }
    const contributed = sumOf(s.rows, "contribution");
    const transferred = sumOf(s.rows, "transfer_in");
    const withdrawn = sumOf(s.rows, "withdrawal");
    if (!sameFunds(contributed, s.contributions) || contributed[2] !== s.contributions[2]) {
      return check(`the monthly contributions for ${s.fy} do not match the year's total`);
    }
    if (!sameFunds(transferred, s.transfers)) return check(`the transfers in for ${s.fy} do not match the year's total`);
    if (!sameFunds(withdrawn, s.withdrawals)) return check(`the withdrawals for ${s.fy} do not match the year's total`);
    const expected = add(sub(add(add(opening, s.contributions), s.transfers), s.withdrawals), s.interest);
    if (!sameFunds(expected, s.closing)) {
      return check(
        opening === ZERO && s === sections[0]
          ? `${s.fy} closes on more than its rows, so the passbook likely starts with an opening balance, which is not supported yet`
          : `${s.fy} does not close on its opening balance plus the year's rows`,
      );
    }
    opening = s.closing;
  }
  if (!sameFunds(opening, headerBalances)) return check("the last closing balance differs from the balance in the header");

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
      push(`epf:${hash}:interest:${s.fy}:${column}`, {
        txn_date: s.closingDate!,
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
