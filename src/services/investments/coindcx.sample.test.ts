import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { readWorkbook } from "./xlsx.js";
import { normalizeCoinDcx } from "./coindcx.js";
import { scaledAt } from "./units.js";
import { SAMPLE_DIR, expected } from "./__fixtures__/privateSamples.js";

// Runs only on the owner's machine. Expected per-coin units and invested
// amounts are the balances shown in the CoinDCX app, so a trade missing from
// the reports (or a deposit, airdrop or Earn move) fails here. Failures name
// the check, never the figures.
const want = expected?.coindcx;
const files = want ? readdirSync(SAMPLE_DIR).filter((f) => new RegExp(want.files).test(f) && f.endsWith(".xlsx")) : [];

test("the owner's CoinDCX reports add up to the balances in the CoinDCX app", { skip: files.length === 0 && "no sample" }, () => {
  const units = new Map<string, bigint>();
  const gross = new Map<string, bigint>();
  let trades = 0;
  for (const f of files) {
    const r = normalizeCoinDcx(readWorkbook(new Uint8Array(readFileSync(resolve(SAMPLE_DIR, f)))), "2026-12-01");
    assert.ok(r.refusals.length === 0, `refused: ${r.refusals.map((x) => x.code).join(", ")}`);
    for (const t of r.import!.transactions) {
      const coin = t.identity_key.slice("crypto:".length);
      if (t.txn_type !== "buy" && t.txn_type !== "sell") continue;
      trades += 1;
      units.set(coin, (units.get(coin) ?? 0n) + scaledAt(t.units!, 8));
      gross.set(coin, (gross.get(coin) ?? 0n) + scaledAt(t.amount!, 2));
    }
  }
  assert.ok(trades === want.tradeCount, "trade count");
  for (const [coin, value] of Object.entries(want.units as Record<string, string>)) {
    assert.ok(units.get(coin) === scaledAt(value, 8), `${coin} units equal the app`);
    const gap = (gross.get(coin) ?? 0n) - scaledAt(want.invested_gross_app[coin], 2);
    assert.ok(gap >= -5n && gap <= 5n, `${coin} invested within 5 paise of the app (per-row rounding)`);
  }
});
