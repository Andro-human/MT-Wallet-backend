import { supabase } from "../supabase.js";
import type { CdslStatement } from "./cdslStatement.js";
import type { NormalizedImport } from "./casNormalize.js";
import type { ExistingLedgerRow } from "./importPlan.js";

const PAGE = 1000;

export async function fetchExistingLedger(userId: string, identityKeys: string[]): Promise<ExistingLedgerRow[]> {
  if (identityKeys.length === 0) return [];
  const { data: assets, error: assetError } = await supabase
    .from("assets")
    .select("id, identity_key")
    .eq("user_id", userId)
    .in("identity_key", identityKeys);
  if (assetError) throw new Error(`assets lookup failed: ${assetError.message}`);
  if (!assets || assets.length === 0) return [];

  const keyById = new Map(assets.map((asset) => [asset.id as string, asset.identity_key as string]));
  const rows: ExistingLedgerRow[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("asset_transactions")
      .select("id, source_key, asset_id, account_ref, txn_date, units, source_kind, txn_type, amount, match_key")
      .eq("user_id", userId)
      .in("asset_id", [...keyById.keys()])
      .order("id")
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`ledger lookup failed: ${error.message}`);
    for (const row of data ?? []) {
      rows.push({
        source_key: row.source_key,
        identity_key: keyById.get(row.asset_id)!,
        account_ref: row.account_ref,
        txn_date: row.txn_date,
        units: row.units === null ? null : Number(row.units).toFixed(8),
        source_kind: row.source_kind,
        txn_type: row.txn_type,
        amount: row.amount === null ? null : Number(row.amount).toFixed(8),
        match_key: row.match_key ?? null,
      });
    }
    if (!data || data.length < PAGE) break;
  }
  return rows;
}

export async function commitStatementImport(
  userId: string,
  payload: NormalizedImport,
): Promise<{ import_id: string; added: number; skipped: number }> {
  const fn = payload.replace_from ? "commit_statement_import_replacing" : "commit_statement_import";
  const { data, error } = await supabase.rpc(fn, {
    p_user_id: userId,
    p_payload: payload,
  });
  if (error) throw new Error(`${fn} failed: ${error.message}`);
  return data as { import_id: string; added: number; skipped: number };
}

export async function commitCdslStatement(userId: string, statement: CdslStatement): Promise<{ import_id: string }> {
  const { data, error } = await supabase.rpc("commit_cdsl_statement", { p_user_id: userId, p_payload: statement });
  if (error) throw new Error("commit_cdsl_statement failed");
  return data as { import_id: string };
}

export interface FundAsset {
  id: string;
  isin: string;
  amfi_code: string | null;
  name: string;
}

export async function listMutualFundAssets(): Promise<FundAsset[]> {
  const { data, error } = await supabase
    .from("assets")
    .select("id, isin, amfi_code, name")
    .eq("asset_class", "mutual_fund")
    .not("isin", "is", null);
  if (error) throw new Error(`fund asset lookup failed: ${error.message}`);
  return (data ?? []) as FundAsset[];
}

export async function assetIdsWithAnyPrice(assetIds: string[]): Promise<Set<string>> {
  if (assetIds.length === 0) return new Set();
  const { data, error } = await supabase
    .from("asset_latest_prices")
    .select("asset_id")
    .in("asset_id", assetIds);
  if (error) throw new Error(`latest price lookup failed: ${error.message}`);
  return new Set((data ?? []).map((row) => row.asset_id as string));
}

export async function latestPrices(assetIds: string[]): Promise<Map<string, { price_date: string; source: string }>> {
  if (assetIds.length === 0) return new Map();
  const { data, error } = await supabase
    .from("asset_latest_prices")
    .select("asset_id, price_date, source")
    .in("asset_id", assetIds);
  if (error) throw new Error(`latest price lookup failed: ${error.message}`);
  return new Map((data ?? []).map((row) => [row.asset_id as string, { price_date: row.price_date as string, source: row.source as string }]));
}

export async function upsertPrices(
  rows: { asset_id: string; price_date: string; price: string; source: string; currency?: string }[],
): Promise<void> {
  if (rows.length === 0) return;
  const { error } = await supabase
    .from("asset_prices")
    .upsert(
      rows.map((row) => ({ ...row, currency: row.currency ?? "INR", fetched_at: new Date().toISOString() })),
      { onConflict: "asset_id,price_date" },
    );
  if (error) throw new Error(`price upsert failed: ${error.message}`);
}

export async function upsertFxRates(
  rows: { currency: string; rate_date: string; inr_per_unit: string; source: string }[],
): Promise<void> {
  if (rows.length === 0) return;
  const { error } = await supabase
    .from("fx_rates")
    .upsert(rows.map((row) => ({ ...row, fetched_at: new Date().toISOString() })), {
      onConflict: "currency,rate_date",
    });
  if (error) throw new Error(`fx rate upsert failed: ${error.message}`);
}

export async function setFundIdentity(
  assetId: string,
  identity: { amfi_code: string; name: string },
): Promise<void> {
  const { error } = await supabase.from("assets").update(identity).eq("id", assetId);
  if (error) throw new Error(`fund identity update failed: ${error.message}`);
}

export async function getSourceLastSuccess(source: string): Promise<Date | null> {
  const { data, error } = await supabase
    .from("price_source_status")
    .select("last_success_at")
    .eq("source", source)
    .maybeSingle();
  if (error) throw new Error(`price source status lookup failed: ${error.message}`);
  return data?.last_success_at ? new Date(data.last_success_at) : null;
}

export async function recordSourceResult(source: string, errorMessage: string | null): Promise<void> {
  const now = new Date().toISOString();
  const row = errorMessage === null
    ? { source, last_success_at: now }
    : { source, last_error_at: now, last_error: errorMessage.slice(0, 300) };
  const { error } = await supabase.from("price_source_status").upsert(row, { onConflict: "source" });
  if (error) console.error("[investments] could not record price source status:", error.message);
}

export interface PricedAsset {
  id: string;
  isin: string | null;
  ticker: string | null;
  exchange: string | null;
  currency: string | null;
}

export async function listAssetsByPriceSource(priceSource: string): Promise<PricedAsset[]> {
  const { data, error } = await supabase
    .from("assets")
    .select("id, isin, ticker, exchange, currency")
    .eq("price_source", priceSource);
  if (error) throw new Error(`asset lookup failed: ${error.message}`);
  return (data ?? []) as PricedAsset[];
}

export interface SourceStatus {
  source: string;
  lastSuccess: Date | null;
  lastError: Date | null;
  lastErrorMessage?: string | null;
}

/** Status rows whose source equals `source` or starts with `${source}:`. */
export async function getSourceStatuses(source: string): Promise<SourceStatus[]> {
  const { data, error } = await supabase
    .from("price_source_status")
    .select("source, last_success_at, last_error_at, last_error")
    .or(`source.eq.${source},source.like.${source}:*`);
  if (error) throw new Error(`price source status lookup failed: ${error.message}`);
  return (data ?? []).map(
    (row: { source: string; last_success_at: string | null; last_error_at: string | null; last_error: string | null }) => ({
      source: row.source,
      lastSuccess: row.last_success_at ? new Date(row.last_success_at) : null,
      lastError: row.last_error_at ? new Date(row.last_error_at) : null,
      lastErrorMessage: row.last_error,
    }),
  );
}

/**
 * A lease shared by every backend instance (the app runs in two regions).
 * The conditional UPDATE is atomic: of two instances racing, Postgres lets
 * only one see an expired lease, so only one runs the job.
 */
export async function claimLease(name: string, ttlMs: number): Promise<boolean> {
  const source = `lease:${name}`;
  const now = new Date();
  const { error: insertError } = await supabase
    .from("price_source_status")
    .upsert({ source }, { onConflict: "source", ignoreDuplicates: true });
  if (insertError) throw new Error(`lease insert failed: ${insertError.message}`);
  const { data, error } = await supabase
    .from("price_source_status")
    .update({ last_success_at: now.toISOString() })
    .eq("source", source)
    .or(`last_success_at.is.null,last_success_at.lt.${new Date(now.getTime() - ttlMs).toISOString()}`)
    .select("source");
  if (error) throw new Error(`lease claim failed: ${error.message}`);
  return (data ?? []).length > 0;
}

/** Ends a lease early so the next caller need not wait out its time. */
export async function releaseLease(name: string): Promise<void> {
  const { error } = await supabase.from("price_source_status").update({ last_success_at: null }).eq("source", `lease:${name}`);
  if (error) throw new Error(`lease release failed: ${error.message}`);
}
