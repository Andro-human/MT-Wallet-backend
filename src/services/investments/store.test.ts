import { test } from "node:test";
import assert from "node:assert/strict";
import { soldOutAssetIds, type UnitsReaders } from "./store.js";

type Ledger = { asset_id: string; account_ref: string; txn_date?: string; units: string | number | null };
type Statement = { asset_id: string; account_ref: string; as_of: string; units: string | number | null };

function readers(ledger: Ledger[], statements: Statement[] = []) {
  const reads: { table: string; ids: string[]; from: number; to: number }[] = [];
  const pager =
    <T extends { asset_id: string }>(table: string, rows: T[]) =>
    async (ids: string[], from: number, to: number) => {
      reads.push({ table, ids, from, to });
      return rows.filter((r) => ids.includes(r.asset_id)).slice(from, to + 1);
    };
  const r: UnitsReaders = {
    ledger: pager("ledger", ledger.map((row) => ({ txn_date: "2026-01-01", ...row }))),
    observations: pager("observations", statements),
  };
  return { r, reads };
}

test("an asset is sold out only when every account's units add up to zero", async () => {
  const { r } = readers([
    { asset_id: "sold", account_ref: "A", units: "10" },
    { asset_id: "sold", account_ref: "A", units: -10 },
    { asset_id: "held", account_ref: "A", units: "10" },
    { asset_id: "held", account_ref: "A", units: "-4" },
    { asset_id: "short", account_ref: "A", units: "-5" },
    { asset_id: "split", account_ref: "A", units: "-5" },
    { asset_id: "split", account_ref: "B", units: "5" },
    { asset_id: "dust", account_ref: "A", units: "1.5" },
    { asset_id: "dust", account_ref: "A", units: "-1.4995" },
    { asset_id: "nulls", account_ref: "A", units: null },
  ]);
  const sold = await soldOutAssetIds(["sold", "held", "short", "split", "dust", "nulls", "empty"], r);
  assert.deepEqual([...sold].sort(), ["dust", "empty", "nulls", "sold"]);
});

test("a history that starts mid-holding is held when its statement says so", async () => {
  const { r } = readers(
    [
      { asset_id: "rebought", account_ref: "A", txn_date: "2026-03-01", units: "-5" },
      { asset_id: "rebought", account_ref: "A", txn_date: "2026-04-01", units: "5" },
      { asset_id: "soldAfter", account_ref: "A", txn_date: "2026-03-01", units: "5" },
      { asset_id: "soldAfter", account_ref: "A", txn_date: "2026-06-01", units: "-5" },
      { asset_id: "oldStatement", account_ref: "A", txn_date: "2026-03-01", units: "5" },
      { asset_id: "oldStatement", account_ref: "A", txn_date: "2026-04-01", units: "-5" },
      { asset_id: "shortAfter", account_ref: "A", txn_date: "2026-01-10", units: "-2" },
      { asset_id: "shortAfter", account_ref: "A", txn_date: "2026-02-01", units: "7" },
      { asset_id: "shortAfter", account_ref: "A", txn_date: "2026-04-01", units: "-5" },
    ],
    [
      { asset_id: "rebought", account_ref: "A", as_of: "2026-02-01", units: "1" },
      { asset_id: "rebought", account_ref: "A", as_of: "2026-05-01", units: "5" },
      { asset_id: "soldAfter", account_ref: "A", as_of: "2026-05-01", units: "5" },
      { asset_id: "oldStatement", account_ref: "A", as_of: "2026-03-15", units: "5" },
      { asset_id: "oldStatement", account_ref: "A", as_of: "2026-04-15", units: "0" },
      { asset_id: "shortAfter", account_ref: "A", as_of: "2026-03-31", units: "3" },
    ],
  );
  const sold = await soldOutAssetIds(["rebought", "soldAfter", "oldStatement", "shortAfter"], r);
  assert.deepEqual([...sold].sort(), ["oldStatement", "soldAfter"]);
});

test("an asset with more rows than one page is read in full", async () => {
  const rows: Ledger[] = [];
  for (let i = 0; i < 500; i++) rows.push({ asset_id: "big", account_ref: "A", units: "1" }, { asset_id: "big", account_ref: "A", units: "-1" });
  rows.push({ asset_id: "big", account_ref: "A", units: "3" });
  const { r, reads } = readers(rows);
  assert.deepEqual([...(await soldOutAssetIds(["big"], r))], []);
  assert.deepEqual(reads.filter((x) => x.table === "ledger").map((x) => [x.from, x.to]), [[0, 999], [1000, 1999]]);
});

test("many assets are read in chunks of ids", async () => {
  const ids = Array.from({ length: 450 }, (_, i) => `id${i}`);
  const { r, reads } = readers([{ asset_id: "id449", account_ref: "A", units: "2" }]);
  const sold = await soldOutAssetIds(ids, r);
  assert.equal(sold.size, 449);
  assert.ok(!sold.has("id449"));
  assert.deepEqual(reads.filter((x) => x.table === "ledger").map((x) => x.ids.length), [200, 200, 50]);
});
