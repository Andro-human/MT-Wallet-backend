import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveLedger, type LedgerInputs, type PartRow, type RawTxn } from "./spendLedger.js";
import {
  spendSummary,
  searchTransactions,
  budgetStatus,
  overview,
  monthReview,
  type StoredMonthSummary,
} from "./chatTools.js";
import { buildBudgetIndex, chargesFor, type BudgetDef } from "./budgetMath.js";

const FOOD = "cat-food";
const GROCERY = "cat-grocery";
const HOME = "cat-home";

function txn(id: string, day: string, amount: number, extra: Partial<RawTxn> = {}): RawTxn {
  return {
    id,
    amount,
    merchant: null,
    notes: null,
    transacted_at: `${day}T06:30:00Z`,
    direction: "debit",
    is_expense: true,
    is_income: false,
    category_id: GROCERY,
    group_id: null,
    bank_name: null,
    account_last4: null,
    ...extra,
  };
}

const part = (
  transaction_id: string,
  position: number,
  label: string,
  category_id: string | null,
  amount: number,
  amount_entered = true,
): PartRow => ({ transaction_id, position, label, category_id, amount, amount_entered });

function ledgerOf(txns: RawTxn[], parts: PartRow[], extra: Partial<LedgerInputs> = {}) {
  return resolveLedger({
    txns,
    refundLinks: [],
    duplicateIds: [],
    combines: [],
    categories: [
      { id: FOOD, name: "Food & Dining", slug: "food" },
      { id: GROCERY, name: "Groceries", slug: "groceries" },
      { id: HOME, name: "Household", slug: "household" },
    ],
    groups: [{ id: "g-trip", name: "Hill trip", archived_at: null }],
    enrichment: [],
    subscriptionLinks: [],
    parts,
    ...extra,
  });
}

/** One order of 840: milk and detergent are groceries, chips are food. A plain
 *  lunch sits beside it so a category has both a share and a whole row. */
const ORDER = [
  part("order", 1, "milk", GROCERY, 520),
  part("order", 2, "chips", FOOD, 60),
  part("order", 3, "detergent", GROCERY, 260),
];
const basket = (extra: Partial<LedgerInputs> = {}, orderExtra: Partial<RawTxn> = {}) =>
  ledgerOf(
    [
      txn("order", "2026-09-03", 840, { merchant: "Quickmart", notes: "milk + chips + detergent", ...orderExtra }),
      txn("lunch", "2026-09-04", 300, { merchant: "Cafe", notes: "thali", category_id: FOOD }),
    ],
    ORDER,
    extra,
  );

const all = { from: "2000-01-01", to: "2099-12-31" };
const summary = (ledger: ReturnType<typeof ledgerOf>, over: Partial<Parameters<typeof spendSummary>[1]> = {}) =>
  spendSummary(ledger, { period: all, group_by: "none", kind: "expense", filter: {}, limit: 25, ...over });
const search = (ledger: ReturnType<typeof ledgerOf>, over: Partial<Parameters<typeof searchTransactions>[1]> = {}) =>
  searchTransactions(ledger, {
    period: all,
    filter: {},
    kind: "expense",
    include_uncounted: false,
    sort: "date_asc",
    limit: 50,
    ...over,
  });

// ── ledger ────────────────────────────────────────────────────────────────────

test("ledger: a split transaction carries one share per category, adding up to its net", () => {
  const order = basket().byId.get("order")!;
  assert.deepEqual(
    order.shares.map((s) => [s.category, s.amount, s.labels, s.estimated]),
    [
      ["Groceries", 780, ["milk", "detergent"], false],
      ["Food & Dining", 60, ["chips"], false],
    ],
  );
  assert.equal(order.net, 840);
});

test("ledger: the category shown is the one holding the most, whatever the row itself says", () => {
  const order = basket({}, { category_id: FOOD }).byId.get("order")!;
  assert.deepEqual([order.category_id, order.category, order.category_slug], [GROCERY, "Groceries", "groceries"]);
});

test("ledger: a refund shrinks every share in proportion and marks them estimated", () => {
  const ledger = ledgerOf(
    [
      txn("order", "2026-09-03", 840),
      txn("back", "2026-09-05", 140, { direction: "credit", is_expense: false, is_income: true, category_id: null }),
    ],
    ORDER,
    { refundLinks: [{ original_transaction_id: "order", refund_transaction_id: "back", linked_amount: 140 }] },
  );
  const order = ledger.byId.get("order")!;
  assert.equal(order.net, 700);
  assert.deepEqual(order.shares.map((s) => [s.category_slug, s.amount, s.estimated]), [
    ["groceries", 650, true],
    ["food", 50, true],
  ]);
});

test("ledger: parts the app divided equally are estimates", () => {
  const ledger = ledgerOf(
    [txn("order", "2026-09-03", 100)],
    [part("order", 1, "a", GROCERY, 33.34, false), part("order", 2, "b", FOOD, 33.33, false), part("order", 3, "c", HOME, 33.33, false)],
  );
  assert.deepEqual(ledger.byId.get("order")!.shares.map((s) => [s.amount, s.estimated]), [
    [33.34, true],
    [33.33, true],
    [33.33, true],
  ]);
});

test("ledger: one part, parts on a credit and parts in one category leave a single share", () => {
  const ledger = ledgerOf(
    [
      txn("single", "2026-09-01", 200),
      txn("income", "2026-09-02", 500, { direction: "credit", is_expense: false, is_income: true }),
      txn("same", "2026-09-03", 300, { category_id: FOOD }),
    ],
    [
      part("single", 1, "only", FOOD, 200),
      part("income", 1, "a", FOOD, 250),
      part("income", 2, "b", HOME, 250),
      part("same", 1, "soap", HOME, 100),
      part("same", 2, "mop", HOME, 200),
    ],
  );
  assert.deepEqual(ledger.byId.get("single")!.shares.map((s) => [s.category_slug, s.amount]), [["groceries", 200]]);
  assert.deepEqual(ledger.byId.get("income")!.shares.map((s) => [s.category_slug, s.amount]), [["groceries", 500]]);
  const same = ledger.byId.get("same")!;
  assert.deepEqual(same.shares.map((s) => [s.category_slug, s.amount]), [["household", 300]]);
  assert.equal(same.category_slug, "household");
});

test("ledger: parts returned twice by paging count once", () => {
  const order = ledgerOf([txn("order", "2026-09-03", 840)], [...ORDER, ...ORDER]).byId.get("order")!;
  assert.deepEqual(order.shares.map((s) => s.amount), [780, 60]);
});

test("ledger: a split row that does not count divides its face amount", () => {
  const order = ledgerOf([txn("order", "2026-09-03", 840, { is_expense: false })], ORDER).byId.get("order")!;
  assert.equal(order.status, "not_counted");
  assert.deepEqual(order.shares.map((s) => s.amount), [780, 60]);
});

// ── spend_summary ─────────────────────────────────────────────────────────────

test("spend_summary: by category each share lands in its own category and the rows add up", () => {
  const r = summary(basket(), { group_by: "category" });
  assert.deepEqual(r.rows.map((row) => [row.label, row.total, row.count, row.orders]), [
    ["Groceries", 780, 1, 1],
    ["Food & Dining", 360, 2, 2],
  ]);
  assert.deepEqual([r.total, r.count, r.orders], [1140, 2, 2]);
});

test("spend_summary: a category filter counts only that category's share, under every grouping", () => {
  const ledger = basket();
  const food = { category: "food" };
  assert.deepEqual([summary(ledger, { filter: food }).total, summary(ledger, { filter: food }).count], [360, 2]);
  assert.equal(summary(ledger, { filter: { category: "groceries" } }).total, 780);
  for (const group_by of ["category", "merchant", "month", "week", "day", "group", "account"] as const) {
    const period = { from: "2026-09-01", to: "2026-09-30" };
    const r = summary(ledger, { filter: food, group_by, period });
    assert.equal(r.total, 360, group_by);
    assert.equal(
      r.rows.reduce((s, row) => s + (row.total as number), 0),
      360,
      group_by,
    );
  }
  const byMerchant = summary(ledger, { filter: food, group_by: "merchant" });
  assert.deepEqual(byMerchant.rows.map((row) => [row.label, row.total]), [
    ["Cafe", 300],
    ["Quickmart", 60],
  ]);
});

test("spend_summary: without a category filter a split transaction counts whole and once", () => {
  const r = summary(basket(), { group_by: "merchant" });
  assert.deepEqual(r.rows.map((row) => [row.label, row.total, row.count]), [
    ["Quickmart", 840, 1],
    ["Cafe", 300, 1],
  ]);
});

test("spend_summary: an amount bound is on the transaction, so the total is the same under every grouping", () => {
  const ledger = basket();
  for (const group_by of ["none", "merchant", "category", "group", "month"] as const) {
    assert.equal(summary(ledger, { group_by, filter: { min_amount: 500 } }).total, 840, group_by);
    assert.equal(summary(ledger, { group_by, filter: { max_amount: 100 } }).total, 0, group_by);
    assert.equal(summary(ledger, { group_by, filter: { category: "food", max_amount: 100 } }).total, 60, group_by);
    assert.equal(summary(ledger, { group_by, filter: { category: "food", min_amount: 500 } }).total, 0, group_by);
  }
  assert.deepEqual(
    summary(ledger, { group_by: "category", filter: { min_amount: 500 } }).rows.map((r) => [r.label, r.total]),
    [
      ["Groceries", 780],
      ["Food & Dining", 60],
    ],
  );
  assert.equal(search(ledger, { filter: { max_amount: 100 } }).matched, 0);
});

test("spend_summary: comparing two periods by category uses shares on both sides", () => {
  const ledger = ledgerOf(
    [txn("order", "2026-09-03", 840), txn("before", "2026-08-03", 200)],
    [...ORDER, part("before", 1, "rice", GROCERY, 150), part("before", 2, "soda", FOOD, 50)],
  );
  const r = summary(ledger, {
    group_by: "category",
    period: { from: "2026-09-01", to: "2026-09-30" },
    compare: { from: "2026-08-01", to: "2026-08-31" },
  });
  assert.deepEqual(r.rows.map((row) => [row.label, row.total, row.previous_total]), [
    ["Groceries", 780, 150],
    ["Food & Dining", 60, 50],
  ]);
});

// ── search_transactions ───────────────────────────────────────────────────────

test("search_transactions: an unfiltered row lists its parts", () => {
  const order = search(basket()).transactions[0];
  assert.equal(order.amount, 840);
  assert.equal(order.category, "Groceries");
  assert.deepEqual(order.parts, [
    { label: "milk + detergent", category: "Groceries", amount: 780 },
    { label: "chips", category: "Food & Dining", amount: 60 },
  ]);
  assert.equal("parts" in search(basket()).transactions[1], false);
});

test("search_transactions: under a category filter a split row is its share, with the whole beside it", () => {
  const r = search(basket(), { filter: { category: "Food & Dining" }, sort: "amount_desc" });
  assert.deepEqual([r.spent_total, r.matched], [360, 2]);
  assert.deepEqual(r.transactions.map((t) => [t.merchant, t.amount]), [
    ["Cafe", 300],
    ["Quickmart", 60],
  ]);
  const share = r.transactions[1];
  assert.deepEqual([share.of, share.category, share.part], [840, "Food & Dining", "chips"]);
  assert.equal("parts" in share, false);
  assert.equal("of" in r.transactions[0], false);
});

test("search_transactions: amount bounds read the share when a category is filtered", () => {
  const ledger = basket();
  assert.deepEqual(
    search(ledger, { filter: { category: "food", max_amount: 100 } }).transactions.map((t) => t.merchant),
    ["Quickmart"],
  );
  assert.equal(search(ledger, { filter: { category: "food", min_amount: 500 } }).matched, 0);
  assert.deepEqual(
    search(ledger, { filter: { min_amount: 500 } }).transactions.map((t) => [t.merchant, t.amount]),
    [["Quickmart", 840]],
  );
});

test("search_transactions: an estimated share says so", () => {
  const ledger = ledgerOf(
    [txn("order", "2026-09-03", 100)],
    [part("order", 1, "a", GROCERY, 50, false), part("order", 2, "b", FOOD, 50, false)],
  );
  assert.equal(search(ledger, { filter: { category: "food" } }).transactions[0].estimated, true);
  assert.deepEqual(search(ledger).transactions[0].parts, [
    { label: "a", category: "Groceries", amount: 50, estimated: true },
    { label: "b", category: "Food & Dining", amount: 50, estimated: true },
  ]);
});

// ── budgets ───────────────────────────────────────────────────────────────────

const budget = (over: Partial<BudgetDef>): BudgetDef => ({
  id: "food",
  name: "Food",
  amount: 5000,
  weeklyAmount: 1250,
  weeklyCount: 3,
  carryover: false,
  isRemainder: false,
  activeFrom: "2026-08-01",
  categoryIds: [FOOD],
  groupIds: [],
  ...over,
});
const GROCERIES_BUDGET = budget({ id: "home", name: "Groceries & home", categoryIds: [GROCERY, HOME], weeklyCount: 5 });

test("budget_status: each share is charged to its own budget and the order counts once", () => {
  const r = budgetStatus(basket(), [budget({}), GROCERIES_BUDGET], "2026-09", "2026-09-04");
  assert.ok("ceiling" in r);
  const [food, home] = r.budgets;
  assert.deepEqual([food.spent, home.spent], [360, 780]);
  assert.equal(r.spent_in_budgets, 1140);
  assert.deepEqual(food.this_week, { start: "2026-08-31", spent: 360, orders: 1, target_used_pct: 28.8 });
  assert.deepEqual(home.this_week, { start: "2026-08-31", spent: 780, orders: 1, target_used_pct: 62.4 });
});

test("budget_status: a share no budget covers is reported, or caught by the remainder", () => {
  const ledger = basket();
  const alone = budgetStatus(ledger, [budget({})], "2026-09", "2026-10-13");
  assert.ok("ceiling" in alone);
  assert.deepEqual([alone.budgets[0].spent, alone.not_covered_by_any_budget], [360, 780]);

  const misc = budget({ id: "misc", name: "Misc", categoryIds: [], isRemainder: true, weeklyAmount: null, weeklyCount: null });
  const caught = budgetStatus(ledger, [budget({}), misc], "2026-09", "2026-10-13");
  assert.ok("ceiling" in caught);
  assert.deepEqual(caught.budgets.map((b) => b.spent), [360, 780]);
  assert.equal("not_covered_by_any_budget" in caught, false);
});

test("budget_status: a group with a budget takes a split transaction whole", () => {
  const ledger = basket({}, { group_id: "g-trip" });
  const trips = budget({ id: "trips", name: "Trips", categoryIds: [], groupIds: ["g-trip"], weeklyAmount: null, weeklyCount: null });
  const r = budgetStatus(ledger, [budget({}), GROCERIES_BUDGET, trips], "2026-09", "2026-10-13");
  assert.ok("ceiling" in r);
  assert.deepEqual(r.budgets.map((b) => b.spent), [300, 0, 840]);
});

test("budgetMath: charges add up to the transaction, and only the largest counts the order", () => {
  const index = buildBudgetIndex([budget({}), GROCERIES_BUDGET]);
  const order = basket().byId.get("order")!;
  assert.deepEqual(chargesFor(order, index), [
    { budgetId: "home", amount: 780, countsAsOrder: true },
    { budgetId: "food", amount: 60, countsAsOrder: false },
  ]);
  const even = { shares: [{ category_id: FOOD, amount: 50 }, { category_id: GROCERY, amount: 50 }] };
  assert.deepEqual(chargesFor(even, index).map((c) => c.countsAsOrder), [true, false]);
  const unsplit = { shares: [{ category_id: null, amount: 75 }] };
  assert.deepEqual(chargesFor(unsplit, index), [{ budgetId: null, amount: 75, countsAsOrder: true }]);
});

test("budgetMath: an order whose largest share no budget covers counts toward no budget's orders", () => {
  const index = buildBudgetIndex([budget({})]);
  const mostlyHome = { shares: [{ category_id: FOOD, amount: 400 }, { category_id: HOME, amount: 440 }] };
  assert.deepEqual(chargesFor(mostlyHome, index), [
    { budgetId: "food", amount: 400, countsAsOrder: false },
    { budgetId: null, amount: 440, countsAsOrder: true },
  ]);
  const mostlyFood = { shares: [{ category_id: FOOD, amount: 440 }, { category_id: HOME, amount: 400 }] };
  assert.deepEqual(chargesFor(mostlyFood, index).map((c) => [c.budgetId, c.countsAsOrder]), [
    ["food", true],
    [null, false],
  ]);
});

test("budgetMath: two shares under one budget are one charge", () => {
  const index = buildBudgetIndex([GROCERIES_BUDGET]);
  const shares = [{ category_id: GROCERY, amount: 0.1 }, { category_id: HOME, amount: 0.2 }];
  assert.deepEqual(chargesFor({ shares }, index), [{ budgetId: "home", amount: 0.3, countsAsOrder: true }]);
});

// ── overview and month review ─────────────────────────────────────────────────

test("get_overview: a split transaction is used by each of its categories", () => {
  const r = overview(basket(), "2026-10-13", [], 0, 0);
  assert.deepEqual(r.categories.slice(0, 2), [
    { name: "Food & Dining", transactions: 2 },
    { name: "Groceries", transactions: 1 },
  ]);
  assert.deepEqual(r.months, [{ month: "2026-09", spent: 1140, income: 0, has_ai_review: false }]);
});

const stored = (over: Partial<StoredMonthSummary> = {}): StoredMonthSummary => ({
  month: "2026-09",
  highlights: ["One"],
  spend_slices: [{ label: "Household run", amount: 840, count: 1, txn_ids: ["order", "order"] }],
  category_breakdowns: [
    { category: "groceries", name: "Groceries", total: 840, one_liner: null, groups: [{ label: "Staples", amount: 840, count: 1, txn_ids: ["order"] }] },
    { category: "food", name: "Food & Dining", total: 360, one_liner: null, groups: [{ label: "Meals", amount: 360, count: 2, txn_ids: ["lunch", "order"] }] },
  ],
  generated_at: null,
  ...over,
});

test("get_month_review: a category whose total has moved since the review is marked stale", () => {
  const r = monthReview(basket(), "2026-09", stored(), []) as unknown as {
    categories: { name: string; stale?: boolean }[];
  };
  assert.deepEqual(r.categories.map((c) => [c.name, c.stale ?? false]), [
    ["Groceries", true],
    ["Food & Dining", false],
  ]);
});

test("get_month_review: expanding a label lists a transaction once however many shares it holds", () => {
  const r = monthReview(basket(), "2026-09", stored(), [], "household run") as unknown as {
    expanded: { transactions: { merchant: string }[] };
  };
  assert.deepEqual(r.expanded.transactions.map((t) => t.merchant), ["Quickmart"]);
});

test("get_month_review: expanding a figure that holds one share of a split transaction lists that share", () => {
  const review = stored({
    spend_slices: [
      { label: "Household run", amount: 840, count: 1, txn_ids: ["order"], txn_shares: { order: ["groceries", "food"] } },
    ],
    category_breakdowns: [
      {
        category: "food",
        name: "Food & Dining",
        total: 360,
        one_liner: null,
        groups: [{ label: "Meals", amount: 360, count: 2, txn_ids: ["lunch", "order"], txn_shares: { order: ["food"] } }],
      },
    ],
  });
  type Listed = { merchant: string; amount: number; of?: number; part?: string; category: string; parts?: unknown[] };
  const expand = (label: string) =>
    (monthReview(basket(), "2026-09", review, [], label) as unknown as { expanded: { amount: number; transactions: Listed[] } })
      .expanded;

  const meals = expand("meals");
  assert.deepEqual(
    meals.transactions.map((t) => [t.merchant, t.amount, t.of, t.part, t.category]),
    [
      ["Cafe", 300, undefined, undefined, "Food & Dining"],
      ["Quickmart", 60, 840, "chips", "Food & Dining"],
    ],
  );
  assert.equal(meals.transactions.reduce((sum, t) => sum + t.amount, 0), meals.amount);
  assert.equal("parts" in meals.transactions[1], false);

  const [whole] = expand("household run").transactions;
  assert.deepEqual([whole.amount, "of" in whole, Array.isArray(whole.parts)], [840, false, true]);
});
