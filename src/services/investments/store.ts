import { supabase } from "../supabase.js";
import type { CdslStatement } from "./cdslStatement.js";
import type { NormalizedImport } from "./casNormalize.js";
import type { ExistingLedgerRow } from "./importPlan.js";
import { toScaled, withinTolerance } from "./units.js";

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
  created_at: string;
}

async function pageAssets<T>(build: (from: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from);
    if (error) throw new Error(`asset lookup failed: ${error.message}`);
    rows.push(...((data ?? []) as T[]));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}

export async function listMutualFundAssets(): Promise<FundAsset[]> {
  return pageAssets<FundAsset>((from) =>
    supabase
      .from("assets")
      .select("id, isin, amfi_code, name, created_at")
      .eq("asset_class", "mutual_fund")
      .not("isin", "is", null)
      .order("id")
      .range(from, from + PAGE - 1),
  );
}

const ID_CHUNK = 200;

async function latestPriceRows(assetIds: string[]): Promise<{ asset_id: string; price_date: string; source: string }[]> {
  const rows: { asset_id: string; price_date: string; source: string }[] = [];
  for (let i = 0; i < assetIds.length; i += ID_CHUNK) {
    const { data, error } = await supabase
      .from("asset_latest_prices")
      .select("asset_id, price_date, source")
      .in("asset_id", assetIds.slice(i, i + ID_CHUNK));
    if (error) throw new Error(`latest price lookup failed: ${error.message}`);
    rows.push(...((data ?? []) as { asset_id: string; price_date: string; source: string }[]));
  }
  return rows;
}

type UnitsRow = { asset_id: string; account_ref: string; txn_date: string; units: string | number | null };
type ObservationRow = { asset_id: string; account_ref: string; as_of: string; units: string | number | null };
type PageReader<T> = (assetIds: string[], from: number, to: number) => Promise<T[]>;
export interface UnitsReaders {
  ledger: PageReader<UnitsRow>;
  observations: PageReader<ObservationRow>;
}

const pageOf =
  <T>(table: string, columns: string): PageReader<T> =>
  async (assetIds, from, to) => {
    const { data, error } = await supabase.from(table).select(columns).in("asset_id", assetIds).order("id").range(from, to);
    if (error) throw new Error(`${table} lookup failed: ${error.message}`);
    return (data ?? []) as T[];
  };

const unitsReaders: UnitsReaders = {
  ledger: pageOf<UnitsRow>("asset_transactions", "id, asset_id, account_ref, txn_date, units"),
  observations: pageOf<ObservationRow>("asset_unit_observations", "id, asset_id, account_ref, as_of, units"),
};

async function readAll<T>(read: PageReader<T>, assetIds: string[]): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const page = await read(assetIds, from, from + PAGE - 1);
    rows.push(...page);
    if (page.length < PAGE) return rows;
  }
}

/**
 * Assets no account still holds, so they need no price. Errs toward held: an
 * account holds if its ledger does not net to zero (below zero means sales
 * without their purchases), or if its latest statement plus the rows dated
 * after it is not zero (a history that starts mid-holding; below zero, the
 * units are unknown but still held).
 */
export async function soldOutAssetIds(assetIds: string[], readers: UnitsReaders = unitsReaders): Promise<Set<string>> {
  const held = new Set<string>();
  for (let i = 0; i < assetIds.length; i += ID_CHUNK) {
    const chunk = assetIds.slice(i, i + ID_CHUNK);
    const [ledger, observations] = await Promise.all([readAll(readers.ledger, chunk), readAll(readers.observations, chunk)]);
    const statements = new Map<string, ObservationRow>();
    for (const o of observations) {
      if (o.units === null) continue;
      const key = `${o.asset_id}|${o.account_ref}`;
      const seen = statements.get(key);
      if (!seen || o.as_of > seen.as_of) statements.set(key, o);
    }
    const ledgerUnits = new Map<string, bigint>();
    const sinceStatement = new Map<string, bigint>();
    for (const [key, o] of statements) sinceStatement.set(key, toScaled(o.units!));
    for (const row of ledger) {
      if (row.units === null) continue;
      const key = `${row.asset_id}|${row.account_ref}`;
      const units = toScaled(row.units);
      ledgerUnits.set(key, (ledgerUnits.get(key) ?? 0n) + units);
      const statement = statements.get(key);
      if (statement && row.txn_date > statement.as_of) sinceStatement.set(key, sinceStatement.get(key)! + units);
    }
    for (const [key, units] of ledgerUnits) if (!withinTolerance(units, 0n)) held.add(key.split("|")[0]);
    for (const [key, units] of sinceStatement) if (!withinTolerance(units, 0n)) held.add(key.split("|")[0]);
  }
  return new Set(assetIds.filter((id) => !held.has(id)));
}

export async function assetIdsWithAnyPrice(assetIds: string[]): Promise<Set<string>> {
  return new Set((await latestPriceRows(assetIds)).map((row) => row.asset_id));
}

export async function latestPrices(assetIds: string[]): Promise<Map<string, { price_date: string; source: string }>> {
  return new Map((await latestPriceRows(assetIds)).map((row) => [row.asset_id, { price_date: row.price_date, source: row.source }]));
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

/** `at` is when the attempt started, so an asset added while it ran still counts as new afterwards. */
export async function recordSourceResult(source: string, errorMessage: string | null, at = new Date()): Promise<void> {
  const now = at.toISOString();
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
  created_at: string;
}

export async function listAssetsByPriceSource(priceSource: string): Promise<PricedAsset[]> {
  return pageAssets<PricedAsset>((from) =>
    supabase
      .from("assets")
      .select("id, isin, ticker, exchange, currency, created_at")
      .eq("price_source", priceSource)
      .order("id")
      .range(from, from + PAGE - 1),
  );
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
 * only one see an expired lease, so only one runs the job. The claim time is
 * the holder's token: release and renewal touch the row only while it still
 * holds that time, so a run that outlived its lease cannot end the next one's.
 */
export async function claimLease(name: string, ttlMs: number): Promise<string | null> {
  const source = `lease:${name}`;
  const now = new Date();
  const { error: insertError } = await supabase
    .from("price_source_status")
    .upsert({ source }, { onConflict: "source", ignoreDuplicates: true });
  if (insertError) throw new Error(`lease insert failed: ${insertError.message}`);
  const token = now.toISOString();
  const { data, error } = await supabase
    .from("price_source_status")
    .update({ last_success_at: token })
    .eq("source", source)
    .or(`last_success_at.is.null,last_success_at.lt.${new Date(now.getTime() - ttlMs).toISOString()}`)
    .select("source");
  if (error) throw new Error(`lease claim failed: ${error.message}`);
  return (data ?? []).length > 0 ? token : null;
}

/** Extends a held lease; returns the new token, or null when the lease was lost. */
export async function renewLease(name: string, token: string): Promise<string | null> {
  const next = new Date().toISOString();
  const { data, error } = await supabase
    .from("price_source_status")
    .update({ last_success_at: next })
    .eq("source", `lease:${name}`)
    .eq("last_success_at", token)
    .select("source");
  if (error) throw new Error(`lease renewal failed: ${error.message}`);
  return (data ?? []).length > 0 ? next : null;
}

/** Ends a lease early so the next caller need not wait out its time. */
export async function releaseLease(name: string, token: string): Promise<void> {
  const { error } = await supabase
    .from("price_source_status")
    .update({ last_success_at: null })
    .eq("source", `lease:${name}`)
    .eq("last_success_at", token);
  if (error) throw new Error(`lease release failed: ${error.message}`);
}

/** Adds one call to an API's count for a UTC day and returns the new count. */
export async function countApiCall(api: string, day: string): Promise<number> {
  const { data, error } = await supabase.rpc("bump_api_calls", { p_api: api, p_day: day });
  if (error) throw new Error(`api call count failed: ${error.message}`);
  return Number(data);
}
