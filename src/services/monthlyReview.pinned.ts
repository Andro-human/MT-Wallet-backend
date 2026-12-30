import type { ReviewInputs } from "./monthlyReview.js";

const at = (day: string) => `${day}T06:30:00Z`;

const row = (
  id: string,
  day: string,
  amount: number,
  extra: Partial<ReviewInputs["txnsRaw"][number]> = {},
): ReviewInputs["txnsRaw"][number] => ({
  id,
  amount,
  merchant: null,
  notes: null,
  transacted_at: at(day),
  direction: "debit",
  is_expense: true,
  is_income: false,
  category_id: "cat-food",
  group_id: null,
  cashback_month: null,
  ...extra,
});

/** A month with no split transactions. Its payload is pinned in
 *  monthlyReview.test.ts: fingerprints are stored against months of settled
 *  summaries, so nothing here may change what an unsplit row produces. */
export const PINNED_INPUTS: ReviewInputs = {
  month: "2026-09",
  txnsRaw: [
    row("t-lunch", "2026-09-03", 320.5, { merchant: "Cafe", notes: " thali " }),
    row("t-order", "2026-09-03", 840, { merchant: "Quickmart", notes: "milk + chips + detergent", category_id: "cat-grocery" }),
    row("t-refunded", "2026-09-05", 1000, { merchant: "Shop", notes: "shoes", category_id: "cat-shopping" }),
    row("t-gone", "2026-09-06", 250, { merchant: "Shop", notes: "returned", category_id: "cat-shopping" }),
    row("t-trip", "2026-09-10", 4200, { merchant: "Hotel", notes: "stay", category_id: "cat-travel", group_id: "g-trip" }),
    row("t-pay-1", "2026-09-12", 600, { merchant: "Store", notes: "tv part 1", category_id: "cat-shopping" }),
    row("t-pay-2", "2026-09-12", 400, { merchant: "Store", notes: "tv part 2", category_id: "cat-shopping" }),
    row("t-loose", "2026-09-14", 75.25, { merchant: null, notes: null, category_id: null }),
    row("t-deleted-cat", "2026-09-15", 60, { merchant: "Kiosk", notes: "tea", category_id: "cat-removed" }),
    row("t-dup", "2026-09-16", 320.5, { merchant: "Cafe", notes: "thali" }),
    row("t-transfer", "2026-09-17", 5000, { merchant: "Self", is_expense: false }),
    row("t-salary", "2026-09-01", 90000, {
      merchant: "Employer",
      notes: "salary",
      direction: "credit",
      is_expense: false,
      is_income: true,
      category_id: null,
    }),
    row("t-refund-credit", "2026-09-07", 300, {
      merchant: "Shop",
      direction: "credit",
      is_expense: false,
      is_income: true,
      category_id: null,
    }),
    row("t-other-month", "2026-08-31", 999, { merchant: "Old", notes: "last month" }),
  ],
  refundLinks: [
    { original_transaction_id: "t-refunded", refund_transaction_id: "t-refund-credit", linked_amount: 300 },
    { original_transaction_id: "t-gone", refund_transaction_id: "t-refund-credit", linked_amount: "250.00" },
  ],
  duplicateLinks: [{ duplicate_transaction_id: "t-dup" }],
  combinedRows: [
    { combine_id: "combine-tv", transaction_id: "t-pay-1" },
    { combine_id: "combine-tv", transaction_id: "t-pay-2" },
  ],
  categories: [
    { id: "cat-food", name: "Food & Dining", slug: "food" },
    { id: "cat-grocery", name: "Groceries", slug: "groceries" },
    { id: "cat-home", name: "Household", slug: "household" },
    { id: "cat-shopping", name: "Shopping", slug: "shopping" },
    { id: "cat-travel", name: "Travel", slug: "travel" },
  ],
  groups: [{ id: "g-trip", name: "Hill trip" }],
  existingDays: [
    { day: "2026-09-03", notes_fingerprint: "stale-on-purpose", model: "agent" },
    { day: "2026-09-10", notes_fingerprint: "anything", model: "manual" },
  ],
  priorSummaries: [
    {
      spend_slices: [{ label: "Eating out" }],
      category_breakdowns: [{ groups: [{ label: "Weekday lunches" }] }],
    },
  ],
  storedBreakdowns: [
    {
      category: "food",
      name: "Food & Dining",
      total: 320.5,
      one_liner: null,
      groups: [{ label: "Weekday lunches", amount: 320.5, count: 1 }],
      fingerprint: "not-the-current-one",
    },
  ],
  cashbackRows: [{ id: "t-cashback", amount: 120 }],
};
