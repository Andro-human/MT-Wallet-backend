import { test } from "node:test";
import assert from "node:assert/strict";
import {
  contractNoteOutcome,
  importStatementRow,
  learnIdentity,
  orderRows,
  runBrokerMail,
  statementOutcome,
  type BrokerMailDeps,
  type FetchedMail,
  type QueuePatch,
  type QueueRow,
  type StoredIndmoneyRow,
} from "./brokerMailJob.js";
import { adoptEmailMatchKeys, type FxLookup } from "./brokerNormalize.js";
import type { IndmoneyOrder } from "./brokerMail.js";
import type { NormalizedImport, NormalizedTransaction } from "./casNormalize.js";

const fx: FxLookup = async (dates) => new Map(dates.map((d) => [d, { rate: "90", rate_date: d }]));
const nvda: IndmoneyOrder = { side: "BUY", name: "Acme Corp", amount: "244.51", price: "98.77", shares: "2.468136", orderType: "Market" };
const SENT = new Date("2026-05-11T19:39:04Z");
const exportRow = (over: Partial<StoredIndmoneyRow> = {}): StoredIndmoneyRow => ({
  identity_key: "ticker:US:ACME",
  txn_date: "2026-05-11",
  txn_type: "buy",
  units: "2.46813579",
  source_kind: "indmoney_trades",
  account_ref: "INDMONEY GLOBAL",
  ...over,
});

test("contract note results map to final queue states; FX trouble is retried", () => {
  assert.deepEqual(contractNoteOutcome({ status: 200, body: { success: true, import_id: "i1", added: 3, skipped: 0, upgraded: 2 } }), {
    status: "imported", code: null, import_id: "i1",
  });
  assert.deepEqual(contractNoteOutcome({ status: 200, body: { success: true, import_id: "i2", added: 0, skipped: 5, upgraded: 0 } }), {
    status: "skipped", code: "already_imported",
  });
  assert.equal(contractNoteOutcome({ status: 400, body: { success: false, code: "no_stock_trades", error: "" } }).status, "skipped");
  assert.deepEqual(contractNoteOutcome({ status: 400, body: { success: false, code: "bad_password", error: "" } }), { status: "failed", code: "bad_password" });
  assert.deepEqual(
    contractNoteOutcome({ status: 422, body: { success: false, code: "refused", refusals: [{ code: "key_mismatch", message: "" }] } }),
    { status: "failed", code: "key_mismatch" },
  );
  assert.throws(() => contractNoteOutcome({ status: 400, body: { success: false, code: "fx_unavailable", error: "" } }));
});

test("an order email's commission is the amount less price times shares", async () => {
  const built = (await orderRows(nvda, "ticker:US:ACME", SENT, "h1", [], fx)) as NormalizedImport;
  const [trade, fee] = built.transactions;
  assert.equal(trade.amount, "243.78");
  assert.equal(trade.txn_date, "2026-05-11");
  assert.equal(trade.match_key, "indmoney|2026-05-11|US:ACME|buy|2.468136|e:h1");
  assert.equal(trade.source_key, "indmoney-email|h1");
  assert.equal(trade.amount_inr, "21940.2");
  assert.equal(fee.amount, "0.73");
  assert.equal(fee.match_key, `${trade.match_key}|commission`);
  assert.equal(built.source_kind, "indmoney_email");
});

test("a commission above 1% of the amount is refused", async () => {
  const r = await orderRows({ ...nvda, amount: "250" }, "ticker:US:ACME", SENT, "h1", [], fx);
  assert.deepEqual(r, { status: "failed", code: "commission_out_of_range" });
  const negative = await orderRows({ ...nvda, amount: "243" }, "ticker:US:ACME", SENT, "h1", [], fx);
  assert.equal("status" in negative && negative.code, "commission_out_of_range");
});

test("an order already in the export is skipped as covered, even a day apart", async () => {
  assert.deepEqual(await orderRows(nvda, "ticker:US:ACME", SENT, "h1", [exportRow({ txn_date: "2026-05-12" })], fx), {
    status: "skipped", code: "covered_by_export",
  });
});

test("the email's account follows the latest export row", async () => {
  const built = (await orderRows(nvda, "ticker:US:ACME", new Date("2026-12-02T15:00:00Z"), "h1", [exportRow()], fx)) as NormalizedImport;
  assert.equal(built.account_ref, "INDMONEY GLOBAL");
});

test("a security is learned only from exactly one matching export trade on the same day", () => {
  assert.equal(learnIdentity(nvda, SENT, [exportRow()]), "ticker:US:ACME");
  assert.equal(learnIdentity(nvda, SENT, []), null);
  assert.equal(learnIdentity(nvda, SENT, [exportRow(), exportRow({ identity_key: "ticker:US:VTI" })]), null);
  assert.equal(learnIdentity(nvda, SENT, [exportRow({ units: "1.3588" })]), null);
  assert.equal(learnIdentity(nvda, SENT, [exportRow({ txn_date: "2026-05-12" })]), null);
  assert.equal(learnIdentity({ ...nvda, shares: "1" }, SENT, [exportRow({ units: "1" })]), null);
});

test("a commission-free fill a fraction of a cent below zero is clamped, not refused", async () => {
  const built = (await orderRows({ ...nvda, amount: "243.77" }, "ticker:US:ACME", SENT, "h1", [], fx)) as NormalizedImport;
  assert.equal(built.transactions.length, 1);
  assert.equal(built.transactions[0].amount, "243.78");
});

test("a dividend carries a match_key so a resent copy is not a second dividend", async () => {
  const { dividendRows } = await import("./brokerMailJob.js");
  const built = (await dividendRows({ name: "x", amount: "0.27", payDate: "2026-06-19" }, "ticker:US:VXUS", "h1", [], fx)) as NormalizedImport;
  assert.equal(built.transactions[0].match_key, "indmoney-div|2026-06-19|US:VXUS|0.27");
});

const emailRow = (key: string, units = "2.46813600") => ({
  source_key: `indmoney-email|${key}`, identity_key: "ticker:US:ACME", txn_date: "2026-05-11", txn_type: "buy", units,
  source_kind: "indmoney_email", match_key: `indmoney|2026-05-11|US:ACME|buy|2.468136|e:${key}`,
});
const exportTrade = (n: number): NormalizedTransaction => ({
  identity_key: "ticker:US:ACME", account_ref: "A", txn_date: "2026-05-11", txn_type: "buy", raw_type: "Buy", description: null,
  units: "2.46813579", price: "1", amount: "1", currency: "USD", amount_inr: "1", source_key: `x|${n}`,
  match_key: "indmoney|2026-05-11|US:ACME|buy|2.468136",
});

test("two identical buys on one day pair one to one with two email rows", () => {
  const out = adoptEmailMatchKeys([exportTrade(0), exportTrade(1)], [emailRow("a"), emailRow("b")]);
  assert.deepEqual(out.map((t) => t.match_key), [emailRow("a").match_key, emailRow("b").match_key]);
  const one = adoptEmailMatchKeys([exportTrade(0), exportTrade(1)], [emailRow("a")]);
  assert.deepEqual(one.map((t) => t.match_key), [emailRow("a").match_key, exportTrade(1).match_key]);
});

test("a trade an earlier export stored leaves a later email for the repeat trade", () => {
  const storedExport = { ...emailRow("a"), source_key: "x|0", source_kind: "indmoney_trades" };
  const out = adoptEmailMatchKeys([exportTrade(0), exportTrade(1)], [storedExport, emailRow("b")]);
  assert.deepEqual(out.map((t) => t.match_key), [exportTrade(0).match_key, emailRow("b").match_key]);
});

test("a later report keeps a stored trade's key even at a new price, and a repeat trade stays new", () => {
  const storedExport = { ...emailRow("a"), units: "2.46813579", source_key: "old|0", source_kind: "indmoney_trades" };
  const fee = { ...exportTrade(0), txn_type: "fee", units: null, source_key: "x|0|commission", match_key: `${exportTrade(0).match_key}|commission` };
  const out = adoptEmailMatchKeys([exportTrade(0), fee, exportTrade(1)], [storedExport]);
  assert.deepEqual(out.map((t) => t.source_key), ["old|0", "old|0|commission", "x|1"]);
});

test("an email commission the export does not have is replaced by a zero fee", () => {
  const emailFee = { ...emailRow("a"), source_key: "indmoney-email|a|commission", txn_type: "fee", units: null, match_key: `${emailRow("a").match_key}|commission` };
  const out = adoptEmailMatchKeys([exportTrade(0)], [emailRow("a"), emailFee]);
  assert.equal(out.length, 2);
  assert.deepEqual([out[1].txn_type, out[1].amount, out[1].source_key, out[1].match_key], ["fee", "0", "x|0|commission", emailFee.match_key]);
  assert.equal(adoptEmailMatchKeys([exportTrade(0)], [emailRow("a")]).length, 1);
});

test("an export trade takes the email row's match_key so it replaces it", () => {
  const incoming: NormalizedTransaction[] = [
    { identity_key: "ticker:US:ACME", account_ref: "A", txn_date: "2026-05-12", txn_type: "buy", raw_type: "Buy", description: null, units: "2.46813579", price: "1", amount: "1", currency: "USD", amount_inr: "1", source_key: "x", match_key: "indmoney|2026-05-12|US:ACME|buy|2.468136" },
    { identity_key: "ticker:US:ACME", account_ref: "A", txn_date: "2026-05-12", txn_type: "fee", raw_type: "COMMISSION", description: null, units: null, price: null, amount: "1", currency: "USD", amount_inr: "1", source_key: "x|commission", match_key: "indmoney|2026-05-12|US:ACME|buy|2.468136|commission" },
  ];
  const stored = [{ source_key: "indmoney-email|h", identity_key: "ticker:US:ACME", txn_date: "2026-05-11", txn_type: "buy", units: "2.46813600", source_kind: "indmoney_email", match_key: "indmoney|2026-05-11|US:ACME|buy|2.468136" }];
  const out = adoptEmailMatchKeys(incoming, stored);
  assert.equal(out[0].match_key, "indmoney|2026-05-11|US:ACME|buy|2.468136");
  assert.equal(out[1].match_key, "indmoney|2026-05-11|US:ACME|buy|2.468136|commission");
  assert.deepEqual(adoptEmailMatchKeys(incoming, []), incoming);
});

const growwMail = (over: Partial<FetchedMail> = {}): FetchedMail => ({
  internalDate: new Date("2026-08-13T14:19:30Z"),
  headers: [
    { name: "Authentication-Results", value: "mx.google.com; dkim=pass header.i=@groww.in header.s=g1; dmarc=pass (p=QUARANTINE) header.from=groww.in" },
    { name: "DKIM-Signature", value: "v=1; d=groww.in; s=g1; h=From:To:Subject; b=x" },
    { name: "From", value: "Groww <noreply@groww.in>" },
    { name: "To", value: "owner@gmail.com" },
    { name: "Subject", value: "Report: Contract Note | 13-08-2026" },
    { name: "Date", value: "Thu, 13 Aug 2026 14:19:21 +0000" },
    { name: "Message-ID", value: "<note-1@ses.example>" },
  ],
  html: "<p>Contract note attached</p>",
  pdfs: [{ attachmentId: "att1", size: 200_000 }],
  ...over,
});

function fakeDeps(over: Partial<BrokerMailDeps> = {}) {
  const rows = new Map<string, QueueRow>();
  const updates: [string, QueuePatch][] = [];
  let clock = new Date("2026-12-01T10:00:00Z").getTime();
  const deps: BrokerMailDeps = {
    listLabelMessages: async () => ["g1"],
    internalDate: async () => new Date("2026-08-13T14:19:30Z"),
    fetchMail: async () => growwMail(),
    fetchAttachment: async () => new Uint8Array([1]),
    ownerAddresses: async () => ["owner@gmail.com"],
    queue: {
      knownIds: async () => new Set(rows.keys()),
      enqueue: async (r) => {
        for (const x of r) {
          rows.set(x.gmail_message_id, { id: x.gmail_message_id, gmail_message_id: x.gmail_message_id, internal_date: x.internal_date, status: "pending", code: null, first_attempt_at: null, message_id_hash: null, payload: {} });
        }
      },
      claim: async () => {
        const next = [...rows.values()].find((r) => r.status === "pending" && !updates.some(([id, p]) => id === r.id && p.status === "pending"));
        if (!next) return null;
        next.status = "processing";
        next.first_attempt_at ??= new Date(clock).toISOString();
        return { ...next };
      },
      update: async (id, patch) => {
        updates.push([id, patch]);
        const r = rows.get(id)!;
        Object.assign(r, { status: patch.status, code: patch.code });
        if (patch.payload) r.payload = patch.payload;
        if (patch.message_id_hash) r.message_id_hash = patch.message_id_hash;
      },
      hashTaken: async () => false,
      resolvedNames: async () => new Map(),
      releaseWaiting: async () => 0,
    },
    indmoneyRows: async () => [],
    importContractNote: async () => ({ status: 200, body: { success: true, import_id: "imp1", added: 2, skipped: 0, upgraded: 1 } }),
    importStatement: async () => ({ status: 200, body: { success: true, import_id: "imp3", added: 5, skipped: 0, upgraded: 0 } }),
    commit: async () => ({ import_id: "imp2", added: 2, skipped: 0 }),
    fx,
    now: () => new Date(clock),
    ...over,
  };
  return { deps, rows, updates, advance: (ms: number) => { clock += ms; } };
}

test("an emailed contract note is queued, verified and imported", async () => {
  const { deps, updates } = fakeDeps();
  assert.deepEqual(await runBrokerMail(deps), { enqueued: 1, processed: 1, imported: 1 });
  const [, patch] = updates[0];
  assert.equal(patch.status, "imported");
  assert.equal(patch.import_id, "imp1");
  assert.equal(patch.kind, "groww_contract_note");
  assert.equal(patch.message_id_hash?.length, 32);
});

test("an email that fails verification is skipped without being parsed", async () => {
  let imported = false;
  const { deps, updates } = fakeDeps({
    fetchMail: async () => growwMail({ headers: growwMail().headers.map((h) => (h.name === "To" ? { ...h, value: "x@gmail.com" } : h)) }),
    importContractNote: async () => { imported = true; throw new Error("must not run"); },
  });
  await runBrokerMail(deps);
  assert.deepEqual(updates[0][1], { status: "skipped", code: "not_to_owner" });
  assert.equal(imported, false);
});

test("a note with no PDF or several is failed, not guessed", async () => {
  const { deps, updates } = fakeDeps({ fetchMail: async () => growwMail({ pdfs: [] }) });
  await runBrokerMail(deps);
  assert.equal(updates[0][1].code, "unexpected_attachments");
});

test("a Date header far from Gmail's receipt time is refused", async () => {
  const { deps, updates } = fakeDeps({ fetchMail: async () => growwMail({ internalDate: new Date("2026-08-14T14:19:30Z") }) });
  await runBrokerMail(deps);
  assert.equal(updates[0][1].code, "date_mismatch");
});

test("a transient failure returns the row to pending, and a day later it is failed", async () => {
  const first = fakeDeps({ fetchMail: async () => { throw new Error("Gmail 503"); } });
  await runBrokerMail(first.deps);
  assert.deepEqual(first.updates[0][1], { status: "pending", code: "transient_error" });

  const late = fakeDeps({ fetchMail: async () => { throw new Error("Gmail 503"); } });
  await late.deps.queue.enqueue([{ gmail_message_id: "g1", internal_date: "2026-08-13T14:19:30Z" }]);
  late.rows.get("g1")!.first_attempt_at = "2026-11-29T10:00:00Z";
  await runBrokerMail(late.deps);
  assert.deepEqual(late.updates[0][1], { status: "failed", code: "transient_error" });
});

const indmoneyMail = (subject: string, html: string): FetchedMail => ({
  internalDate: new Date("2026-05-11T19:39:10Z"),
  headers: [
    { name: "Authentication-Results", value: "mx.google.com; dkim=pass header.i=@transactions.indmoney.com header.s=s1; dmarc=pass header.from=transactions.indmoney.com" },
    { name: "DKIM-Signature", value: "v=1; d=transactions.indmoney.com; s=s1; h=from:to:subject; b=x" },
    { name: "From", value: "<transactions@transactions.indmoney.com>" },
    { name: "To", value: "owner@gmail.com" },
    { name: "Subject", value: subject },
    { name: "Date", value: "Mon, 11 May 2026 19:39:04 +0000" },
    { name: "Message-ID", value: "<order-1@ses.example>" },
  ],
  html,
  pdfs: [],
});
const orderHtml = "<td>Ticker:</td><td>Acme Corp</td><td>Amount:</td><td>$244.51</td><td>Price:</td><td>$98.77</td><td>Shares:</td><td>2.468136</td><td>Order Type:</td><td>Market</td>";

test("an order for an unknown security waits for the owner, keeping its parsed figures", async () => {
  const { deps, updates } = fakeDeps({ fetchMail: async () => indmoneyMail("BUY order of Acme Corp for $244.51 is successful", orderHtml) });
  await runBrokerMail(deps);
  const patch = updates[0][1];
  assert.equal(patch.status, "waiting");
  assert.equal(patch.code, "unknown_security");
  assert.equal(patch.payload?.name, "Acme Corp");
  assert.equal(patch.payload?.order?.amount, "244.51");
});

test("an order whose security is learned from the export, and already in it, is skipped as covered", async () => {
  const { deps, updates } = fakeDeps({
    fetchMail: async () => indmoneyMail("BUY order of Acme Corp for $244.51 is successful", orderHtml),
    indmoneyRows: async () => [exportRow()],
  });
  await runBrokerMail(deps);
  assert.equal(updates[0][1].code, "covered_by_export");
  assert.equal(updates[0][1].payload?.learned_identity_key, "ticker:US:ACME");
  assert.equal(updates[0][1].payload?.identity_key, undefined, "a learned match must never teach other emails");
});

test("a sell email waits for a parser instead of being guessed", async () => {
  const { deps, updates } = fakeDeps({ fetchMail: async () => indmoneyMail("SELL order of Acme Corp for $244.51 is successful", orderHtml) });
  await runBrokerMail(deps);
  assert.deepEqual([updates[0][1].status, updates[0][1].code], ["waiting", "no_parser"]);
});

test("a waiting row released after a pick is written from its stored payload without Gmail", async () => {
  let fetched = 0;
  let committed: NormalizedImport | null = null;
  const { deps, rows, updates } = fakeDeps({
    listLabelMessages: async () => [],
    fetchMail: async () => { fetched++; return growwMail(); },
    commit: async (p) => { committed = p; return { import_id: "imp9", added: 1, skipped: 0 }; },
  });
  rows.set("g9", {
    id: "g9", gmail_message_id: "g9", internal_date: "2026-06-20T15:45:15Z", status: "pending", code: null, first_attempt_at: null,
    message_id_hash: "a".repeat(32),
    payload: {
      verified: true, kind: "indmoney_dividend", sent_at: "2026-06-20T15:45:15Z", name: "Example World Stock Etf",
      dividend: { name: "Example World Stock Etf", amount: "0.27", payDate: "2026-06-19" }, identity_key: "ticker:US:VXUS",
    },
  });
  await runBrokerMail(deps);
  assert.equal(fetched, 0);
  assert.equal(updates[0][1].status, "imported");
  const t = committed!.transactions[0];
  assert.deepEqual([t.txn_type, t.amount, t.txn_date, t.amount_inr, t.source_key], ["dividend_payout", "0.27", "2026-06-19", "24.3", `indmoney-email|${"a".repeat(32)}`]);
});

test("the run stops when its time is up", async () => {
  const many = fakeDeps({ listLabelMessages: async () => ["a", "b", "c"] });
  const slow = many.deps.importContractNote;
  many.deps.importContractNote = async (b) => { many.advance(3 * 60 * 1000); return slow(b); };
  const result = await runBrokerMail(many.deps);
  assert.equal(result.processed, 2);
});

const camsMail = (): FetchedMail => ({
  internalDate: new Date("2026-11-30T10:00:05Z"),
  headers: [
    {
      name: "Authentication-Results",
      value: "mx.google.com; dkim=pass header.i=@camsonline.com header.s=mail1; dmarc=pass (p=QUARANTINE) header.from=camsonline.com",
    },
    { name: "DKIM-Signature", value: "v=1; d=camsonline.com; s=mail1; h=From:To:Date:Subject; b=x" },
    { name: "From", value: "CAMS Mailback Server <donotreply@camsonline.com>" },
    { name: "To", value: "owner@gmail.com" },
    { name: "Subject", value: "Consolidated Account Statement - CAMS Mailback Request" },
    { name: "Date", value: "Mon, 30 Nov 2026 10:00:00 +0000" },
    { name: "Message-ID", value: "<cas-1@cams.example>" },
  ],
  html: null,
  pdfs: [{ attachmentId: "pdf1", size: 120_000 }],
});

test("statement results map to final queue states; a password miss waits for the owner", () => {
  assert.deepEqual(statementOutcome({ status: 200, body: { success: true, import_id: "i1", added: 4, skipped: 0, upgraded: 0 } }), {
    status: "imported", code: null, import_id: "i1",
  });
  assert.equal(statementOutcome({ status: 200, body: { success: true, import_id: "i2", added: 0, skipped: 9, upgraded: 0 } }).code, "already_imported");
  assert.deepEqual(statementOutcome({ status: 400, body: { success: false, code: "bad_password", error: "" } }), { status: "failed", code: "statement_password" });
  assert.deepEqual(statementOutcome({ status: 400, body: { success: false, code: "not_detailed", error: "" } }), { status: "skipped", code: "not_detailed" });
  assert.deepEqual(statementOutcome({ status: 400, body: { success: false, code: "not_owner", error: "" } }), { status: "failed", code: "not_owner" });
  assert.deepEqual(
    statementOutcome({ status: 422, body: { success: false, code: "refused", refusals: [{ code: "units_mismatch", message: "" }] } }),
    { status: "failed", code: "units_mismatch" },
  );
});

test("an emailed CAMS statement is imported as a detailed CAS with the PAN", async () => {
  const calls: [string, string | undefined][] = [];
  const { deps, updates } = fakeDeps({
    fetchMail: async () => camsMail(),
    importStatement: async (_bytes, kind, password) => {
      calls.push([kind, password]);
      return { status: 200, body: { success: true, import_id: "imp9", added: 12, skipped: 0, upgraded: 0 } };
    },
  });
  await runBrokerMail(deps);
  assert.deepEqual(calls, [["cams_cas", undefined]]);
  assert.equal(updates[0][1].status, "imported");
  assert.equal(updates[0][1].kind, "cams_cas");
  assert.deepEqual(updates[0][1].payload, { verified: true, kind: "cams_cas", sent_at: "2026-11-30T10:00:00.000Z" });
});

test("a statement row is imported again with the owner's password, its PDF read afresh from Gmail", async () => {
  const seen: string[] = [];
  const row: QueueRow = {
    id: "q1", gmail_message_id: "g1", internal_date: "2026-11-30T10:00:05Z", status: "failed", code: "statement_password",
    first_attempt_at: null, message_id_hash: "h", payload: { verified: true, kind: "cams_cas" },
  };
  const patch = await importStatementRow(row, {
    fetchMail: async () => camsMail(),
    fetchAttachment: async (_g, attachmentId) => { seen.push(attachmentId); return new Uint8Array([1]); },
    importStatement: async (_b, kind, password) => {
      seen.push(`${kind}:${password}`);
      return { status: 200, body: { success: true, import_id: "imp5", added: 3, skipped: 0, upgraded: 0 } };
    },
  }, "typed-password");
  assert.deepEqual(seen, ["pdf1", "cams_cas:typed-password"]);
  assert.equal(patch.status, "imported");
  assert.ok(!JSON.stringify(patch).includes("typed-password"));
});
