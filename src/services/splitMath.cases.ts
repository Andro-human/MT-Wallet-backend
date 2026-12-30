/** The same file in MT-Wallet (src/lib/splitMath.cases.ts) and mtwallet-backend
 *  (src/services/splitMath.cases.ts). Change both together: it is what keeps
 *  the two copies of splitMath giving the same paise. */

export interface SplitCase {
  name: string;
  txn: { category_id: string | null; direction?: string | null };
  net: number;
  parts?: {
    position: number;
    label: string;
    category_id: string | null;
    amount: number | string;
    amount_entered: boolean;
  }[];
  shares: { category_id: string | null; amount: number; labels: string[]; estimated: boolean }[];
  dominant: string | null;
}

const part = (
  position: number,
  label: string,
  category_id: string | null,
  amount: number | string,
  amount_entered = true,
) => ({ position, label, category_id, amount, amount_entered });

export const SPLIT_CASES: SplitCase[] = [
  {
    name: "not split",
    txn: { category_id: "food", direction: "debit" },
    net: 840,
    shares: [{ category_id: "food", amount: 840, labels: [], estimated: false }],
    dominant: "food",
  },
  {
    name: "no category and no parts",
    txn: { category_id: null },
    net: 120.5,
    parts: [],
    shares: [{ category_id: null, amount: 120.5, labels: [], estimated: false }],
    dominant: null,
  },
  {
    name: "a single part is not a split",
    txn: { category_id: "food", direction: "debit" },
    net: 840,
    parts: [part(0, "milk", "grocery", 840)],
    shares: [{ category_id: "food", amount: 840, labels: [], estimated: false }],
    dominant: "food",
  },
  {
    name: "parts on a credit are ignored",
    txn: { category_id: "salary", direction: "credit" },
    net: 500,
    parts: [part(0, "a", "food", 250), part(1, "b", "home", 250)],
    shares: [{ category_id: "salary", amount: 500, labels: [], estimated: false }],
    dominant: "salary",
  },
  {
    name: "entered amounts that add up to the net",
    txn: { category_id: "grocery", direction: "debit" },
    net: 840,
    parts: [part(0, "milk", "grocery", 520), part(1, "chips", "food", 180), part(2, "detergent", "home", 140)],
    shares: [
      { category_id: "grocery", amount: 520, labels: ["milk"], estimated: false },
      { category_id: "food", amount: 180, labels: ["chips"], estimated: false },
      { category_id: "home", amount: 140, labels: ["detergent"], estimated: false },
    ],
    dominant: "grocery",
  },
  {
    name: "amounts arrive as strings and out of order",
    txn: { category_id: "grocery", direction: "debit" },
    net: 840,
    parts: [part(2, "detergent", "home", "140.00"), part(0, "milk", "grocery", "520.00"), part(1, "chips", "food", "180.00")],
    shares: [
      { category_id: "grocery", amount: 520, labels: ["milk"], estimated: false },
      { category_id: "food", amount: 180, labels: ["chips"], estimated: false },
      { category_id: "home", amount: 140, labels: ["detergent"], estimated: false },
    ],
    dominant: "grocery",
  },
  {
    name: "equal shares the app worked out are estimates",
    txn: { category_id: "grocery", direction: "debit" },
    net: 840,
    parts: [part(0, "milk", "grocery", 390, false), part(1, "chips", "food", 60), part(2, "detergent", "home", 390, false)],
    shares: [
      { category_id: "grocery", amount: 390, labels: ["milk"], estimated: true },
      { category_id: "food", amount: 60, labels: ["chips"], estimated: false },
      { category_id: "home", amount: 390, labels: ["detergent"], estimated: true },
    ],
    dominant: "grocery",
  },
  {
    name: "a refund shrinks every part in proportion",
    txn: { category_id: "grocery", direction: "debit" },
    net: 700,
    parts: [part(0, "milk", "grocery", 520), part(1, "chips", "food", 180), part(2, "detergent", "home", 140)],
    shares: [
      { category_id: "grocery", amount: 433.33, labels: ["milk"], estimated: true },
      { category_id: "food", amount: 150, labels: ["chips"], estimated: true },
      { category_id: "home", amount: 116.67, labels: ["detergent"], estimated: true },
    ],
    dominant: "grocery",
  },
  {
    name: "an amount edited upward scales the parts",
    txn: { category_id: "food", direction: "debit" },
    net: 900,
    parts: [part(0, "a", "food", 500), part(1, "b", "home", 340)],
    shares: [
      { category_id: "food", amount: 535.71, labels: ["a"], estimated: true },
      { category_id: "home", amount: 364.29, labels: ["b"], estimated: true },
    ],
    dominant: "food",
  },
  {
    name: "a hundred in three",
    txn: { category_id: "food", direction: "debit" },
    net: 100,
    parts: [part(0, "a", "food", 1, false), part(1, "b", "home", 1, false), part(2, "c", "grocery", 1, false)],
    shares: [
      { category_id: "food", amount: 33.34, labels: ["a"], estimated: true },
      { category_id: "home", amount: 33.33, labels: ["b"], estimated: true },
      { category_id: "grocery", amount: 33.33, labels: ["c"], estimated: true },
    ],
    dominant: "food",
  },
  {
    name: "divided per part, then merged by category",
    txn: { category_id: "home", direction: "debit" },
    net: 1,
    parts: [part(0, "a", "food", 1), part(1, "b", "home", 1), part(2, "c", "home", 1)],
    shares: [
      { category_id: "food", amount: 0.34, labels: ["a"], estimated: true },
      { category_id: "home", amount: 0.66, labels: ["b", "c"], estimated: true },
    ],
    dominant: "home",
  },
  {
    name: "a share of zero paise is dropped",
    txn: { category_id: "food", direction: "debit" },
    net: 0.02,
    parts: [part(0, "a", "food", 10), part(1, "b", "home", 10), part(2, "c", "grocery", 10)],
    shares: [
      { category_id: "food", amount: 0.01, labels: ["a"], estimated: true },
      { category_id: "home", amount: 0.01, labels: ["b"], estimated: true },
    ],
    dominant: "food",
  },
  {
    name: "every part in one category is one share",
    txn: { category_id: "food", direction: "debit" },
    net: 400,
    parts: [part(0, "pizza", "food", 300), part(1, "coke", "food", 100)],
    shares: [{ category_id: "food", amount: 400, labels: ["pizza", "coke"], estimated: false }],
    dominant: "food",
  },
  {
    name: "fully refunded",
    txn: { category_id: "food", direction: "debit" },
    net: 0,
    parts: [part(0, "a", "food", 300), part(1, "b", "home", 100)],
    shares: [{ category_id: "food", amount: 0, labels: [], estimated: false }],
    dominant: "food",
  },
  {
    name: "the largest category wins, not the largest part",
    txn: { category_id: "home", direction: "debit" },
    net: 840,
    parts: [part(0, "pizza", "food", 300), part(1, "detergent", "home", 350), part(2, "coke", "food", 190)],
    shares: [
      { category_id: "food", amount: 490, labels: ["pizza", "coke"], estimated: false },
      { category_id: "home", amount: 350, labels: ["detergent"], estimated: false },
    ],
    dominant: "food",
  },
  {
    name: "a tie goes to the earliest category",
    txn: { category_id: "home", direction: "debit" },
    net: 840,
    parts: [part(0, "milk", "grocery", 390), part(1, "chips", "food", 60), part(2, "detergent", "home", 390)],
    shares: [
      { category_id: "grocery", amount: 390, labels: ["milk"], estimated: false },
      { category_id: "food", amount: 60, labels: ["chips"], estimated: false },
      { category_id: "home", amount: 390, labels: ["detergent"], estimated: false },
    ],
    dominant: "grocery",
  },
  {
    name: "a part with no category",
    txn: { category_id: "food", direction: "debit" },
    net: 840,
    parts: [part(0, "something", null, 500), part(1, "chips", "food", 340)],
    shares: [
      { category_id: null, amount: 500, labels: ["something"], estimated: false },
      { category_id: "food", amount: 340, labels: ["chips"], estimated: false },
    ],
    dominant: null,
  },
  {
    name: "large amounts stay exact",
    txn: { category_id: "home", direction: "debit" },
    net: 1234567.89,
    parts: [part(0, "a", "home", 1000000), part(1, "b", "food", 234567.89)],
    shares: [
      { category_id: "home", amount: 1000000, labels: ["a"], estimated: false },
      { category_id: "food", amount: 234567.89, labels: ["b"], estimated: false },
    ],
    dominant: "home",
  },
  {
    name: "a large amount scaled by a refund",
    txn: { category_id: "home", direction: "debit" },
    net: 9876543.21,
    parts: [part(0, "a", "home", 9000000), part(1, "b", "food", 999999.99)],
    shares: [
      { category_id: "home", amount: 8888888.9, labels: ["a"], estimated: true },
      { category_id: "food", amount: 987654.31, labels: ["b"], estimated: true },
    ],
    dominant: "home",
  },
];
