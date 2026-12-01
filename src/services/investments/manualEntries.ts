import { z } from "zod";

/**
 * Holdings the owner types in: fixed deposits, bank balances and EPF balances
 * kept by hand. Every row has a fixed key derived from a client-generated
 * asset id, so saving twice updates in place.
 */

export const MANUAL_SOURCE = "manual";

const DATE = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((d) => {
    const t = new Date(`${d}T00:00:00Z`);
    return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
  }, "not a calendar date");
const MONEY = z.number().finite().multipleOf(0.01).max(1e11);
const NAME = z.string().trim().min(1).max(80);

export const FdBody = z
  .object({
    asset_id: z.string().uuid(),
    bank: NAME,
    label: z.string().trim().max(80).optional(),
    principal: MONEY.positive(),
    start_date: DATE,
    maturity_date: DATE,
    rate: z.number().finite().positive().max(50),
    interest: z.enum(["cumulative", "simple", "payout"]),
    frequency: z.enum(["monthly", "quarterly", "half_yearly", "yearly"]).default("quarterly"),
    /** The bank's interest convention, a key the frontend defines (e.g. "kotak"). */
    convention: z.string().regex(/^[a-z][a-z0-9_]{1,29}$/),
    on_maturity: z.enum(["pay", "renew_principal", "renew_all"]).default("pay"),
    renewed_from: z.string().uuid().optional(),
  })
  .refine((b) => b.maturity_date > b.start_date, { message: "maturity must be after the start", path: ["maturity_date"] });
export type FdInput = z.infer<typeof FdBody>;

export const FdCloseBody = z.object({
  date: DATE,
  amount_received: MONEY.positive(),
});

export const AccountBody = z.object({
  asset_id: z.string().uuid(),
  asset_class: z.enum(["bank", "epf"]),
  name: NAME,
  bank: z.string().trim().max(80).optional(),
  last4: z.string().regex(/^\d{4}$/).optional(),
});

export const BalanceBody = z.object({
  asset_id: z.string().uuid(),
  as_of: DATE,
  value: z.number().finite().multipleOf(0.01).min(-1e11).max(1e11),
});

export const BalanceDeleteBody = z.object({
  asset_id: z.string().uuid(),
  as_of: DATE,
});

export interface StoredAsset {
  user_id: string;
  asset_class: string;
  identity_key: string;
  terms: Record<string, unknown> | null;
}

export interface AssetWrite {
  id: string;
  user_id: string;
  asset_class: string;
  name: string;
  identity_key: string;
  terms: Record<string, unknown>;
}

export interface TxnWrite {
  user_id: string;
  asset_id: string;
  txn_date: string;
  txn_type: "contribution" | "fd_close";
  amount: number;
  source_key: string;
}

export interface ObservationWrite {
  user_id: string;
  asset_id: string;
  as_of: string;
  value: number;
}

export interface ManualStore {
  findAsset: (assetId: string) => Promise<StoredAsset | null>;
  upsertAsset: (row: AssetWrite) => Promise<void>;
  /** Insert, or replace the row with the same (user_id, source_key). */
  upsertTxn: (row: TxnWrite) => Promise<void>;
  /** True when a row was removed. */
  deleteTxn: (userId: string, sourceKey: string) => Promise<boolean>;
  /** Insert, or replace the same asset's entry for that date. */
  upsertObservation: (row: ObservationWrite) => Promise<void>;
  deleteObservation: (userId: string, assetId: string, asOf: string) => Promise<boolean>;
  deleteAsset: (userId: string, assetId: string) => Promise<void>;
}

export type ManualResult = { status: number; body: Record<string, unknown> };

const OK: ManualResult = { status: 200, body: { success: true } };
const NOT_FOUND: ManualResult = {
  status: 404,
  body: { success: false, code: "not_found", error: "That entry no longer exists. Reload and try again." },
};
const WRONG_KIND: ManualResult = {
  status: 409,
  body: { success: false, code: "wrong_kind", error: "That entry was not typed in by hand, so it cannot be changed here." },
};

export const identityFor = (assetId: string) => `manual:${assetId}`;
export const principalKey = (assetId: string) => `manual:${assetId}:principal`;
export const closeKey = (assetId: string) => `manual:${assetId}:close`;

/** Null when `asset` is the caller's own hand-typed asset of one of `classes`.
 *  Another user's asset reads as missing, so ids cannot be probed. */
function refusalFor(
  asset: StoredAsset | null,
  userId: string,
  assetId: string,
  classes: readonly string[],
): ManualResult | null {
  if (!asset || asset.user_id !== userId) return NOT_FOUND;
  if (asset.identity_key !== identityFor(assetId) || !classes.includes(asset.asset_class)) return WRONG_KIND;
  return null;
}

async function ownManual(
  store: ManualStore,
  userId: string,
  assetId: string,
  classes: readonly string[],
): Promise<{ asset: StoredAsset } | { refusal: ManualResult }> {
  const asset = await store.findAsset(assetId);
  const refusal = refusalFor(asset, userId, assetId, classes);
  return refusal || !asset ? { refusal: refusal ?? NOT_FOUND } : { asset };
}

export async function saveFd(userId: string, input: FdInput, store: ManualStore): Promise<ManualResult> {
  const existing = await store.findAsset(input.asset_id);
  const refusal = existing && refusalFor(existing, userId, input.asset_id, ["fd"]);
  if (refusal) return refusal;
  if (input.renewed_from) {
    const previous = await ownManual(store, userId, input.renewed_from, ["fd"]);
    if ("refusal" in previous) return previous.refusal;
  }

  const label = input.label?.trim() || null;
  await store.upsertAsset({
    id: input.asset_id,
    user_id: userId,
    asset_class: "fd",
    name: label ?? `${input.bank} FD`,
    identity_key: identityFor(input.asset_id),
    terms: {
      bank: input.bank,
      label,
      start_date: input.start_date,
      maturity_date: input.maturity_date,
      rate: input.rate,
      interest: input.interest,
      frequency: input.frequency,
      convention: input.convention,
      on_maturity: input.on_maturity,
      renewed_from: input.renewed_from ?? null,
    },
  });
  await store.upsertTxn({
    user_id: userId,
    asset_id: input.asset_id,
    txn_date: input.start_date,
    txn_type: "contribution",
    amount: input.principal,
    source_key: principalKey(input.asset_id),
  });
  return OK;
}

export async function closeFd(
  userId: string,
  assetId: string,
  input: z.infer<typeof FdCloseBody>,
  store: ManualStore,
): Promise<ManualResult> {
  const owned = await ownManual(store, userId, assetId, ["fd"]);
  if ("refusal" in owned) return owned.refusal;
  const start = owned.asset.terms?.start_date;
  if (typeof start === "string" && input.date < start) {
    return {
      status: 400,
      body: { success: false, code: "invalid_request", error: "The closing date is before the deposit started." },
    };
  }
  await store.upsertTxn({
    user_id: userId,
    asset_id: assetId,
    txn_date: input.date,
    txn_type: "fd_close",
    amount: -input.amount_received,
    source_key: closeKey(assetId),
  });
  return OK;
}

export async function reopenFd(userId: string, assetId: string, store: ManualStore): Promise<ManualResult> {
  const owned = await ownManual(store, userId, assetId, ["fd"]);
  if ("refusal" in owned) return owned.refusal;
  await store.deleteTxn(userId, closeKey(assetId));
  return OK;
}

export async function saveAccount(
  userId: string,
  input: z.infer<typeof AccountBody>,
  store: ManualStore,
): Promise<ManualResult> {
  const existing = await store.findAsset(input.asset_id);
  const refusal = existing && refusalFor(existing, userId, input.asset_id, [input.asset_class]);
  if (refusal) return refusal;
  await store.upsertAsset({
    id: input.asset_id,
    user_id: userId,
    asset_class: input.asset_class,
    name: input.name,
    identity_key: identityFor(input.asset_id),
    terms: { bank: input.bank ?? null, last4: input.last4 ?? null },
  });
  return OK;
}

export async function saveBalance(
  userId: string,
  input: z.infer<typeof BalanceBody>,
  store: ManualStore,
): Promise<ManualResult> {
  const owned = await ownManual(store, userId, input.asset_id, ["bank", "epf"]);
  if ("refusal" in owned) return owned.refusal;
  await store.upsertObservation({ user_id: userId, asset_id: input.asset_id, as_of: input.as_of, value: input.value });
  return OK;
}

export async function deleteBalance(
  userId: string,
  input: z.infer<typeof BalanceDeleteBody>,
  store: ManualStore,
): Promise<ManualResult> {
  const owned = await ownManual(store, userId, input.asset_id, ["bank", "epf"]);
  if ("refusal" in owned) return owned.refusal;
  return (await store.deleteObservation(userId, input.asset_id, input.as_of)) ? OK : NOT_FOUND;
}

/** Removes a hand-typed asset with everything under it. Imported assets are refused. */
export async function deleteManualAsset(userId: string, assetId: string, store: ManualStore): Promise<ManualResult> {
  const owned = await ownManual(store, userId, assetId, ["fd", "bank", "epf"]);
  if ("refusal" in owned) return owned.refusal;
  await store.deleteAsset(userId, assetId);
  return OK;
}
