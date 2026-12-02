import { canonicalDecimal, toScaled } from "./units.js";

export interface ParsedCasTransaction {
  date: string;
  description: string | null;
  amount: string | null;
  units: string | null;
  nav: string | null;
  balance: string | null;
  type: string;
}

export interface ParsedCasScheme {
  scheme: string;
  rta_code: string | null;
  isin: string | null;
  open: string;
  close: string;
  valuation?: { value?: string | null } | null;
  transactions: ParsedCasTransaction[];
}

export interface ParsedCas {
  file_type?: string;
  cas_type?: string;
  statement_period?: { from?: string; to?: string };
  folios?: { folio: string; PAN?: string | null; schemes: ParsedCasScheme[] }[];
  parse_warnings?: unknown[];
}

export interface Refusal {
  code: string;
  message: string;
}

export type AssetClass = "mutual_fund" | "in_stock" | "us_stock" | "epf" | "crypto";
export type Currency = "INR" | "USD";
export type SourceKind =
  | "cas_detailed"
  | "groww_orders"
  | "groww_holdings"
  | "indmoney_trades"
  | "indmoney_holdings"
  | "groww_contract_note"
  | "indmoney_email"
  | "epf_passbook"
  | "coindcx_trades";

export interface NormalizedAsset {
  identity_key: string;
  asset_class: AssetClass;
  name: string;
  isin: string | null;
  ticker?: string | null;
  exchange?: string | null;
  currency: Currency;
  /** Which price feed values this asset: amfi, nse or alphavantage. */
  price_source?: string | null;
}

export interface NormalizedTransaction {
  identity_key: string;
  account_ref: string;
  txn_date: string;
  txn_type: string;
  raw_type: string;
  description: string | null;
  units: string | null;
  price: string | null;
  amount: string | null;
  currency: Currency;
  /** INR per unit of `currency`, fixed at import. Null for INR rows. */
  fx_rate?: string | null;
  /** The date of the published rate used, on or before txn_date. */
  fx_rate_date?: string | null;
  amount_inr: string | null;
  source_key: string;
  /** Shared by two sources reporting the same trade under different keys. */
  match_key?: string | null;
}

export interface NormalizedObservation {
  identity_key: string;
  account_ref: string;
  as_of: string;
  opening_units: string | null;
  /** Null for a balance with no units (EPF). */
  units: string | null;
  value: string | null;
}

export interface NormalizedImport {
  source_kind: SourceKind;
  account_ref?: string | null;
  period_start: string;
  period_end: string;
  assets: NormalizedAsset[];
  transactions: NormalizedTransaction[];
  observations: NormalizedObservation[];
  /** Rows of these assets from this source dated from here to period_end, and absent from this file, are removed at commit. */
  replace_from?: string | null;
}

export interface SchemeSummary {
  identity_key: string;
  name: string;
  isin: string | null;
  account_ref: string;
  /** Units the file says are held. Null when the file has no holdings (broker trade exports). */
  closing_units: string | null;
}

const TXN_TYPE: Record<string, string> = {
  PURCHASE: "buy",
  PURCHASE_SIP: "buy",
  REDEMPTION: "sell",
  SWITCH_IN: "switch_in",
  SWITCH_IN_MERGER: "switch_in",
  SWITCH_OUT: "switch_out",
  SWITCH_OUT_MERGER: "switch_out",
  DIVIDEND_PAYOUT: "dividend_payout",
  DIVIDEND_REINVEST: "dividend_reinvest",
  STAMP_DUTY_TAX: "tax",
  STT_TAX: "tax",
  TDS_TAX: "tax",
  REVERSAL: "reversal",
};

const NEEDS_UNITS_AND_AMOUNT = new Set(["buy", "sell", "switch_in", "switch_out", "dividend_reinvest"]);
const NOTICE_TYPES = new Set(["MISC", "UNKNOWN"]);

const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

export function parseStatementDate(text: string | undefined): string | null {
  const match = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec((text ?? "").trim());
  if (!match) return null;
  const month = MONTHS[match[2].toLowerCase()];
  return month ? `${match[3]}-${month}-${match[1]}` : null;
}

function isZero(value: string | null): boolean {
  return value === null || toScaled(value) === 0n;
}

export function normalizeCas(parsed: ParsedCas): {
  import: NormalizedImport | null;
  schemes: SchemeSummary[];
  refusals: Refusal[];
} {
  const refusals: Refusal[] = [];
  const fail = (code: string, message: string) => ({ import: null, schemes: [], refusals: [{ code, message }] });

  if (!Array.isArray(parsed.folios) || (parsed.file_type !== "CAMS" && parsed.file_type !== "KFINTECH")) {
    return fail("unsupported", "This is not a CAMS or KFintech mutual fund statement.");
  }
  if (parsed.cas_type !== "DETAILED") {
    return fail("not_detailed", "This is a summary statement. Request the Detailed CAS, which lists every transaction.");
  }
  const periodStart = parseStatementDate(parsed.statement_period?.from);
  const periodEnd = parseStatementDate(parsed.statement_period?.to);
  if (!periodStart || !periodEnd) {
    return fail("no_period", "The statement period could not be read.");
  }
  if ((parsed.parse_warnings ?? []).length > 0) {
    refusals.push({
      code: "parser_warnings",
      message: `The reader was unsure about ${parsed.parse_warnings!.length} part(s) of this statement.`,
    });
  }

  const assets = new Map<string, NormalizedAsset>();
  const transactions: NormalizedTransaction[] = [];
  const observations: NormalizedObservation[] = [];
  const schemes: SchemeSummary[] = [];
  const seenKeys = new Map<string, number>();

  for (const folio of parsed.folios) {
    const accountRef = folio.folio.replace(/\s+/g, " ").trim();
    for (const scheme of folio.schemes) {
      if (!scheme.isin) {
        refusals.push({ code: "no_isin", message: `No ISIN was printed for ${scheme.scheme}.` });
        continue;
      }
      const identityKey = `isin:${scheme.isin}`;
      assets.set(identityKey, {
        identity_key: identityKey,
        asset_class: "mutual_fund",
        name: scheme.scheme,
        isin: scheme.isin,
        currency: "INR",
        price_source: "amfi",
      });
      schemes.push({
        identity_key: identityKey,
        name: scheme.scheme,
        isin: scheme.isin,
        account_ref: accountRef,
        closing_units: canonicalDecimal(scheme.close),
      });
      observations.push({
        identity_key: identityKey,
        account_ref: accountRef,
        as_of: periodEnd,
        opening_units: canonicalDecimal(scheme.open),
        units: canonicalDecimal(scheme.close),
        value: scheme.valuation?.value ?? null,
      });

      for (const txn of scheme.transactions) {
        if (NOTICE_TYPES.has(txn.type) && txn.units === null) continue;
        const txnType = TXN_TYPE[txn.type];
        if (!txnType) {
          refusals.push({
            code: "unsupported_row",
            message: `${scheme.scheme} has a ${txn.type} entry on ${txn.date} that this import cannot handle yet.`,
          });
          continue;
        }
        if (NEEDS_UNITS_AND_AMOUNT.has(txnType) && (isZero(txn.units) || isZero(txn.amount))) {
          refusals.push({
            code: "zero_row",
            message: `${scheme.scheme} has an entry on ${txn.date} with no units or no amount.`,
          });
          continue;
        }
        const base = [
          "cas", accountRef, scheme.rta_code ?? "", txn.date,
          canonicalDecimal(txn.amount), canonicalDecimal(txn.units), canonicalDecimal(txn.balance),
        ].join("|");
        const ordinal = seenKeys.get(base) ?? 0;
        seenKeys.set(base, ordinal + 1);
        transactions.push({
          identity_key: identityKey,
          account_ref: accountRef,
          txn_date: txn.date,
          txn_type: txnType,
          raw_type: txn.type,
          description: txn.description,
          units: txn.units,
          price: txn.nav,
          amount: txn.amount,
          currency: "INR",
          amount_inr: txn.amount,
          source_key: `${base}|${ordinal}`,
        });
      }
    }
  }

  return {
    import: {
      source_kind: "cas_detailed",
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
