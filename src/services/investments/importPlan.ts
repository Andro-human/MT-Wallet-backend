import type { NormalizedImport, Refusal, SchemeSummary } from "./casNormalize.js";
import { fromScaled, toScaled, withinTolerance } from "./units.js";

export interface ExistingLedgerRow {
  source_key: string;
  identity_key: string;
  account_ref: string;
  txn_date: string;
  units: string | null;
}

export interface FundPreview {
  name: string;
  isin: string;
  account_ref: string;
  closing_units: string;
  derived_units: string;
  reconciled: boolean;
  new_count: number;
  existing_count: number;
}

export interface ImportPlan {
  funds: FundPreview[];
  new_count: number;
  existing_count: number;
  refusals: Refusal[];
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
  const existingKeys = new Set(existing.map((row) => row.source_key));
  const derived = new Map<string, bigint>();
  const newCount = new Map<string, number>();
  const existingCount = new Map<string, number>();
  const add = (map: Map<string, bigint>, key: string, units: string | null) =>
    map.set(key, (map.get(key) ?? 0n) + (units === null ? 0n : toScaled(units)));
  const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);

  for (const row of existing) {
    if (row.txn_date <= normalized.period_end) add(derived, holdingKey(row.identity_key, row.account_ref), row.units);
  }
  for (const txn of normalized.transactions) {
    const key = holdingKey(txn.identity_key, txn.account_ref);
    if (existingKeys.has(txn.source_key)) {
      bump(existingCount, key);
    } else {
      bump(newCount, key);
      add(derived, key, txn.units);
    }
  }

  const refusals: Refusal[] = [];
  const funds = schemes.map((scheme) => {
    const key = holdingKey(scheme.identity_key, scheme.account_ref);
    const derivedUnits = derived.get(key) ?? 0n;
    const reconciled = withinTolerance(derivedUnits, toScaled(scheme.closing_units));
    if (!reconciled) {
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
      new_count: newCount.get(key) ?? 0,
      existing_count: existingCount.get(key) ?? 0,
    };
  });

  return {
    funds,
    new_count: [...newCount.values()].reduce((a, b) => a + b, 0),
    existing_count: [...existingCount.values()].reduce((a, b) => a + b, 0),
    refusals,
  };
}
