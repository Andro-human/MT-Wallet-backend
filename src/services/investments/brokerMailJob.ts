import {
  classify,
  decodeWords,
  exchangeDate,
  hashMessageId,
  parseIndmoneyDividend,
  parseIndmoneyOrder,
  verifySender,
  type IndmoneyDividend,
  type IndmoneyOrder,
  type MailHeader,
  type MailKind,
} from "./brokerMail.js";
import { indmoneyMatchKey, usAsset, type FxLookup } from "./brokerNormalize.js";
import type { NormalizedImport, NormalizedTransaction } from "./casNormalize.js";
import type { ImportResult } from "./importService.js";
import { multiplyDecimal, toScaled, fromScaled } from "./units.js";

export type QueueStatus = "pending" | "processing" | "imported" | "skipped" | "waiting" | "failed";

export interface QueuePayload {
  verified?: boolean;
  kind?: MailKind;
  sent_at?: string;
  order?: IndmoneyOrder;
  dividend?: IndmoneyDividend;
  /** The security's name as the email prints it; the key the owner's pick is remembered under. */
  name?: string;
  /** Set only by the owner's pick. It alone teaches other emails what a name means. */
  identity_key?: string;
  /**
   * Matched from an export trade for this one email. Never reused for other
   * emails: a wrong match would otherwise misbook every later email with
   * this name, beyond any export's reach to correct.
   */
  learned_identity_key?: string;
}

export interface QueueRow {
  id: string;
  gmail_message_id: string;
  internal_date: string;
  status: QueueStatus;
  code: string | null;
  first_attempt_at: string | null;
  message_id_hash: string | null;
  payload: QueuePayload;
}

export interface QueuePatch {
  status: QueueStatus;
  code: string | null;
  kind?: MailKind;
  message_id_hash?: string;
  import_id?: string | null;
  payload?: QueuePayload;
}

export interface FetchedMail {
  internalDate: Date;
  headers: MailHeader[];
  html: string | null;
  pdfs: { attachmentId: string; size: number }[];
}

export interface StoredIndmoneyRow {
  identity_key: string;
  txn_date: string;
  txn_type: string;
  units: string | null;
  source_kind: string;
  account_ref: string;
}

export interface BrokerMailDeps {
  listLabelMessages: () => Promise<string[]>;
  internalDate: (gmailId: string) => Promise<Date>;
  fetchMail: (gmailId: string) => Promise<FetchedMail>;
  fetchAttachment: (gmailId: string, attachmentId: string) => Promise<Uint8Array>;
  ownerAddresses: () => Promise<string[]>;
  queue: {
    knownIds: () => Promise<Set<string>>;
    enqueue: (rows: { gmail_message_id: string; internal_date: string }[]) => Promise<void>;
    claim: () => Promise<QueueRow | null>;
    update: (id: string, patch: QueuePatch) => Promise<void>;
    hashTaken: (hash: string, exceptId: string) => Promise<boolean>;
    /** name (lower case) → identity_key, from rows whose security was learned or picked. */
    resolvedNames: () => Promise<Map<string, string>>;
    /** Returns to pending every row waiting on a name that now resolves. */
    releaseWaiting: (names: Map<string, string>) => Promise<number>;
  };
  indmoneyRows: () => Promise<StoredIndmoneyRow[]>;
  importContractNote: (bytes: Uint8Array) => Promise<ImportResult>;
  /** Without a password, the configured PAN opens it. */
  importStatement: (bytes: Uint8Array, kind: StatementKind, password?: string) => Promise<ImportResult>;
  commit: (payload: NormalizedImport) => Promise<{ import_id: string; added: number; skipped: number; upgraded?: number }>;
  fx: FxLookup;
  now: () => Date;
}

class TransientError extends Error {}

export type StatementKind = "cams_cas" | "cdsl_cas";
export const isStatementKind = (kind: MailKind | undefined): kind is StatementKind => kind === "cams_cas" || kind === "cdsl_cas";

const MAX_PDF_BYTES = 3.5 * 1024 * 1024;
const RUN_BUDGET_MS = 5 * 60 * 1000;
const GIVE_UP_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;
const UNIT_MATCH = toScaled("0.000001");

const final = (status: QueueStatus, code: string | null, extra: Partial<QueuePatch> = {}): QueuePatch => ({ status, code, ...extra });
const nameKey = (name: string) => name.trim().toLowerCase();
const headerValue = (headers: MailHeader[], name: string) => headers.find((h) => h.name.toLowerCase() === name)?.value ?? null;
const dayDiff = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS;
const unitsClose = (a: string | null, b: string) => a !== null && (toScaled(a) - toScaled(b) <= UNIT_MATCH && toScaled(b) - toScaled(a) <= UNIT_MATCH);

/** Maps runStatementImport's answer for an emailed contract note to a final queue state. */
export function contractNoteOutcome(result: ImportResult): QueuePatch {
  if (result.status === 200 && "import_id" in result.body) {
    const { added, upgraded, import_id } = result.body;
    return added + upgraded === 0 ? final("skipped", "already_imported") : final("imported", null, { import_id });
  }
  if (result.status === 422) return final("failed", result.body.refusals[0]?.code ?? "refused");
  if (result.status === 400) {
    if (result.body.code === "no_stock_trades") return final("skipped", "no_stock_trades");
    if (result.body.code === "fx_unavailable") throw new TransientError("fx_unavailable");
    return final("failed", result.body.code);
  }
  return final("failed", "unexpected_result");
}

function splitIdentity(identityKey: string): { exchange: string; symbol: string } | null {
  const m = /^ticker:([A-Z]+):([A-Z0-9.]+)$/.exec(identityKey);
  return m ? { exchange: m[1], symbol: m[2] } : null;
}

/**
 * The export's trade for an emailed order: same side and exchange-clock date,
 * fractional shares within 1e-6, and only one security fits. A whole number
 * of shares is too common to identify a trade by.
 */
export function learnIdentity(order: IndmoneyOrder, sentAt: Date, stored: StoredIndmoneyRow[]): string | null {
  if (!order.shares.includes(".") || /\.0*$/.test(order.shares)) return null;
  const side = order.side === "BUY" ? "buy" : "sell";
  const signed = side === "sell" ? `-${order.shares}` : order.shares;
  const ids = new Set(
    stored
      .filter((r) => {
        if (r.source_kind !== "indmoney_trades" || r.txn_type !== side || !unitsClose(r.units, signed)) return false;
        const exchange = splitIdentity(r.identity_key)?.exchange ?? "US";
        return r.txn_date === exchangeDate(sentAt, exchange);
      })
      .map((r) => r.identity_key),
  );
  return ids.size === 1 ? [...ids][0] : null;
}

function coveredByExport(identityKey: string, date: string, units: string, stored: StoredIndmoneyRow[]): boolean {
  return stored.some(
    (r) => r.source_kind === "indmoney_trades" && r.identity_key === identityKey && r.txn_type === "buy"
      && dayDiff(r.txn_date, date) <= 1 && unitsClose(r.units, units),
  );
}

function accountRef(stored: StoredIndmoneyRow[]): string {
  const latest = stored.filter((r) => r.source_kind === "indmoney_trades").sort((a, b) => b.txn_date.localeCompare(a.txn_date))[0];
  return latest?.account_ref ?? "INDMONEY";
}

/**
 * An INDmoney buy email: the trade at price x shares and the rest of the
 * amount as commission. Rows carry the export's match_key, so importing the
 * trades report later replaces them with its exact figures.
 */
export async function orderRows(
  order: IndmoneyOrder,
  identityKey: string,
  sentAt: Date,
  hash: string,
  stored: StoredIndmoneyRow[],
  fx: FxLookup,
): Promise<NormalizedImport | QueuePatch> {
  const id = splitIdentity(identityKey);
  if (!id) return final("failed", "bad_identity");
  const date = exchangeDate(sentAt, id.exchange);
  if (coveredByExport(identityKey, date, order.shares, stored)) return final("skipped", "covered_by_export");

  const trade = multiplyDecimal(order.price, order.shares, 2);
  let commission = toScaled(order.amount) - toScaled(trade);
  // The printed price is rounded to the cent, so a commission-free fill can
  // come out a little below zero.
  const rounding = toScaled(multiplyDecimal(order.shares, "0.005", 8)) + toScaled("0.01");
  if (commission < 0n && -commission <= rounding) commission = 0n;
  if (commission < 0n || commission * 100n > toScaled(order.amount)) return final("failed", "commission_out_of_range");

  const rate = (await fx([date])).get(date);
  if (!rate) throw new TransientError("fx_unavailable");
  const account = accountRef(stored);
  // Unique per email: two identical buys on one day must stay two rows. The
  // export finds this key through adoptEmailMatchKeys, not by equality.
  const match = `${indmoneyMatchKey(date, id.exchange, id.symbol, "buy", order.shares)}|e:${hash}`;
  const key = `indmoney-email|${hash}`;
  const base = {
    identity_key: identityKey,
    account_ref: account,
    txn_date: date,
    currency: "USD" as const,
    fx_rate: rate.rate,
    fx_rate_date: rate.rate_date,
  };
  const transactions: NormalizedTransaction[] = [
    {
      ...base,
      txn_type: "buy",
      raw_type: "Buy",
      description: "INDmoney order email",
      units: order.shares,
      price: order.price,
      amount: trade,
      amount_inr: multiplyDecimal(trade, rate.rate, 2),
      source_key: key,
      match_key: match,
    },
  ];
  if (commission > 0n) {
    const fee = fromScaled(commission);
    transactions.push({
      ...base,
      txn_type: "fee",
      raw_type: "COMMISSION",
      description: "INDmoney order email",
      units: null,
      price: null,
      amount: fee,
      amount_inr: multiplyDecimal(fee, rate.rate, 2),
      source_key: `${key}|commission`,
      match_key: `${match}|commission`,
    });
  }
  return emailImport(account, date, usAsset(id.exchange, id.symbol, order.name), transactions);
}

export async function dividendRows(
  dividend: IndmoneyDividend,
  identityKey: string,
  hash: string,
  stored: StoredIndmoneyRow[],
  fx: FxLookup,
): Promise<NormalizedImport | QueuePatch> {
  const id = splitIdentity(identityKey);
  if (!id) return final("failed", "bad_identity");
  const rate = (await fx([dividend.payDate])).get(dividend.payDate);
  if (!rate) throw new TransientError("fx_unavailable");
  const account = accountRef(stored);
  return emailImport(account, dividend.payDate, usAsset(id.exchange, id.symbol, dividend.name), [
    {
      identity_key: identityKey,
      account_ref: account,
      txn_date: dividend.payDate,
      txn_type: "dividend_payout",
      raw_type: "DIVIDEND",
      description: "INDmoney dividend email",
      units: null,
      price: null,
      amount: dividend.amount,
      currency: "USD",
      fx_rate: rate.rate,
      fx_rate_date: rate.rate_date,
      amount_inr: multiplyDecimal(dividend.amount, rate.rate, 2),
      source_key: `indmoney-email|${hash}`,
      // A resent copy carries a new Message-ID; this keeps it from being a second dividend.
      match_key: `indmoney-div|${dividend.payDate}|${id.exchange}:${id.symbol}|${dividend.amount}`,
    },
  ]);
}

function emailImport(account: string, date: string, asset: ReturnType<typeof usAsset>, transactions: NormalizedTransaction[]): NormalizedImport {
  return {
    source_kind: "indmoney_email",
    account_ref: account,
    period_start: date,
    period_end: date,
    assets: [asset],
    transactions,
    observations: [],
  };
}

/** Maps an emailed statement's import to a final queue state. A password failure waits for the owner to supply one. */
export function statementOutcome(result: ImportResult): QueuePatch {
  if (result.status === 200 && "import_id" in result.body) {
    const { added, upgraded, import_id } = result.body;
    return added + upgraded === 0 ? final("skipped", "already_imported", { import_id }) : final("imported", null, { import_id });
  }
  if (result.status === 422) return final("failed", result.body.refusals[0]?.code ?? "refused");
  if (result.status === 400) {
    if (result.body.code === "bad_password") return final("failed", "statement_password");
    if (result.body.code === "not_detailed") return final("skipped", "not_detailed");
    return final("failed", result.body.code);
  }
  return final("failed", "unexpected_result");
}

/** Reads a statement row's single PDF from Gmail and imports it, with the owner's password for it when given. The file is never stored. */
export async function importStatementRow(
  row: QueueRow,
  deps: Pick<BrokerMailDeps, "fetchMail" | "fetchAttachment" | "importStatement">,
  password?: string,
): Promise<QueuePatch> {
  const kind = row.payload.kind;
  if (!isStatementKind(kind)) return final("failed", "no_payload");
  const mail = await deps.fetchMail(row.gmail_message_id);
  const pdf = mail.pdfs.length === 1 ? mail.pdfs[0] : null;
  if (!pdf || pdf.size > MAX_PDF_BYTES) return final("failed", "unexpected_attachments", { payload: row.payload });
  const bytes = await deps.fetchAttachment(row.gmail_message_id, pdf.attachmentId);
  return { ...statementOutcome(await deps.importStatement(bytes, kind, password)), payload: row.payload };
}

async function commitOutcome(deps: BrokerMailDeps, built: NormalizedImport | QueuePatch, payload: QueuePayload): Promise<QueuePatch> {
  if ("status" in built) return { ...built, payload };
  const written = await deps.commit(built);
  return written.added + (written.upgraded ?? 0) === 0
    ? final("skipped", "already_imported", { payload })
    : final("imported", null, { import_id: written.import_id, payload });
}

async function resolveAndWrite(deps: BrokerMailDeps, payload: QueuePayload, names: Map<string, string>, hash: string): Promise<QueuePatch> {
  const stored = await deps.indmoneyRows();
  if (payload.order) {
    const order = payload.order;
    if (order.side !== "BUY" || order.orderType !== "Market") return final("waiting", "no_parser", { payload });
    const sentAt = new Date(payload.sent_at!);
    const known = payload.identity_key ?? names.get(nameKey(order.name));
    const learned = known ? undefined : (payload.learned_identity_key ?? learnIdentity(order, sentAt, stored) ?? undefined);
    const identity = known ?? learned;
    if (!identity) return final("waiting", "unknown_security", { payload });
    const resolved: QueuePayload = known ? { ...payload, identity_key: known } : { ...payload, learned_identity_key: learned };
    return commitOutcome(deps, await orderRows(order, identity, sentAt, hash, stored, deps.fx), resolved);
  }
  if (payload.dividend) {
    const identity = payload.identity_key ?? names.get(nameKey(payload.dividend.name));
    if (!identity) return final("waiting", "unknown_security", { payload });
    const resolved = { ...payload, identity_key: identity };
    return commitOutcome(deps, await dividendRows(payload.dividend, identity, hash, stored, deps.fx), resolved);
  }
  return final("failed", "no_payload");
}

export async function processRow(row: QueueRow, deps: BrokerMailDeps, names: Map<string, string>): Promise<QueuePatch> {
  if (row.payload.verified && row.message_id_hash) {
    if (isStatementKind(row.payload.kind)) return importStatementRow(row, deps);
    return resolveAndWrite(deps, row.payload, names, row.message_id_hash);
  }

  const mail = await deps.fetchMail(row.gmail_message_id);
  const verified = verifySender(mail.headers, await deps.ownerAddresses());
  if (!verified.ok) return final("skipped", verified.code);

  const subject = decodeWords(headerValue(mail.headers, "subject") ?? "");
  const kind = classify(verified.sender, subject);
  const messageId = headerValue(mail.headers, "message-id");
  if (!messageId) return final("failed", "no_message_id", { kind });
  const hash = hashMessageId(messageId);
  if (await deps.queue.hashTaken(hash, row.id)) return final("skipped", "duplicate", { kind });
  const sent = new Date(headerValue(mail.headers, "date") ?? "");
  if (Number.isNaN(sent.getTime()) || Math.abs(sent.getTime() - mail.internalDate.getTime()) > 60 * 60 * 1000) {
    return final("failed", "date_mismatch", { kind, message_id_hash: hash });
  }
  const tagged = { kind, message_id_hash: hash };

  if (kind === "groww_contract_note") {
    const pdf = mail.pdfs.length === 1 ? mail.pdfs[0] : null;
    if (!pdf || pdf.size > MAX_PDF_BYTES) return final("failed", "unexpected_attachments", tagged);
    return { ...contractNoteOutcome(await deps.importContractNote(await deps.fetchAttachment(row.gmail_message_id, pdf.attachmentId))), ...tagged };
  }
  if (isStatementKind(kind)) {
    const pdf = mail.pdfs.length === 1 ? mail.pdfs[0] : null;
    if (!pdf || pdf.size > MAX_PDF_BYTES) return final("failed", "unexpected_attachments", tagged);
    const payload: QueuePayload = { verified: true, kind, sent_at: sent.toISOString() };
    const bytes = await deps.fetchAttachment(row.gmail_message_id, pdf.attachmentId);
    return { ...statementOutcome(await deps.importStatement(bytes, kind)), payload, ...tagged };
  }
  if (kind === "other") return final("skipped", "other", tagged);

  const html = mail.html ?? "";
  const payload: QueuePayload = { verified: true, kind, sent_at: sent.toISOString() };
  if (kind === "indmoney_order") {
    const order = parseIndmoneyOrder(subject, html);
    if (!order) return final("failed", "unparsed", tagged);
    Object.assign(payload, { order, name: order.name });
  } else {
    const dividend = parseIndmoneyDividend(subject, html);
    if (!dividend) return final("failed", "unparsed", tagged);
    Object.assign(payload, { dividend, name: dividend.name });
  }
  return { ...(await resolveAndWrite(deps, payload, names, hash)), ...tagged };
}

/**
 * One run: enqueue every labelled email not yet queued, release rows whose
 * security is now known, then work through pending rows oldest first until
 * the queue is empty or the run's time is up. Transient failures go back to
 * pending; a row still failing a day after its first attempt is marked failed.
 */
export async function runBrokerMail(deps: BrokerMailDeps): Promise<{ enqueued: number; processed: number; imported: number }> {
  const started = deps.now().getTime();
  const known = await deps.queue.knownIds();
  const fresh = (await deps.listLabelMessages()).filter((id) => !known.has(id));
  const rows: { gmail_message_id: string; internal_date: string }[] = [];
  for (const id of fresh) rows.push({ gmail_message_id: id, internal_date: (await deps.internalDate(id)).toISOString() });
  if (rows.length > 0) await deps.queue.enqueue(rows);

  let names = await deps.queue.resolvedNames();
  await deps.queue.releaseWaiting(names);

  let processed = 0;
  let imported = 0;
  while (deps.now().getTime() - started < RUN_BUDGET_MS) {
    const row = await deps.queue.claim();
    if (!row) break;
    let patch: QueuePatch;
    try {
      patch = await processRow(row, deps, names);
    } catch (err) {
      const firstAttempt = row.first_attempt_at ? Date.parse(row.first_attempt_at) : started;
      const code = err instanceof TransientError ? err.message : "transient_error";
      patch = deps.now().getTime() - firstAttempt > GIVE_UP_MS ? final("failed", code) : final("pending", code);
    }
    await deps.queue.update(row.id, patch);
    if (patch.payload?.identity_key) names = await deps.queue.resolvedNames();
    processed++;
    if (patch.status === "imported") imported++;
  }
  return { enqueued: rows.length, processed, imported };
}
