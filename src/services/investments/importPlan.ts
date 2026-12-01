import type { NormalizedImport, Refusal, SchemeSummary } from "./casNormalize.js";
import { CRYPTO_UNIT_TOLERANCE, fromScaled, toScaled, UNIT_TOLERANCE, withinTolerance } from "./units.js";

export interface ExistingLedgerRow {
  source_key: string;
  identity_key: string;
  account_ref: string;
  txn_date: string;
  units: string | null;
  source_kind?: string;
  txn_type?: string;
  amount?: string | null;
  match_key?: string | null;
}

/** Mirrors public.investment_source_rank: a higher rank replaces a lower one on the same key. */
const SOURCE_RANK: Record<string, number> = {
  cas_detailed: 2,
  groww_orders: 1,
  groww_contract_note: 2,
  indmoney_email: 1,
  indmoney_trades: 2,
};
export const sourceRank = (kind: string | undefined) => (kind ? SOURCE_RANK[kind] ?? 0 : 0);

export interface FundPreview {
  name: string;
  isin: string | null;
  account_ref: string;
  closing_units: string | null;
  derived_units: string;
  /** Null when the file states no holdings to reconcile against. */
  reconciled: boolean | null;
  /** The ledger, with this file, sells more than it ever bought. */
  short: boolean;
  new_count: number;
  existing_count: number;
  /** Stored rows from a lower-ranked source that this file replaces. */
  upgrade_count: number;
}

export interface ImportPlan {
  funds: FundPreview[];
  new_count: number;
  existing_count: number;
  upgrade_count: number;
  refusals: Refusal[];
  /** Shown in the preview; never block a commit. */
  notes: Refusal[];
}

const holdingKey = (identityKey: string, accountRef: string) => `${identityKey}\u0000${accountRef}`;

/**
 * Derived units for a holding = every ledger row dated on or before the
 * statement's end, whether already stored or arriving in this import. Counting
 * stored rows lets a statement that starts mid-history reconcile, and the date
 * bound keeps a newer statement imported earlier from inflating the sum.
 */
export function buildImportPlan(
  normalized: NormalizedImport,
  schemes: SchemeSummary[],
  existing: ExistingLedgerRow[],
): ImportPlan {
  const existingByKey = new Map(existing.map((row) => [row.source_key, row]));
  const incomingRank = sourceRank(normalized.source_kind);
  const derived = new Map<string, bigint>();
  const newCount = new Map<string, number>();
  const existingCount = new Map<string, number>();
  const upgradeCount = new Map<string, number>();
  const add = (map: Map<string, bigint>, key: string, units: string | null) =>
    map.set(key, (map.get(key) ?? 0n) + (units === null ? 0n : toScaled(units)));
  const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);

  for (const row of existing) {
    if (row.txn_date <= normalized.period_end) add(derived, holdingKey(row.identity_key, row.account_ref), row.units);
  }
  for (const txn of normalized.transactions) {
    const key = holdingKey(txn.identity_key, txn.account_ref);
    const stored = existingByKey.get(txn.source_key);
    if (stored) {
      bump(stored.source_kind !== undefined && sourceRank(stored.source_kind) < incomingRank ? upgradeCount : existingCount, key);
    } else {
      bump(newCount, key);
      add(derived, key, txn.units);
    }
  }

  const refusals: Refusal[] = [];
  const notes: Refusal[] = [];
  const classOf = new Map(normalized.assets.map((asset) => [asset.identity_key, asset.asset_class]));
  const funds = schemes.map((scheme) => {
    const key = holdingKey(scheme.identity_key, scheme.account_ref);
    const derivedUnits = derived.get(key) ?? 0n;
    const short = derivedUnits < -(classOf.get(scheme.identity_key) === "crypto" ? CRYPTO_UNIT_TOLERANCE : UNIT_TOLERANCE);
    if (short) {
      notes.push({
        code: "incomplete_history",
        message: `${scheme.name}: more units were sold than bought (${fromScaled(derivedUnits)}). Its earlier purchases are missing, so it will show value only.`,
      });
    }
    const reconciled =
      scheme.closing_units === null ? null : withinTolerance(derivedUnits, toScaled(scheme.closing_units));
    if (reconciled === false) {
      refusals.push({
        code: "units_mismatch",
        message: `Units don't add up for ${scheme.name}: the statement says ${scheme.closing_units}, its transactions give ${fromScaled(derivedUnits)}.`,
      });
    }
    return {
      name: scheme.name,
      isin: scheme.isin,
      account_ref: scheme.account_ref,
      closing_units: scheme.closing_units,
      derived_units: fromScaled(derivedUnits),
      reconciled,
      short,
      new_count: newCount.get(key) ?? 0,
      existing_count: existingCount.get(key) ?? 0,
      upgrade_count: upgradeCount.get(key) ?? 0,
    };
  });

  const total = (map: Map<string, number>) => [...map.values()].reduce((a, b) => a + b, 0);
  return {
    funds,
    new_count: total(newCount),
    existing_count: total(existingCount),
    upgrade_count: total(upgradeCount),
    refusals,
    notes,
  };
}
