import test from "node:test";
import assert from "node:assert/strict";
import { parsedSummaryOf } from "./sms.js";

test("a dollar message keeps its currency and the rupee amount stored", () => {
  assert.deepEqual(
    parsedSummaryOf({ amount: 150, direction: "debit", merchant: "Acme Corp", category_slug: "investment" }, "USD", 12750),
    { amount: 150, currency: "USD", amount_inr: 12750, direction: "debit", merchant: "Acme Corp", category: "investment" },
  );
});

test("a rupee message records no currency, as before", () => {
  const summary = parsedSummaryOf({ amount: 450, direction: "credit", merchant: "null", category_slug: null }, null, 450);
  assert.deepEqual(summary, { amount: 450, direction: "credit", merchant: null, category: null });
  assert.equal("currency" in summary, false);
});
