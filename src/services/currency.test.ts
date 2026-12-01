import { test } from "node:test";
import assert from "node:assert/strict";
import { createCurrencyConverter, type CurrencyDeps } from "./currency.js";

const LIVE = "https://api.exchangerate-api.com/v4/latest/INR";
const ECB = "https://api.frankfurter.dev/v1/latest?base=INR";

function setup(responses: Record<string, unknown | Error>, stored: Record<string, number> = {}) {
  const calls: string[] = [];
  let now = 0;
  const deps: CurrencyDeps = {
    fetchJson: async (url) => {
      calls.push(url);
      const r = responses[url];
      if (r instanceof Error || r === undefined) throw r ?? new Error("no response");
      return r;
    },
    latestStoredRate: async (c) => stored[c] ?? null,
    now: () => now,
  };
  return { convert: createCurrencyConverter(deps), calls, advance: (ms: number) => (now += ms) };
}

test("the live rate converts and is cached for an hour", async () => {
  const s = setup({ [LIVE]: { rates: { USD: 0.0125 } } });
  assert.deepEqual(await s.convert(10, "usd"), { amountINR: 800, rate: 80, source: "live", estimated: false });
  await s.convert(1, "USD");
  assert.equal(s.calls.length, 1);
  s.advance(60 * 60 * 1000);
  await s.convert(1, "USD");
  assert.equal(s.calls.length, 2);
});

test("when the live service fails, the ECB rate is used, and the failure is not cached", async () => {
  const s = setup({ [LIVE]: new Error("down"), [ECB]: { rates: { USD: 0.010833 } } });
  const r = await s.convert(150, "USD");
  assert.equal(r.source, "ecb");
  assert.equal(r.amountINR, Math.round(150 * (1 / 0.010833) * 100) / 100);
  await s.convert(1, "USD");
  assert.equal(s.calls.filter((u) => u === LIVE).length, 2);
});

test("a currency the ECB lacks falls back to the stored rate", async () => {
  const s = setup({ [LIVE]: new Error("down"), [ECB]: { rates: { USD: 0.0108 } } }, { AED: 25.1 });
  assert.deepEqual(await s.convert(100, "AED"), { amountINR: 2510, rate: 25.1, source: "stored", estimated: false });
});

test("with no rate anywhere the amount is kept and marked estimated, never converted at a guessed rate", async () => {
  const s = setup({ [LIVE]: new Error("down"), [ECB]: new Error("down") });
  assert.deepEqual(await s.convert(499.99, "TRY"), { amountINR: 499.99, rate: 1, source: "none", estimated: true });
});

test("rupees need no rate", async () => {
  const s = setup({});
  assert.deepEqual(await s.convert(450, "INR"), { amountINR: 450, rate: 1, source: "live", estimated: false });
  assert.equal(s.calls.length, 0);
});
