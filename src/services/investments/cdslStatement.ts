import { createHmac } from "node:crypto";
import type { Refusal } from "./casNormalize.js";
import { toLines, type PdfItem } from "./contractNote.js";
import { fromScaled, toScaled, withinTolerance } from "./units.js";

/**
 * CDSL's monthly consolidated statement, kept beside the ledger as a units
 * cross-check. It never writes ledger rows: it lists units moved and held, but
 * no amounts. Every refusal uses a fixed message; statement text is never
 * quoted, logged or thrown.
 */

export interface ParsedCdsl {
  file_type?: string;
  statement_period?: { from?: string; to?: string };
  accounts?: {
    type?: string;
    dp_id?: string;
    client_id?: string;
    owners?: { name?: string; PAN?: string }[];
    mutual_funds?: { name?: string; isin?: string; balance?: string | number }[];
    equities?: { name?: string; isin?: string; num_shares?: string | number }[];
  }[];
  parse_warnings?: unknown[];
}

export interface CdslHolding {
  account_ref: string;
  isin: string;
  name: string;
  security_type: "mutual_fund" | "equity";
  units: string;
}

/**
 * What a movement is, read from its description, which is never stored. Only
 * trades are ever costed: anything else (a bonus, a transfer, a pledge, an IPO
 * allotment) moves units without the owner paying or receiving money.
 * `redemption` is dated the day it was priced; `early_payin` (units delivered
 * to the broker's clearing account for a sale) the business day after.
 */
export type MovementKind = "settlement_credit" | "redemption" | "early_payin" | "other";

export interface CdslMovement {
  account_ref: string;
  isin: string;
  row_ordinal: number;
  txn_date: string;
  /** Credits positive, debits negative. */
  units: string;
  closing_units: string;
  kind: MovementKind;
}

export interface CdslStatement {
  period_start: string;
  period_end: string;
  accounts: { account_ref: string; label: string }[];
  holdings: CdslHolding[];
  movements: CdslMovement[];
}

const ISIN_RE = /^IN[A-Z0-9]{10}$/;
const DATE_RE = /^(\d{2})-(\d{2})-(\d{4})$/;
const NUMBER_RE = /^\d[\d,]*(?:\.\d+)?$/;
const BO_ID_RE = /^\d{16}$/;
const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

const refuse = (code: string, message: string) => ({ statement: null, refusals: [{ code, message }] });

function periodDate(text: string | undefined): string | null {
  const m = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec((text ?? "").trim());
  const month = m ? MONTHS[m[2].toLowerCase()] : undefined;
  return m && month ? `${m[3]}-${month}-${m[1]}` : null;
}

const digits = (s: string | undefined) => (s ?? "").replace(/\D/g, "");
const decimal = (v: string | number | undefined) => {
  const text = String(v ?? "").trim().replace(/,/g, "");
  return NUMBER_RE.test(text) ? fromScaled(toScaled(text)) : null;
};

/** A stable, non-reversible reference for a demat account: the BO ID is guessable, so it is keyed. */
export function accountRef(boId: string, secret: string): string {
  return createHmac("sha256", secret).update(`cdsl:${boId}`).digest("hex").slice(0, 24);
}

interface Columns {
  security: number;
  date: number;
  credit: number;
  debit: number;
  closing: number;
  duty: number;
}

type RawRow = {
  boId: string;
  isin: string;
  date: string;
  opening: bigint | null;
  credit: bigint;
  debit: bigint;
  closing: bigint;
  page: number;
  y: number;
  text: string[];
};

const NO_TRANSACTIONS_RE = /\bNo Transaction during the period\b/i;

/** Description lines sit above and below their row; a line belongs to the nearest row on its page within this distance. */
const DESCRIPTION_REACH = 30;

export function movementKind(units: bigint, text: string[]): MovementKind {
  const joined = text.join(" ");
  if (units > 0n) {
    if (/\b(BSECH|NSCCL|ICCL)-CR\b/.test(joined) && /\bSETT\b/.test(joined)) return "settlement_credit";
    if (/\bON-CR\b/.test(joined) && /\bSET:\d/.test(joined)) return "settlement_credit";
  } else if (units < 0n) {
    if (/\bEP-DR\b/.test(joined) && /\bCtBo:\d/.test(joined)) return "early_payin";
    if (text.some((t) => /^CM:/.test(t)) || /\b(NSE|BSE)DR\b/.test(joined)) return "redemption";
  }
  return "other";
}

/**
 * Rows of every "statement of transactions" section, by right edge against the header's columns.
 * Null when the layout is not the one this reads: a section without its column header, or a
 * column header outside any section. Either would otherwise read as a month with no movements.
 * A section that says it has no transactions (an idle demat account) is empty, not headerless.
 */
function readMovements(items: PdfItem[]): RawRow[] | null {
  const rows: RawRow[] = [];
  const loose: { page: number; y: number; text: string[] }[] = [];
  let boId: string | null = null;
  let inSection = false;
  let saysEmpty = false;
  let cols: Columns | null = null;
  let isin: string | null = null;
  const closeSection = () => {
    const headerless = inSection && !cols && !saysEmpty;
    inSection = false;
    return headerless;
  };
  for (const line of toLines(items)) {
    const texts = line.items.map((i) => i.str);
    const joined = texts.join(" ");
    if (/\bBO ID\b/.test(joined)) {
      const id = texts.find((t) => BO_ID_RE.test(t));
      if (id) boId = id;
    }
    if (joined.includes("STATEMENT OF TRANSACTIONS FOR THE PERIOD")) {
      if (closeSection()) return null;
      inSection = true;
      saysEmpty = false;
      cols = null;
      isin = null;
      continue;
    }
    if (joined.includes("HOLDING STATEMENT AS ON")) {
      if (closeSection()) return null;
      continue;
    }
    const at = (label: string) => line.items.find((i) => i.str === label)?.x;
    const [date, op, credit, debit, closing, duty] = [at("Date"), at("Op. Bal"), at("Credit"), at("Debit"), at("Cl. Bal"), at("Duty")];
    const isHeader = date !== undefined && op !== undefined && credit !== undefined && debit !== undefined && closing !== undefined && duty !== undefined;
    if (!inSection) {
      if (isHeader) return null;
      continue;
    }
    if (!cols && NO_TRANSACTIONS_RE.test(joined)) {
      saysEmpty = true;
      continue;
    }
    if (isHeader) {
      if (saysEmpty) return null;
      cols = { security: at("Security") ?? date - 185, date, credit, debit, closing, duty };
      continue;
    }
    if (!cols) continue;
    const inDescription = (x: number, before: number) => x > cols!.security + 60 && x < before;
    const dateItem = line.items.find((i) => DATE_RE.test(i.str) && Math.abs(i.x - cols!.date) < 40);
    if (!dateItem) {
      const text = line.items.filter((i) => inDescription(i.x, cols!.date - 15)).map((i) => i.str);
      if (text.length > 0) loose.push({ page: line.items[0].page, y: line.items[0].y, text });
      continue;
    }
    if (!boId) return null;
    const isinItem = line.items.find((i) => ISIN_RE.test(i.str) && i.x < dateItem.x);
    if (isinItem) isin = isinItem.str;
    if (!isin) return null;
    const row: RawRow = {
      boId,
      isin,
      date: "",
      opening: null,
      credit: 0n,
      debit: 0n,
      closing: -1n,
      page: dateItem.page,
      y: dateItem.y,
      text: line.items.filter((i) => inDescription(i.x, dateItem.x - 2)).map((i) => i.str),
    };
    const [, dd, mm, yyyy] = DATE_RE.exec(dateItem.str)!;
    row.date = `${yyyy}-${mm}-${dd}`;
    for (const item of line.items) {
      if (item === dateItem || item.x <= dateItem.x) continue;
      const right = item.x + item.width;
      const value = item.str === "--" ? 0n : NUMBER_RE.test(item.str) ? toScaled(item.str) : null;
      if (value === null) continue;
      if (right < cols.credit) row.opening = value;
      else if (right < cols.debit) row.credit = value;
      else if (right < cols.closing) row.debit = value;
      else if (right < cols.duty) row.closing = value;
    }
    if (row.closing < 0n) return null;
    rows.push(row);
  }
  for (const l of loose) {
    let nearest: RawRow | null = null;
    for (const r of rows) {
      if (r.page === l.page && (!nearest || Math.abs(r.y - l.y) < Math.abs(nearest.y - l.y))) nearest = r;
    }
    if (nearest && Math.abs(nearest.y - l.y) <= DESCRIPTION_REACH) nearest.text.push(...l.text);
  }
  return closeSection() ? null : rows;
}

/**
 * The statement's holdings and movements, refused unless each security's
 * opening plus movements equals its closing, and that closing equals the
 * holdings list. With `ownerPan`, every account owner must carry it.
 */
export function normalizeCdsl(
  parsed: ParsedCdsl,
  items: PdfItem[],
  secret: string,
  ownerPan?: string,
): { statement: CdslStatement | null; refusals: Refusal[] } {
  if (parsed.file_type !== "CDSL" || !Array.isArray(parsed.accounts)) {
    return refuse("unsupported", "This is not a CDSL consolidated account statement.");
  }
  const periodStart = periodDate(parsed.statement_period?.from);
  const periodEnd = periodDate(parsed.statement_period?.to);
  if (!periodStart || !periodEnd) return refuse("no_period", "The statement period could not be read.");
  if ((parsed.parse_warnings ?? []).length > 0) {
    return refuse("parser_warnings", `The reader was unsure about ${parsed.parse_warnings!.length} part(s) of this statement.`);
  }
  if (ownerPan) {
    const want = ownerPan.trim().toUpperCase();
    const owners = parsed.accounts.flatMap((a) => a.owners ?? []);
    if (owners.length === 0 || owners.some((o) => (o.PAN ?? "").trim().toUpperCase() !== want)) {
      return refuse("not_owner", "This statement includes an account that is not registered to your PAN.");
    }
  }

  const accounts: CdslStatement["accounts"] = [];
  const holdings: CdslHolding[] = [];
  const refByBoId = new Map<string, string>();
  for (const account of parsed.accounts) {
    const demat = /demat/i.test(account.type ?? "");
    const boId = demat ? `${digits(account.dp_id)}${digits(account.client_id)}` : "";
    const ref = demat ? accountRef(boId, secret) : "folios";
    if (demat) {
      if (!BO_ID_RE.test(boId)) return refuse("unreadable", "A demat account number could not be read.");
      refByBoId.set(boId, ref);
    }
    if (!accounts.some((a) => a.account_ref === ref)) accounts.push({ account_ref: ref, label: demat ? `••${boId.slice(-4)}` : "folios" });
    const held = [
      ...(account.mutual_funds ?? []).map((f) => ({ name: f.name, isin: f.isin, units: f.balance, security_type: "mutual_fund" as const })),
      ...(account.equities ?? []).map((e) => ({ name: e.name, isin: e.isin, units: e.num_shares, security_type: "equity" as const })),
    ];
    for (const h of held) {
      const units = decimal(h.units);
      if (!h.isin || !ISIN_RE.test(h.isin) || units === null) return refuse("unreadable", "A holding's ISIN or units could not be read.");
      holdings.push({ account_ref: ref, isin: h.isin, name: (h.name ?? "").trim().slice(0, 200), security_type: h.security_type, units });
    }
  }

  const raw = readMovements(items);
  if (raw === null) return refuse("unreadable", "The statement's transactions could not be read.");
  const movements: CdslMovement[] = [];
  const running = new Map<string, bigint>();
  for (const [i, r] of raw.entries()) {
    const ref = refByBoId.get(r.boId) ?? (refByBoId.size === 1 ? [...refByBoId.values()][0] : null);
    if (!ref) return refuse("unreadable", "A transaction's demat account could not be matched.");
    const key = `${ref}|${r.isin}`;
    const before = running.get(key) ?? r.opening ?? r.closing - r.credit + r.debit;
    if (r.opening !== null && !withinTolerance(r.opening, before)) {
      return refuse("units_do_not_chain", "A security's opening balance does not follow from its previous row.");
    }
    if (!withinTolerance(before + r.credit - r.debit, r.closing)) {
      return refuse("units_do_not_add_up", "A security's movements do not add up to its closing balance.");
    }
    running.set(key, r.closing);
    movements.push({
      account_ref: ref,
      isin: r.isin,
      row_ordinal: i,
      txn_date: r.date,
      units: fromScaled(r.credit - r.debit),
      closing_units: fromScaled(r.closing),
      kind: movementKind(r.credit - r.debit, r.text),
    });
  }
  for (const [key, closing] of running) {
    const [ref, isin] = key.split("|");
    const held = holdings.filter((h) => h.account_ref === ref && h.isin === isin).reduce((s, h) => s + toScaled(h.units), 0n);
    if (!withinTolerance(held, closing)) {
      return refuse("holdings_differ", "A security's closing balance differs from the holdings list.");
    }
  }
  return { statement: { period_start: periodStart, period_end: periodEnd, accounts, holdings, movements }, refusals: [] };
}
