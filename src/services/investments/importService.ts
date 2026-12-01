import { normalizeCas, type NormalizedImport, type ParsedCas, type Refusal, type SchemeSummary } from "./casNormalize.js";
import { buildImportPlan, type ExistingLedgerRow, type FundPreview } from "./importPlan.js";
import { BadPasswordError } from "./casParse.js";
import {
  detectBrokerFile,
  normalizeGrowwHoldings,
  normalizeGrowwOrders,
  normalizeIndmoneyHoldings,
  normalizeIndmoneyTrades,
  adoptEmailMatchKeys,
  type FxLookup,
} from "./brokerNormalize.js";
import { readWorkbook, type Cell, type Workbook } from "./xlsx.js";
import { isCoinDcxReport, normalizeCoinDcx } from "./coindcx.js";
import { checkAgainstStoredPassbook, isEpfPassbook, normalizeEpfPassbook } from "./epfPassbook.js";
import { checkAgainstStoredGroww, completeBseOrderKeys, isContractNote, normalizeContractNote, readPdfItems, type PdfItem } from "./contractNote.js";

export interface ImportDeps {
  parse: (bytes: Uint8Array, password: string) => Promise<ParsedCas>;
  fetchExisting: (userId: string, identityKeys: string[]) => Promise<ExistingLedgerRow[]>;
  commit: (
    userId: string,
    payload: NormalizedImport,
  ) => Promise<{ import_id: string; added: number; skipped: number; upgraded?: number }>;
  fx: FxLookup;
  readSheet?: (bytes: Uint8Array) => Cell[][];
  readWorkbook?: (bytes: Uint8Array) => Workbook;
  readPdf?: (bytes: Uint8Array, password: string) => Promise<PdfItem[]>;
  /** yyyy-MM-dd in India. */
  today?: () => string;
}

const indiaToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

export type ImportResult =
  | { status: 400; body: { success: false; code: string; error: string } }
  | { status: 422; body: { success: false; code: "refused"; refusals: Refusal[] } }
  | {
      status: 200;
      body: {
        success: true;
        statement: { kind: string; period_start: string; period_end: string };
        funds: FundPreview[];
        new_count: number;
        existing_count: number;
        upgrade_count: number;
        refusals: Refusal[];
        notes: Refusal[];
      };
    }
  | { status: 200; body: { success: true; import_id: string; added: number; skipped: number; upgraded: number } };

const failure = (code: string, error: string): ImportResult => ({ status: 400, body: { success: false, code, error } });

/** Holdings files only record what is held, so a mismatch is shown, never a reason to refuse. */
const CHECK_ONLY_KINDS = new Set(["groww_holdings", "indmoney_holdings"]);

const isPdf = (bytes: Uint8Array) =>
  bytes.length > 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
const isZip = (bytes: Uint8Array) => bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;

type Normalized = {
  import: NormalizedImport | null;
  schemes: SchemeSummary[];
  refusals: Refusal[];
  /** Row-level refusals of a workbook are listed; a statement PDF that cannot be imported is one error. */
  listRefusals?: boolean;
  notes?: Refusal[];
};

async function normalizeFile(
  bytes: Uint8Array,
  password: string,
  deps: ImportDeps,
): Promise<Normalized | ImportResult> {
  if (isPdf(bytes)) {
    let items: PdfItem[] | null = null;
    try {
      items = await (deps.readPdf ?? readPdfItems)(bytes, password);
    } catch (err) {
      if (err instanceof BadPasswordError) return failure("bad_password", "That password did not open the file.");
    }
    if (items && isContractNote(items)) {
      let note: ReturnType<typeof normalizeContractNote>;
      try {
        note = normalizeContractNote(items);
      } catch {
        return failure("unreadable", "This contract note has values that could not be read.");
      }
      if (!note.import) return failure(note.refusals[0].code, note.refusals[0].message);
      return note;
    }
    if (items && isEpfPassbook(items)) {
      let epf: ReturnType<typeof normalizeEpfPassbook>;
      try {
        epf = normalizeEpfPassbook(items, (deps.today ?? indiaToday)());
      } catch {
        return failure("unreadable", "This EPF passbook has values that could not be read.");
      }
      if (!epf.import) return failure(epf.refusals[0].code, epf.refusals[0].message);
      return epf;
    }

    let parsed: ParsedCas;
    try {
      parsed = await deps.parse(bytes, password);
    } catch (err) {
      if (err instanceof BadPasswordError) return failure("bad_password", "That password did not open the file.");
      return failure("unreadable", "This file could not be read as a mutual fund statement.");
    }
    try {
      return normalizeCas(parsed);
    } catch {
      return failure("unreadable", "This statement has values that could not be read.");
    }
  }

  if (isZip(bytes)) {
    let workbook: Workbook;
    try {
      workbook = deps.readWorkbook
        ? deps.readWorkbook(bytes)
        : deps.readSheet
          ? { sheets: [{ name: "", rows: deps.readSheet(bytes) }], date1904: false }
          : readWorkbook(bytes);
    } catch {
      return failure("unreadable", "This spreadsheet could not be read.");
    }
    const rows: Cell[][] = workbook.sheets[0].rows;
    try {
      if (isCoinDcxReport(workbook)) {
        return { ...normalizeCoinDcx(workbook, (deps.today ?? indiaToday)()), listRefusals: true };
      }
      switch (detectBrokerFile(rows)) {
        case "groww_orders":
          return { ...normalizeGrowwOrders(rows), listRefusals: true };
        case "groww_holdings":
          return { ...normalizeGrowwHoldings(rows), listRefusals: true };
        case "indmoney_holdings":
          return { ...normalizeIndmoneyHoldings(rows), listRefusals: true };
        case "indmoney_trades":
          try {
            return { ...(await normalizeIndmoneyTrades(rows, deps.fx)), listRefusals: true };
          } catch {
            return failure("fx_unavailable", "The USD/INR rates could not be fetched. Nothing was imported; try again later.");
          }
        default:
          return failure(
            "unsupported",
            "This spreadsheet is not a Groww stock order history or holdings statement, an INDmoney trades or holdings report, or a CoinDCX trade report.",
          );
      }
    } catch {
      return failure("unreadable", "This spreadsheet has values that could not be read.");
    }
  }

  return failure("unreadable", "This file is neither a statement PDF nor an Excel (.xlsx) report.");
}

/**
 * Preview and commit run the same parse, normalize and reconcile steps on the
 * same file; commit differs only in writing when nothing was refused. The
 * server holds no state between the two calls.
 */
export async function runStatementImport(
  input: { userId: string; bytes: Uint8Array; password: string; commit: boolean },
  deps: ImportDeps,
): Promise<ImportResult> {
  const normalized = await normalizeFile(input.bytes, input.password, deps);
  if ("status" in normalized) return normalized;
  if (!normalized.import) {
    const [first] = normalized.refusals;
    if (first.code === "fx_missing") return failure("fx_unavailable", first.message);
    if (first.code === "unsupported" || !normalized.listRefusals) {
      return failure(first.code === "unsupported" ? "unsupported" : "unreadable", first.message);
    }
    return { status: 422, body: { success: false, code: "refused", refusals: normalized.refusals } };
  }

  const identityKeys = normalized.import.assets.map((asset) => asset.identity_key);
  const existing = await deps.fetchExisting(input.userId, identityKeys);
  if (normalized.import.source_kind === "indmoney_trades") {
    normalized.import.transactions = adoptEmailMatchKeys(normalized.import.transactions, existing);
  }
  const completed =
    normalized.import.source_kind === "groww_contract_note" ? completeBseOrderKeys(normalized.import, existing) : null;
  if (completed) {
    if (completed.refusals.length > 0) return failure(completed.refusals[0].code, completed.refusals[0].message);
    normalized.import.transactions = completed.transactions;
  }
  const plan = buildImportPlan(normalized.import, normalized.schemes, existing);
  const checkOnly = CHECK_ONLY_KINDS.has(normalized.import.source_kind);
  const passbook = checkAgainstStoredPassbook(normalized.import, existing);
  const refusals = [
    ...normalized.refusals,
    ...(checkOnly ? [] : plan.refusals),
    ...checkAgainstStoredGroww(normalized.import, existing),
    ...passbook.refusals,
  ];
  const notes = [...(normalized.notes ?? []), ...plan.notes, ...passbook.notes, ...(checkOnly ? plan.refusals.map((r) => ({ ...r, code: "units_differ" })) : [])];

  if (!input.commit) {
    return {
      status: 200,
      body: {
        success: true,
        statement: {
          kind: normalized.import.source_kind,
          period_start: normalized.import.period_start,
          period_end: normalized.import.period_end,
        },
        funds: plan.funds,
        new_count: plan.new_count,
        existing_count: plan.existing_count,
        upgrade_count: plan.upgrade_count,
        refusals,
        notes,
      },
    };
  }

  if (refusals.length > 0) return { status: 422, body: { success: false, code: "refused", refusals } };
  const written = await deps.commit(input.userId, normalized.import);
  return { status: 200, body: { success: true, ...written, upgraded: written.upgraded ?? 0 } };
}
