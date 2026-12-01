import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AccountBody,
  BalanceBody,
  FdBody,
  closeFd,
  closeKey,
  deleteBalance,
  deleteManualAsset,
  principalKey,
  reopenFd,
  saveAccount,
  saveBalance,
  saveFd,
  type AssetWrite,
  type ManualStore,
  type ObservationWrite,
  type StoredAsset,
  type TxnWrite,
} from "./manualEntries.js";

const ME = "user-me";
const OTHER = "user-other";
const FD_ID = "11111111-1111-4111-8111-111111111111";
const FD_ID_2 = "22222222-2222-4222-8222-222222222222";
const BANK_ID = "33333333-3333-4333-8333-333333333333";

function memoryStore(seed: Record<string, StoredAsset> = {}) {
  const assets = new Map<string, StoredAsset & { name?: string }>(Object.entries(seed));
  const txns = new Map<string, TxnWrite>();
  const obs = new Map<string, ObservationWrite>();
  const store: ManualStore = {
    findAsset: async (id) => assets.get(id) ?? null,
    upsertAsset: async (row: AssetWrite) => {
      assets.set(row.id, { user_id: row.user_id, asset_class: row.asset_class, identity_key: row.identity_key, terms: row.terms, name: row.name });
    },
    upsertTxn: async (row) => {
      txns.set(`${row.user_id}|${row.source_key}`, row);
    },
    deleteTxn: async (userId, key) => txns.delete(`${userId}|${key}`),
    upsertObservation: async (row) => {
      obs.set(`${row.user_id}|${row.asset_id}|${row.as_of}`, row);
    },
    deleteObservation: async (userId, assetId, asOf) => obs.delete(`${userId}|${assetId}|${asOf}`),
    deleteAsset: async (_userId, assetId) => {
      assets.delete(assetId);
    },
  };
  return { store, assets, txns, obs };
}

const fdInput = (over: Record<string, unknown> = {}) =>
  FdBody.parse({
    asset_id: FD_ID,
    bank: "Example Bank",
    principal: 100000,
    start_date: "2025-01-01",
    maturity_date: "2026-01-01",
    rate: 7,
    interest: "cumulative",
    convention: "kotak",
    ...over,
  });

test("saving an FD writes its terms and one principal row under fixed keys", async () => {
  const { store, assets, txns } = memoryStore();
  assert.deepEqual(await saveFd(ME, fdInput(), store), { status: 200, body: { success: true } });
  const asset = assets.get(FD_ID);
  assert.equal(asset?.identity_key, `manual:${FD_ID}`);
  assert.equal(asset?.name, "Example Bank FD");
  assert.deepEqual(asset?.terms, {
    bank: "Example Bank",
    label: null,
    start_date: "2025-01-01",
    maturity_date: "2026-01-01",
    rate: 7,
    interest: "cumulative",
    frequency: "quarterly",
    convention: "kotak",
    on_maturity: "pay",
    renewed_from: null,
  });
  assert.equal(txns.get(`${ME}|${principalKey(FD_ID)}`)?.amount, 100000);
});

test("saving the same FD twice updates in place", async () => {
  const { store, txns } = memoryStore();
  await saveFd(ME, fdInput(), store);
  await saveFd(ME, fdInput({ principal: 150000, label: "Emergency" }), store);
  assert.equal(txns.size, 1);
  assert.equal(txns.get(`${ME}|${principalKey(FD_ID)}`)?.amount, 150000);
});

test("another user's asset id reads as missing and is never overwritten", async () => {
  const { store, assets } = memoryStore();
  await saveFd(OTHER, fdInput(), store);
  assert.equal((await saveFd(ME, fdInput({ principal: 1 }), store)).status, 404);
  assert.equal((await closeFd(ME, FD_ID, { date: "2025-06-01", amount_received: 1 }, store)).status, 404);
  assert.equal((await deleteManualAsset(ME, FD_ID, store)).status, 404);
  assert.equal(assets.get(FD_ID)?.user_id, OTHER);
});

test("an imported asset cannot be edited or deleted as a manual one", async () => {
  const { store } = memoryStore({
    [FD_ID]: { user_id: ME, asset_class: "mutual_fund", identity_key: "isin:INF000000000", terms: null },
  });
  assert.equal((await saveFd(ME, fdInput(), store)).body.code, "wrong_kind");
  assert.equal((await deleteManualAsset(ME, FD_ID, store)).body.code, "wrong_kind");
});

test("closing records the amount received as money returned, and reopening removes it", async () => {
  const { store, txns } = memoryStore();
  await saveFd(ME, fdInput(), store);
  assert.equal((await closeFd(ME, FD_ID, { date: "2025-07-01", amount_received: 101500 }, store)).status, 200);
  const close = txns.get(`${ME}|${closeKey(FD_ID)}`);
  assert.equal(close?.txn_type, "fd_close");
  assert.equal(close?.amount, -101500);
  assert.equal((await reopenFd(ME, FD_ID, store)).status, 200);
  assert.equal(txns.has(`${ME}|${closeKey(FD_ID)}`), false);
});

test("a close dated before the deposit started is refused", async () => {
  const { store } = memoryStore();
  await saveFd(ME, fdInput(), store);
  assert.equal((await closeFd(ME, FD_ID, { date: "2024-12-31", amount_received: 100000 }, store)).status, 400);
});

test("a renewal must point at the caller's own FD", async () => {
  const { store } = memoryStore();
  await saveFd(OTHER, fdInput({ asset_id: FD_ID_2 }), store);
  assert.equal((await saveFd(ME, fdInput({ renewed_from: FD_ID_2 }), store)).status, 404);
  await saveFd(ME, fdInput(), store);
  const renewed = await saveFd(ME, fdInput({ asset_id: "44444444-4444-4444-8444-444444444444", renewed_from: FD_ID }), store);
  assert.equal(renewed.status, 200);
});

test("FD input is validated before anything is written", () => {
  assert.equal(FdBody.safeParse({ ...fdInput(), maturity_date: "2025-01-01" }).success, false);
  assert.equal(FdBody.safeParse({ ...fdInput(), principal: 0 }).success, false);
  assert.equal(FdBody.safeParse({ ...fdInput(), principal: 100.001 }).success, false);
  assert.equal(FdBody.safeParse({ ...fdInput(), rate: 51 }).success, false);
  assert.equal(FdBody.safeParse({ ...fdInput(), start_date: "2025-02-30" }).success, false);
  assert.equal(FdBody.safeParse({ ...fdInput(), interest: "other" }).success, false);
  assert.equal(FdBody.safeParse({ ...fdInput(), asset_id: "not-a-uuid" }).success, false);
  assert.equal(FdBody.safeParse({ ...fdInput(), convention: "Kotak Bank" }).success, false);
  assert.equal(FdBody.safeParse({ ...fdInput(), convention: undefined }).success, false);
  assert.equal(FdBody.safeParse({ ...fdInput(), principal: 1234.56 }).success, true);
});

test("a second balance on the same date replaces the first", async () => {
  const { store, obs } = memoryStore();
  const account = AccountBody.parse({ asset_id: BANK_ID, asset_class: "bank", name: "Example Bank ••1234", bank: "Example Bank", last4: "1234" });
  await saveAccount(ME, account, store);
  await saveBalance(ME, BalanceBody.parse({ asset_id: BANK_ID, as_of: "2026-11-30", value: 5000 }), store);
  await saveBalance(ME, BalanceBody.parse({ asset_id: BANK_ID, as_of: "2026-11-30", value: 4200.5 }), store);
  assert.equal(obs.size, 1);
  assert.equal([...obs.values()][0].value, 4200.5);
  assert.equal((await deleteBalance(ME, { asset_id: BANK_ID, as_of: "2026-11-30" }, store)).status, 200);
  assert.equal((await deleteBalance(ME, { asset_id: BANK_ID, as_of: "2026-11-30" }, store)).status, 404);
});

test("balances are accepted only on bank and EPF assets", async () => {
  const { store } = memoryStore();
  await saveFd(ME, fdInput(), store);
  const r = await saveBalance(ME, BalanceBody.parse({ asset_id: FD_ID, as_of: "2026-11-30", value: 1 }), store);
  assert.equal(r.body.code, "wrong_kind");
});

test("an account cannot change class once saved", async () => {
  const { store } = memoryStore();
  await saveAccount(ME, AccountBody.parse({ asset_id: BANK_ID, asset_class: "bank", name: "Savings" }), store);
  const r = await saveAccount(ME, AccountBody.parse({ asset_id: BANK_ID, asset_class: "epf", name: "PF" }), store);
  assert.equal(r.body.code, "wrong_kind");
});
