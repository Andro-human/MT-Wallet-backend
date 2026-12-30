import { test } from "node:test";
import assert from "node:assert/strict";
import { categoryShares, dominantCategoryId, type SplitPart } from "./splitMath.js";
import { SPLIT_CASES } from "./splitMath.cases.js";

for (const c of SPLIT_CASES) {
  test(`split: ${c.name}`, () => {
    assert.deepEqual(categoryShares(c.txn, c.net, c.parts), c.shares);
    assert.equal(dominantCategoryId(c.txn, c.parts), c.dominant);
  });
}

test("split: shares always add up to the net, to the paisa", () => {
  let seed = 7;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const cats = ["a", "b", "c", null];
  for (let run = 0; run < 2000; run++) {
    const count = 2 + Math.floor(next() * 6);
    const parts: SplitPart[] = Array.from({ length: count }, (_, i) => ({
      position: i,
      label: `p${i}`,
      category_id: cats[Math.floor(next() * cats.length)],
      amount: Math.floor(next() * 500000 + 1) / 100,
      amount_entered: next() > 0.5,
    }));
    const net = Math.floor(next() * 2000000 + 1) / 100;
    const shares = categoryShares({ category_id: "a", direction: "debit" }, net, parts);
    const total = shares.reduce((s, x) => s + Math.round(x.amount * 100), 0);
    assert.equal(total, Math.round(net * 100));
    assert.ok(shares.every((s) => s.amount > 0));
    assert.equal(new Set(shares.map((s) => s.category_id)).size, shares.length);
  }
});
