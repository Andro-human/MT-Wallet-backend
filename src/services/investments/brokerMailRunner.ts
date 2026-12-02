import { env } from "../../config/env.js";
import { supabase, getUserByApiKey } from "../supabase.js";
import {
  getAttachmentBytes,
  getBrokerMessage,
  getLabelIdByName,
  getMailboxAddress,
  getMessageInternalDate,
  isGmailFullyAuthed,
  listMessageIdsWithLabel,
} from "../gmail.js";
import { importStatementRow, runBrokerMail, type BrokerMailDeps, type QueuePatch, type QueueRow, type StatementKind, type StoredIndmoneyRow } from "./brokerMailJob.js";
import { parseCasPdf } from "./casParse.js";
import { usdInrLookup } from "./fx.js";
import { runStatementImport, type ImportResult } from "./importService.js";
import { backfillAfterImport } from "./priceBackfill.js";
import {
  claimLease,
  commitCdslStatement,
  commitStatementImport,
  fetchExistingLedger,
  getSourceStatuses,
  recordSourceResult,
  releaseLease,
} from "./store.js";

const SOURCE = "gmail-broker";
const PASSWORD_SOURCE = "gmail-broker-password";
const LEASE_MS = 10 * 60 * 1000;
const SCHEDULED_EVERY_MS = 6 * 60 * 60 * 1000;
const PAGE = 1000;

/** Supabase returns at most 1000 rows per request. */
async function pages<T>(
  page: (from: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await page(from);
    if (error) throw new Error(`queue lookup failed: ${error.message}`);
    rows.push(...((data ?? []) as T[]));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}

function queueStore(userId: string): BrokerMailDeps["queue"] {
  return {
    knownIds: async () => {
      const ids = new Set<string>();
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabase
          .from("broker_email_queue")
          .select("gmail_message_id")
          .eq("user_id", userId)
          .order("gmail_message_id")
          .range(from, from + PAGE - 1);
        if (error) throw new Error(`queue lookup failed: ${error.message}`);
        for (const row of data ?? []) ids.add(row.gmail_message_id);
        if (!data || data.length < PAGE) break;
      }
      return ids;
    },
    enqueue: async (rows) => {
      const { error } = await supabase
        .from("broker_email_queue")
        .upsert(rows.map((r) => ({ ...r, user_id: userId })), { onConflict: "user_id,gmail_message_id", ignoreDuplicates: true });
      if (error) throw new Error(`enqueue failed: ${error.message}`);
    },
    claim: async () => {
      const { data, error } = await supabase.rpc("claim_broker_email", { p_user_id: userId });
      if (error) throw new Error(`claim failed: ${error.message}`);
      const row = (data as QueueRow[] | null)?.[0];
      return row ?? null;
    },
    update: async (id, patch: QueuePatch) => {
      const { kind, message_id_hash, import_id, payload, status, code } = patch;
      const update: Record<string, unknown> = { status, code, updated_at: new Date().toISOString() };
      if (kind !== undefined) update.kind = kind;
      if (message_id_hash !== undefined) update.message_id_hash = message_id_hash;
      if (import_id !== undefined) update.import_id = import_id;
      if (payload !== undefined) update.payload = payload;
      const { error } = await supabase.from("broker_email_queue").update(update).eq("id", id);
      if (error) throw new Error(`queue update failed: ${error.message}`);
    },
    hashTaken: async (hash, exceptId) => {
      const { data, error } = await supabase
        .from("broker_email_queue")
        .select("id")
        .eq("user_id", userId)
        .eq("message_id_hash", hash)
        .neq("id", exceptId)
        .limit(1);
      if (error) throw new Error(`queue lookup failed: ${error.message}`);
      return (data ?? []).length > 0;
    },
    resolvedNames: async () => {
      const rows = await pages<{ payload: QueueRow["payload"] }>((from) =>
        supabase
          .from("broker_email_queue")
          .select("payload, updated_at, id")
          .eq("user_id", userId)
          .not("payload->>identity_key", "is", null)
          .order("updated_at")
          .order("id")
          .range(from, from + PAGE - 1),
      );
      const names = new Map<string, string>();
      for (const { payload } of rows) {
        if (payload?.name && payload?.identity_key) names.set(String(payload.name).trim().toLowerCase(), payload.identity_key);
      }
      return names;
    },
    releaseWaiting: async (names) => {
      const rows = await pages<{ id: string; payload: QueueRow["payload"] }>((from) =>
        supabase
          .from("broker_email_queue")
          .select("id, payload")
          .eq("user_id", userId)
          .eq("status", "waiting")
          .eq("code", "unknown_security")
          .order("id")
          .range(from, from + PAGE - 1),
      );
      const ready = rows.filter((r) => r.payload?.name && names.has(String(r.payload.name).trim().toLowerCase()));
      for (const r of ready) {
        const { error: updateError } = await supabase
          .from("broker_email_queue")
          .update({ status: "pending", code: null, updated_at: new Date().toISOString() })
          .eq("id", r.id);
        if (updateError) throw new Error(`queue update failed: ${updateError.message}`);
      }
      return ready.length;
    },
  };
}

async function indmoneyRows(userId: string): Promise<StoredIndmoneyRow[]> {
  const { data: assets, error } = await supabase
    .from("assets")
    .select("identity_key")
    .eq("user_id", userId)
    .eq("asset_class", "us_stock");
  if (error) throw new Error(`asset lookup failed: ${error.message}`);
  const ledger = await fetchExistingLedger(userId, (assets ?? []).map((a) => a.identity_key as string));
  return ledger.map((r) => ({
    identity_key: r.identity_key,
    txn_date: r.txn_date,
    txn_type: r.txn_type ?? "",
    units: r.units,
    source_kind: r.source_kind ?? "",
    account_ref: r.account_ref,
  }));
}

/**
 * Which app and process read the password, and its shape. Written to
 * price_source_status, which every signed-in user can read, so nothing derived
 * from the password beyond its length and shape may go in it.
 */
export function passwordDiagnostic(password: string, processEnv: NodeJS.ProcessEnv, startedAt: Date): string {
  const shape = password === "" ? "empty" : /^[A-Z]{5}\d{4}[A-Z]$/.test(password) ? "pan-shaped" : "not-pan-shaped";
  return [
    `app=${processEnv.WEBSITE_SITE_NAME ?? "unknown"}`,
    `instance=${(processEnv.WEBSITE_INSTANCE_ID ?? "unknown").slice(0, 8)}`,
    `started=${startedAt.toISOString()}`,
    `password=${shape}`,
    `length=${password.length}`,
  ].join(" ");
}

const PROCESS_STARTED = new Date(Date.now() - process.uptime() * 1000);

/** A PAN is upper-case letters and digits; this forgives case and stray spaces in the setting. */
export const investorPan = () => (env.investorPan || env.growwPdfPassword).trim().toUpperCase();

/**
 * An emailed statement must be the kind its sender sends and belong to the
 * owner's PAN. The Groww password diagnostic is not written: a statement's
 * password is whatever the owner chose when requesting it.
 */
export async function importStatement(userId: string, bytes: Uint8Array, kind: StatementKind, password?: string): Promise<ImportResult> {
  const pan = investorPan();
  if (!pan) return { status: 400, body: { success: false, code: "no_pan", error: "INVESTOR_PAN is not set, so a statement's owner cannot be checked." } };
  return runStatementImport(
    { userId, bytes, password: password ?? pan, commit: true, expect: kind === "cams_cas" ? "cas_detailed" : "cdsl_cas", ownerPan: pan },
    {
      parse: parseCasPdf,
      fetchExisting: fetchExistingLedger,
      commit: commitStatementImport,
      commitCdsl: commitCdslStatement,
      accountSecret: env.cdslAccountSecret,
      fx: usdInrLookup(),
    },
  );
}

function realDeps(userId: string, labelId: string): BrokerMailDeps {
  const fx = usdInrLookup();
  const owners = env.brokerOwnerAddresses;
  const password = investorPan();
  return {
    listLabelMessages: () => listMessageIdsWithLabel(labelId),
    internalDate: getMessageInternalDate,
    fetchMail: getBrokerMessage,
    fetchAttachment: getAttachmentBytes,
    ownerAddresses: async () => [await getMailboxAddress(), ...owners],
    queue: queueStore(userId),
    indmoneyRows: () => indmoneyRows(userId),
    importContractNote: async (bytes) => {
      const result = await runStatementImport(
        { userId, bytes, password, commit: true, expect: "groww_contract_note" },
        { parse: parseCasPdf, fetchExisting: fetchExistingLedger, commit: commitStatementImport, fx },
      );
      const badPassword = result.status === 400 && result.body.code === "bad_password";
      await recordSourceResult(PASSWORD_SOURCE, badPassword ? passwordDiagnostic(password, process.env, PROCESS_STARTED) : null);
      return result;
    },
    importStatement: (bytes, kind, given) => importStatement(userId, bytes, kind, given),
    commit: (payload) => commitStatementImport(userId, payload),
    fx,
    now: () => new Date(),
  };
}

/**
 * Skips quietly until Gmail and the label are set up; once the label exists,
 * every run records success or failure so a dead token shows on the page
 * instead of looking like a quiet week.
 */
export async function runBrokerMailPickup(): Promise<void> {
  const started = await startBrokerMailPickup();
  if (started.status === "started") await started.done;
}

/** The timer's run: only when the last attempt is over 6 hours old ("Check now" runs at once). */
export async function runScheduledBrokerMailPickup(
  deps: { statuses: typeof getSourceStatuses; run: () => Promise<void>; now: () => Date } = {
    statuses: getSourceStatuses,
    run: runBrokerMailPickup,
    now: () => new Date(),
  },
): Promise<boolean> {
  const [status] = (await deps.statuses(SOURCE)).filter((s) => s.source === SOURCE);
  const lastTry = Math.max(status?.lastSuccess?.getTime() ?? 0, status?.lastError?.getTime() ?? 0);
  if (deps.now().getTime() - lastTry < SCHEDULED_EVERY_MS) return false;
  await deps.run();
  return true;
}

export type PickupStart =
  | { status: "started"; done: Promise<void> }
  | { status: "busy" }
  | { status: "not_set_up" };

/**
 * Claims the run and returns as soon as it is claimed, so a request can answer
 * without waiting for a run that may take minutes. `done` never rejects.
 */
export async function startBrokerMailPickup(): Promise<PickupStart> {
  const apiKey = env.gmailTargetUserApiKey;
  if (!env.runScheduledJobs || !isGmailFullyAuthed() || !apiKey) return { status: "not_set_up" };
  if (!(await claimLease("broker-email", LEASE_MS))) return { status: "busy" };
  const done = pickup(apiKey)
    .catch(() => console.error("[broker-mail] run failed"))
    .finally(() => releaseLease("broker-email").catch(() => console.error("[broker-mail] lease release failed")));
  return { status: "started", done };
}

/** The account whose Gmail the pickup reads; only it may start or retry runs. */
export async function brokerMailOwnerId(): Promise<string | null> {
  if (!env.gmailTargetUserApiKey) return null;
  return (await getUserByApiKey(env.gmailTargetUserApiKey))?.id ?? null;
}

async function pickup(apiKey: string): Promise<void> {
  let labelId: string;
  try {
    labelId = await getLabelIdByName(env.gmailInvestmentsLabelName);
  } catch {
    await recordSourceResult(SOURCE, "label missing");
    return;
  }
  try {
    const user = await getUserByApiKey(apiKey);
    if (!user) throw new Error("no user for GMAIL_TARGET_USER_API_KEY");
    const result = await runBrokerMail(realDeps(user.id, labelId));
    await recordSourceResult(SOURCE, null);
    if (result.enqueued + result.processed > 0) {
      console.log(`[broker-mail] queued ${result.enqueued}, processed ${result.processed}`);
    }
    if (result.imported > 0) await backfillAfterImport(user.id).catch(() => console.error("[broker-mail] price backfill failed"));
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    await recordSourceResult(SOURCE, message);
    console.error("[broker-mail] run failed:", message.slice(0, 200));
  }
}

/**
 * Imports one statement email that the PAN did not open, with the password the
 * owner typed for it. The password is used for this call only: never stored,
 * logged or written to the queue.
 */
export async function importStatementWithPassword(
  userId: string,
  queueId: string,
  password: string,
): Promise<{ status: QueuePatch["status"]; code: string | null } | null> {
  const { data, error } = await supabase
    .from("broker_email_queue")
    .select("id, gmail_message_id, internal_date, status, code, first_attempt_at, message_id_hash, payload")
    .eq("id", queueId)
    .eq("user_id", userId)
    .eq("status", "failed")
    .eq("code", "statement_password")
    .maybeSingle();
  if (error) throw new Error("queue lookup failed");
  if (!data) return null;
  const row = data as QueueRow;
  const patch = await importStatementRow(row, {
    fetchMail: getBrokerMessage,
    fetchAttachment: getAttachmentBytes,
    importStatement: (bytes, kind, given) => importStatement(userId, bytes, kind, given),
  }, password);
  await queueStore(userId).update(row.id, patch);
  if (patch.status === "imported") {
    backfillAfterImport(userId).catch(() => console.error("[broker-mail] price backfill failed"));
  }
  return { status: patch.status, code: patch.code };
}
