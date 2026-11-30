import { test } from "node:test";
import assert from "node:assert/strict";
import { runStatementImport, type ImportDeps } from "./importService.js";
import { BadPasswordError, UnreadableStatementError } from "./casParse.js";
import type { NormalizedImport } from "./casNormalize.js";
import type { ExistingLedgerRow } from "./importPlan.js";
import { syntheticCas } from "./__fixtures__/syntheticCas.js";

function fakeDeps(overrides: Partial<ImportDeps> = {}) {
  const stored: ExistingLedgerRow[] = [];
  const commits: NormalizedImport[] = [];
  const deps: ImportDeps = {
    parse: async () => syntheticCas(),
    fetchExisting: async () => stored,
    commit: async (_userId, payload) => {
      commits.push(payload);
      let added = 0;
      for (const t of payload.transactions) {
        if (stored.some((row) => row.source_key === t.source_key)) continue;
        stored.push({
          source_key: t.source_key, identity_key: t.identity_key,
          account_ref: t.account_ref, txn_date: t.txn_date, units: t.units,
        });
        added += 1;
      }
      return { import_id: `imp-${commits.length}`, added, skipped: payload.transactions.length - added };
    },
    ...overrides,
  };
  return { deps, commits };
}

const input = (commit: boolean) => ({ userId: "u1", bytes: new Uint8Array([1]), password: "pw", commit });

test("preview reports the statement and writes nothing", async () => {
  const { deps, commits } = fakeDeps();
  const result = await runStatementImport(input(false), deps);
  assert.equal(result.status, 200);
  assert.ok("funds" in result.body);
  assert.equal(result.body.new_count, 17);
  assert.deepEqual(result.body.refusals, []);
  assert.equal(commits.length, 0);
});

test("committing twice adds rows once", async () => {
  const { deps } = fakeDeps();
  const first = await runStatementImport(input(true), deps);
  const second = await runStatementImport(input(true), deps);
  assert.deepEqual(first.body, { success: true, import_id: "imp-1", added: 17, skipped: 0 });
  assert.deepEqual(second.body, { success: true, import_id: "imp-2", added: 0, skipped: 17 });
});

test("a wrong password and an unreadable file get fixed messages", async () => {
  const bad = await runStatementImport(input(false), fakeDeps({
    parse: async () => { throw new BadPasswordError("x"); },
  }).deps);
  assert.equal(bad.status, 400);
  assert.equal("code" in bad.body && bad.body.code, "bad_password");

  const secret = "ANIMESH 1234567890 Rs 99,999.00";
  const unreadable = await runStatementImport(input(false), fakeDeps({
    parse: async () => { throw new UnreadableStatementError(secret); },
  }).deps);
  assert.equal(unreadable.status, 400);
  assert.equal(JSON.stringify(unreadable.body).includes("99,999"), false);
});

test("a refused statement is shown in preview and never committed", async () => {
  const broken = syntheticCas();
  broken.folios![0].schemes[0].close = "999.000";
  const { deps, commits } = fakeDeps({ parse: async () => broken });

  const preview = await runStatementImport(input(false), deps);
  assert.equal(preview.status, 200);
  assert.ok("refusals" in preview.body);
  assert.equal(preview.body.refusals[0].code, "units_mismatch");

  const commit = await runStatementImport(input(true), deps);
  assert.equal(commit.status, 422);
  assert.equal(commits.length, 0);
});

test("a summary statement is rejected before any lookup", async () => {
  const summary = syntheticCas();
  summary.cas_type = "SUMMARY";
  let lookedUp = false;
  const result = await runStatementImport(input(true), fakeDeps({
    parse: async () => summary,
    fetchExisting: async () => { lookedUp = true; return []; },
  }).deps);
  assert.equal(result.status, 400);
  assert.equal(lookedUp, false);
});

test("a value the reader cannot interpret fails the import, not the server", async () => {
  const odd = syntheticCas();
  odd.folios![0].schemes[0].transactions[0].amount = "12.3.4";
  const result = await runStatementImport(input(true), fakeDeps({ parse: async () => odd }).deps);
  assert.equal(result.status, 400);
});
