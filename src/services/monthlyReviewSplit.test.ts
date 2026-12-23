import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  assembleReviewPayload,
  reconcilePartition,
  reconcileParts,
  reconcileSubmission,
  ReviewSubmissionSchema,
  type ReviewInputs,
  type ReviewPart,
  type ReviewPayload,
} from "./monthlyReview.js";
import { PINNED_INPUTS } from "./monthlyReview.pinned.js";

const pinned = JSON.parse(
  readFileSync(new URL("./monthlyReview.pinned.json", import.meta.url), "utf8"),
) as { payload: unknown; idByOrdinal: [number, string][] };

const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

test("a month with no split transactions builds the payload it always has", () => {
  const { payload, idByOrdinal } = assembleReviewPayload(PINNED_INPUTS);
  assert.deepEqual(plain(payload), pinned.payload);
  assert.equal(JSON.stringify(payload), JSON.stringify(pinned.payload));
  assert.deepEqual([...idByOrdinal], pinned.idByOrdinal);
});

test("a refunded leg of a combined purchase keeps its fields in the order they were always sent", () => {
  const { payload } = assembleReviewPayload({
    ...PINNED_INPUTS,
    refundLinks: [
      ...PINNED_INPUTS.refundLinks,
      { original_transaction_id: "t-pay-1", refund_transaction_id: "t-refund-credit", linked_amount: 10 },
    ],
  });
  const leg = payload.items.flatMap((i) => i.txns).find((t) => t.refunded === 10)!;
  assert.deepEqual(Object.keys(leg), ["n", "d", "merchant", "note", "amount", "refunded", "c"]);
  const inDay = payload.days.flatMap((d) => d.txns).find((t) => t.n === leg.n)!;
  assert.deepEqual(Object.keys(inDay), ["n", "d", "merchant", "note", "amount", "c"]);
});

const ORDER_PARTS: ReviewPart[] = [
  { transaction_id: "t-order", position: 1, label: "milk", category_id: "cat-grocery", amount: 520, amount_entered: true },
  { transaction_id: "t-order", position: 2, label: "chips", category_id: "cat-food", amount: 60, amount_entered: true },
  { transaction_id: "t-order", position: 3, label: "detergent", category_id: "cat-grocery", amount: 260, amount_entered: true },
];

const build = (parts: ReviewPart[], over: Partial<ReviewInputs> = {}) =>
  assembleReviewPayload({ ...PINNED_INPUTS, ...over, parts });

const item = (payload: ReviewPayload, key: string) => payload.items.find((i) => i.key === key)!;
const day = (payload: ReviewPayload, d: string) => payload.days.find((x) => x.day === d)!;
const unsplit = assembleReviewPayload(PINNED_INPUTS).payload;

test("a split transaction is one row per category, each under its own item", () => {
  const { payload, idByOrdinal } = build(ORDER_PARTS);
  const grocery = item(payload, "cat:cat-grocery");
  const food = item(payload, "cat:cat-food");

  assert.deepEqual(grocery.txns, [
    { n: 2, d: "2026-09-03", merchant: "Quickmart", note: "milk + detergent", amount: 780, s: "s1", of: 840 },
  ]);
  assert.deepEqual(food.txns, [
    { n: 1, d: "2026-09-03", merchant: "Cafe", note: " thali ", amount: 320.5 },
    { n: 3, d: "2026-09-03", merchant: "Quickmart", note: "chips", amount: 60, s: "s1", of: 840 },
  ]);
  assert.deepEqual([grocery.total, food.total], [780, 380.5]);
  assert.deepEqual([idByOrdinal.get(2), idByOrdinal.get(3)], ["t-order", "t-order"]);
  assert.equal(idByOrdinal.size, 9);
});

test("splitting moves money between items and changes no total", () => {
  const { payload } = build(ORDER_PARTS);
  assert.deepEqual(payload.totals, unsplit.totals);
  assert.deepEqual(payload.excluded, unsplit.excluded);
  const sum = payload.items.reduce((s, i) => s + Math.round(i.total * 100), 0) / 100;
  assert.equal(sum, payload.totals.spent);
});

test("a split reopens the items it touches and leaves every other item and its day alone", () => {
  const { payload } = build(ORDER_PARTS);
  for (const key of ["cat:cat-shopping", "group:g-trip", "cat:uncategorized", "cat:cat-removed"]) {
    assert.equal(item(payload, key).fingerprint, item(unsplit, key).fingerprint, key);
  }
  for (const key of ["cat:cat-grocery", "cat:cat-food"]) {
    assert.notEqual(item(payload, key).fingerprint, item(unsplit, key).fingerprint, key);
    assert.equal(item(payload, key).needs_regen, true, key);
  }

  const before = day(unsplit, "2026-09-03");
  const after = day(payload, "2026-09-03");
  assert.equal(after.notes_fingerprint, before.notes_fingerprint);
  assert.equal(after.total, before.total);
  assert.deepEqual(after.txns.map((t) => [t.n, t.amount, t.note, t.s, t.of]), [
    [1, 320.5, " thali ", undefined, undefined],
    [2, 780, "milk + detergent", "s1", 840],
    [3, 60, "chips", "s1", 840],
  ]);
});

test("a share's own amount, label and category are what reopen its item", () => {
  const base = build(ORDER_PARTS).payload;
  const fingerprints = (payload: ReviewPayload) =>
    ["cat:cat-grocery", "cat:cat-food"].map((key) => item(payload, key).fingerprint);
  const withPart = (index: number, change: Partial<ReviewPart>) =>
    build(ORDER_PARTS.map((p, i) => (i === index ? { ...p, ...change } : p))).payload;

  const renamed = fingerprints(withPart(1, { label: "crisps" }));
  assert.equal(renamed[0], fingerprints(base)[0]);
  assert.notEqual(renamed[1], fingerprints(base)[1]);

  const moved = withPart(1, { category_id: "cat-home" });
  assert.equal(item(moved, "cat:cat-grocery").fingerprint, fingerprints(base)[0]);
  assert.equal(item(moved, "cat:cat-food").fingerprint, item(unsplit, "cat:cat-food").fingerprint);
  assert.deepEqual(item(moved, "cat:cat-home").txns.map((t) => [t.amount, t.note]), [[60, "chips"]]);
});

test("the whole amount and the estimate mark reopen a share's item, since a line may quote either", () => {
  const groceries = (payload: ReviewPayload) => item(payload, "cat:cat-grocery");
  const base = groceries(build(ORDER_PARTS).payload);

  const bigger = groceries(
    build(
      ORDER_PARTS.map((p) => (p.label === "chips" ? { ...p, amount: 120 } : p)),
      { txnsRaw: PINNED_INPUTS.txnsRaw.map((t) => (t.id === "t-order" ? { ...t, amount: 900 } : t)) },
    ).payload,
  );
  const share = (i: ReturnType<typeof groceries>) => i.txns.find((t) => t.s)!;
  assert.deepEqual([share(base).amount, share(base).of], [780, 840]);
  assert.deepEqual([share(bigger).amount, share(bigger).of], [780, 900]);
  assert.notEqual(bigger.fingerprint, base.fingerprint);

  const guessed = groceries(build(ORDER_PARTS.map((p) => ({ ...p, amount_entered: p.label !== "milk" }))).payload);
  assert.deepEqual([share(guessed).amount, share(guessed).est], [780, true]);
  assert.notEqual(guessed.fingerprint, base.fingerprint);
});

test("parts that leave a single share change nothing about the row", () => {
  const sameCategory = ORDER_PARTS.map((p) => ({ ...p, category_id: "cat-grocery" }));
  assert.deepEqual(plain(build(sameCategory).payload), pinned.payload);
  assert.deepEqual(plain(build([ORDER_PARTS[0]]).payload), pinned.payload);

  const elsewhere = build(ORDER_PARTS.map((p) => ({ ...p, category_id: "cat-home" }))).payload;
  assert.deepEqual(item(elsewhere, "cat:cat-home").txns, [
    { n: 2, d: "2026-09-03", merchant: "Quickmart", note: "milk + chips + detergent", amount: 840 },
  ]);
  assert.equal(item(elsewhere, "cat:cat-grocery"), undefined);
});

test("a group takes a split transaction whole", () => {
  const tripParts: ReviewPart[] = [
    { transaction_id: "t-trip", position: 1, label: "room", category_id: "cat-travel", amount: 4000, amount_entered: true },
    { transaction_id: "t-trip", position: 2, label: "dinner", category_id: "cat-food", amount: 200, amount_entered: true },
  ];
  assert.deepEqual(plain(build(tripParts).payload), pinned.payload);
});

test("a refunded split transaction scales its shares, marks them estimated and drops the refund figure", () => {
  const parts: ReviewPart[] = [
    { transaction_id: "t-refunded", position: 1, label: "shoes", category_id: "cat-shopping", amount: 800, amount_entered: true },
    { transaction_id: "t-refunded", position: 2, label: "socks", category_id: "cat-home", amount: 200, amount_entered: true },
  ];
  const { payload } = build(parts);
  assert.deepEqual(item(payload, "cat:cat-home").txns, [
    { n: 4, d: "2026-09-05", merchant: "Shop", note: "socks", amount: 140, s: "s1", of: 700, est: true },
  ]);
  const shoes = item(payload, "cat:cat-shopping").txns.find((t) => t.s === "s1")!;
  assert.deepEqual([shoes.amount, shoes.of, shoes.est, "refunded" in shoes], [560, 700, true, false]);
  assert.equal(payload.totals.spent, unsplit.totals.spent);
});

test("equal shares the app worked out are marked estimated", () => {
  const parts = ORDER_PARTS.map((p) => ({ ...p, amount: 280, amount_entered: false }));
  const { payload } = build(parts);
  assert.deepEqual(
    [item(payload, "cat:cat-grocery"), item(payload, "cat:cat-food")].map((i) => {
      const share = i.txns.find((t) => t.s)!;
      return [share.amount, share.est];
    }),
    [
      [560, true],
      [280, true],
    ],
  );
});

test("two split transactions get their own tags", () => {
  const parts: ReviewPart[] = [
    ...ORDER_PARTS,
    { transaction_id: "t-lunch", position: 1, label: "thali", category_id: "cat-food", amount: 300, amount_entered: true },
    { transaction_id: "t-lunch", position: 2, label: "tip", category_id: null, amount: 20.5, amount_entered: true },
  ];
  const { payload } = build(parts);
  const tags = payload.items.flatMap((i) => i.txns).filter((t) => t.s).map((t) => [t.n, t.s, t.amount]);
  assert.deepEqual(tags.sort((a, b) => (a[0] as number) - (b[0] as number)), [
    [1, "s1", 300],
    [2, "s1", 20.5],
    [3, "s2", 780],
    [4, "s2", 60],
  ]);
  assert.deepEqual(item(payload, "cat:uncategorized").txns.map((t) => [t.n, t.amount]), [
    [2, 20.5],
    [9, 75.25],
  ]);
});

const submissionFor = (payload: ReviewPayload, over: Record<string, unknown> = {}) =>
  ReviewSubmissionSchema.parse({
    month: payload.month,
    review: { highlights: ["First.", "Second."], model: "test" },
    items: payload.items.map((i) => ({ key: i.key, groups: [{ label: "All", ordinals: i.txns.map((t) => t.n) }] })),
    ...over,
  });

test("a month with a split transaction reconciles, ordinal by ordinal", () => {
  const { payload, idByOrdinal } = build(ORDER_PARTS);
  const submission = submissionFor(payload, {
    slices: [
      { label: "Home run", ordinals: [2, 3] },
      { label: "Rest", ordinals: [1, 4, 5, 6, 7, 8, 9] },
    ],
    days: payload.days
      .filter((d) => d.needs_summary)
      .map((d) => ({ day: d.day, summary: "Bought things.", groups: [{ label: "All", ordinals: d.txns.map((t) => t.n) }] })),
  });
  const r = reconcileSubmission(payload, submission, [], payload.month, idByOrdinal);
  assert.deepEqual(r.errors, []);

  const home = r.slices.find((s) => s.label === "Home run")!;
  assert.deepEqual([home.amount, home.count, home.txn_ids], [840, 1, ["t-order"]]);
  assert.deepEqual(home.txn_shares, { "t-order": ["groceries", "food"] });
  assert.equal("txn_shares" in r.slices.find((s) => s.label === "Rest")!, false);
  const third = r.days.find((d) => d.day === "2026-09-03")!;
  assert.deepEqual([third.groups[0].amount, third.groups[0].count], [1160.5, 2]);
  assert.equal("txn_shares" in third.groups[0], false);
  const food = r.breakdowns.find((b) => b.category === "food")!;
  assert.deepEqual(food.groups[0], {
    label: "All",
    amount: 380.5,
    count: 2,
    txn_ids: ["t-lunch", "t-order"],
    txn_shares: { "t-order": ["food"] },
  });
});

test("a slice holding one share of a split transaction records which", () => {
  const { payload, idByOrdinal } = build(ORDER_PARTS);
  const submission = submissionFor(payload, {
    slices: [
      { label: "Snacks", ordinals: [1, 3] },
      { label: "Rest", ordinals: [2, 4, 5, 6, 7, 8, 9], parts: [{ label: "Staples", ordinals: [2] }] },
    ],
  });
  const r = reconcileSubmission(payload, submission, [], payload.month, idByOrdinal);
  assert.deepEqual(r.errors, []);
  const snacks = r.slices.find((s) => s.label === "Snacks")!;
  const rest = r.slices.find((s) => s.label === "Rest")!;
  assert.deepEqual([snacks.amount, snacks.txn_shares], [380.5, { "t-order": ["food"] }]);
  assert.deepEqual(rest.txn_shares, { "t-order": ["groceries"] });
  const staples = rest.parts!.find((p) => p.label === "Staples")!;
  const others = rest.parts!.find((p) => p.label === "Everything else")!;
  assert.deepEqual([staples.amount, staples.txn_shares], [780, { "t-order": ["groceries"] }]);
  assert.equal("txn_shares" in others, false);
});

test("the whole of a split transaction may be named wherever one of its shares sits", () => {
  const { payload, idByOrdinal } = build(ORDER_PARTS);
  const withFigure = (figure: string) =>
    submissionFor(payload, {
      items: payload.items.map((i) => ({
        key: i.key,
        one_liner: i.key === "cat:cat-food" ? `Chips from a ${figure} order.` : null,
        groups: [{ label: "All", ordinals: i.txns.map((t) => t.n) }],
      })),
      slices: [
        { label: "Snacks", ordinals: [3], one_liner: `Part of a ${figure} order.` },
        { label: "Rest", ordinals: [1, 2, 4, 5, 6, 7, 8, 9] },
      ],
      days: [
        {
          day: "2026-09-03",
          summary: `Lunch and a ${figure} grocery order.`,
          groups: [{ label: "All", ordinals: [1, 2, 3] }],
        },
      ],
    });

  const good = reconcileSubmission(payload, withFigure("₹840"), [], payload.month, idByOrdinal);
  assert.deepEqual([good.errors, good.warnings], [[], []]);
  assert.equal(good.breakdowns.find((b) => b.category === "food")!.one_liner, "Chips from a ₹840 order.");
  assert.equal(good.slices.find((s) => s.label === "Snacks")!.one_liner, "Part of a ₹840 order.");
  assert.equal(good.days.length, 1);

  const bad = reconcileSubmission(payload, withFigure("₹841"), [], payload.month, idByOrdinal);
  assert.equal(bad.warnings.length, 2);
  assert.ok(bad.errors.some((e) => e.includes("day 2026-09-03")), bad.errors.join(" | "));
});

test("the whole is not a figure for a slice that holds none of its shares", () => {
  const { payload, idByOrdinal } = build(ORDER_PARTS);
  const submission = submissionFor(payload, {
    slices: [
      { label: "Order", ordinals: [2, 3] },
      { label: "Rest", ordinals: [1, 4, 5, 6, 7, 8, 9], one_liner: "Nothing like the ₹840 order." },
    ],
  });
  const r = reconcileSubmission(payload, submission, [], payload.month, idByOrdinal);
  assert.equal(r.slices.find((s) => s.label === "Rest")!.one_liner, null);
  assert.equal(r.warnings.length, 1);
});

test("a share left out of every group is still an uncovered ordinal", () => {
  const { payload, idByOrdinal } = build(ORDER_PARTS);
  const submission = submissionFor(payload, {
    slices: [{ label: "Most", ordinals: [1, 2, 4, 5, 6, 7, 8, 9] }],
  });
  const r = reconcileSubmission(payload, submission, [], payload.month, idByOrdinal);
  assert.ok(r.errors.some((e) => e.includes("ordinals not covered: 3")), r.errors.join(" | "));
});

test("slice parts count a split transaction once and keep its id once", () => {
  const { payload, idByOrdinal } = build(ORDER_PARTS);
  const submission = submissionFor(payload, {
    slices: [
      {
        label: "Everything",
        ordinals: [1, 2, 3, 4, 5, 6, 7, 8, 9],
        parts: [{ label: "Lunch", ordinals: [1] }],
      },
    ],
  });
  const r = reconcileSubmission(payload, submission, [], payload.month, idByOrdinal);
  assert.deepEqual(r.errors, []);
  const [lunch, rest] = r.slices[0].parts!;
  assert.deepEqual([lunch.count, lunch.txn_ids], [1, ["t-lunch"]]);
  assert.equal(rest.count, 7);
  assert.equal(rest.txn_ids!.filter((id) => id === "t-order").length, 1);
  assert.equal(r.slices[0].count, 8);
});

test("reconcilePartition and reconcileParts count by transaction when told which rows are shares", () => {
  const amounts = new Map([
    [1, 60],
    [2, 780],
    [3, 100],
  ]);
  const tags = new Map([
    [1, { tag: "s1", slug: "food" }],
    [2, { tag: "s1", slug: "grocery" }],
  ]);
  const ids = new Map([
    [1, "a"],
    [2, "a"],
    [3, "b"],
  ]);
  const errors: string[] = [];
  const together = reconcilePartition("x", amounts, [{ label: "all", ordinals: [1, 2, 3] }], 940, errors, ids, tags);
  assert.deepEqual(together, [
    { label: "all", amount: 940, count: 2, txn_ids: ["a", "b"], txn_shares: { a: ["food", "grocery"] } },
  ]);
  const apart = reconcilePartition(
    "x",
    amounts,
    [
      { label: "one", ordinals: [1] },
      { label: "two", ordinals: [2, 3] },
    ],
    940,
    errors,
    ids,
    tags,
  );
  assert.deepEqual(apart.map((g) => [g.label, g.count, g.txn_ids, g.txn_shares]), [
    ["two", 2, ["a", "b"], { a: ["grocery"] }],
    ["one", 1, ["a"], { a: ["food"] }],
  ]);
  const parts = reconcileParts("x", [1, 2, 3], 940, [{ label: "first", ordinals: [3] }], amounts, errors, ids, tags);
  assert.deepEqual(parts, [
    { label: "first", amount: 100, count: 1, txn_ids: ["b"] },
    { label: "Everything else", amount: 840, count: 1, txn_ids: ["a"], txn_shares: { a: ["food", "grocery"] } },
  ]);
  assert.deepEqual(errors, []);
});
