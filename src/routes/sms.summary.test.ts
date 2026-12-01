import test from "node:test";
import assert from "node:assert/strict";
import { parsedSummaryOf } from "./sms.js";

test("a dollar message keeps its currency and the rupee amount stored", () => {
  assert.deepEqual(
    parsedSummaryOf({ amount: 212.2, direction: "debit", merchant: "Nvidia", category_slug: "investment" }, "USD", 18050.37),
    { amount: 212.2, currency: "USD", amount_inr: 18050.37, direction: "debit", merchant: "Nvidia", category: "investment" },
  );
});

test("a rupee message records no currency, as before", () => {
  const summary = parsedSummaryOf({ amount: 450, direction: "credit", merchant: "null", category_slug: null }, null, 450);
  assert.deepEqual(summary, { amount: 450, direction: "credit", merchant: null, category: null });
  assert.equal("currency" in summary, false);
});
