import { normalizeCas, type NormalizedImport, type ParsedCas, type Refusal } from "./casNormalize.js";
import { buildImportPlan, type ExistingLedgerRow, type FundPreview } from "./importPlan.js";
import { BadPasswordError } from "./casParse.js";

export interface ImportDeps {
  parse: (bytes: Uint8Array, password: string) => Promise<ParsedCas>;
  fetchExisting: (userId: string, identityKeys: string[]) => Promise<ExistingLedgerRow[]>;
  commit: (userId: string, payload: NormalizedImport) => Promise<{ import_id: string; added: number; skipped: number }>;
}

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
        refusals: Refusal[];
      };
    }
  | { status: 200; body: { success: true; import_id: string; added: number; skipped: number } };

const failure = (code: string, error: string): ImportResult => ({ status: 400, body: { success: false, code, error } });

/**
 * Preview and commit run the same parse, normalize and reconcile steps on the
 * same file; commit differs only in writing when nothing was refused. The
 * server holds no state between the two calls.
 */
export async function runStatementImport(
  input: { userId: string; bytes: Uint8Array; password: string; commit: boolean },
  deps: ImportDeps,
): Promise<ImportResult> {
  let parsed: ParsedCas;
  try {
    parsed = await deps.parse(input.bytes, input.password);
  } catch (err) {
    if (err instanceof BadPasswordError) return failure("bad_password", "That password did not open the file.");
    return failure("unreadable", "This file could not be read as a mutual fund statement.");
  }

  let normalized: ReturnType<typeof normalizeCas>;
  try {
    normalized = normalizeCas(parsed);
  } catch {
    return failure("unreadable", "This statement has values that could not be read.");
  }
  if (!normalized.import) {
    const [first] = normalized.refusals;
    return failure(first.code === "unsupported" ? "unsupported" : "unreadable", first.message);
  }

  const identityKeys = normalized.import.assets.map((asset) => asset.identity_key);
  const existing = await deps.fetchExisting(input.userId, identityKeys);
  const plan = buildImportPlan(normalized.import, normalized.schemes, existing);
  const refusals = [...normalized.refusals, ...plan.refusals];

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
        refusals,
      },
    };
  }

  if (refusals.length > 0) return { status: 422, body: { success: false, code: "refused", refusals } };
  const written = await deps.commit(input.userId, normalized.import);
  return { status: 200, body: { success: true, ...written } };
}
