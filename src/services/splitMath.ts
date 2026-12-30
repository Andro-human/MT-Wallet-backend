/** Port of MT-Wallet src/lib/splitMath.ts. Keep the two in step: both run
 *  splitMath.cases.ts, which is the same file in each repo. */

export interface SplitPart {
  position: number;
  label: string;
  category_id: string | null;
  amount: number | string;
  amount_entered: boolean;
}

export interface Share {
  category_id: string | null;
  amount: number;
  labels: string[];
  /** Not a figure the user entered: the app worked it out, or it was scaled to
   *  a net that differs from what the parts add up to. */
  estimated: boolean;
}

export interface Splittable {
  category_id?: string | null;
  direction?: string | null;
}

const toPaise = (n: number | string) => Math.round(Number(n) * 100);

/** The parts that divide this transaction, in order, or null when it is not
 *  split. Parts on a credit are ignored. */
export function activeParts<P extends SplitPart>(txn: Splittable, parts: P[] | undefined): P[] | null {
  if (!parts || parts.length < 2 || txn.direction === "credit") return null;
  return [...parts].sort((a, b) => a.position - b.position);
}

/** `net` divided among the transaction's categories. The amounts add up to
 *  `net` exactly. One share means every total treats it as not split. */
export function categoryShares(txn: Splittable, net: number, parts: SplitPart[] | undefined): Share[] {
  const whole: Share[] = [{ category_id: txn.category_id ?? null, amount: net, labels: [], estimated: false }];
  const ordered = activeParts(txn, parts);
  if (!ordered) return whole;

  const weights = ordered.map((p) => toPaise(p.amount));
  const totalWeight = weights.reduce((s, w) => s + w, 0);
  const netPaise = toPaise(net);
  if (totalWeight <= 0 || netPaise <= 0 || weights.some((w) => w < 0)) return whole;

  // BigInt: paise times paise passes 2^53 from about ₹9 lakh.
  const total = BigInt(totalWeight);
  const paise = weights.map((w) => Number((BigInt(netPaise) * BigInt(w)) / total));
  const remainder = weights.map((w) => (BigInt(netPaise) * BigInt(w)) % total);
  let left = netPaise - paise.reduce((s, p) => s + p, 0);
  const byRemainder = ordered
    .map((_, i) => i)
    .sort((a, b) => (remainder[a] === remainder[b] ? a - b : remainder[a] > remainder[b] ? -1 : 1));
  for (const i of byRemainder) {
    if (left <= 0) break;
    paise[i] += 1;
    left -= 1;
  }

  // Divided per part first and merged second. Merging first can differ by a paisa.
  const scaled = netPaise !== totalWeight;
  const merged = new Map<string, { category_id: string | null; paise: number; labels: string[]; estimated: boolean }>();
  ordered.forEach((p, i) => {
    if (paise[i] <= 0) return;
    const key = p.category_id ?? "";
    const share = merged.get(key) ?? { category_id: p.category_id ?? null, paise: 0, labels: [], estimated: false };
    share.paise += paise[i];
    share.labels.push(p.label);
    share.estimated = share.estimated || scaled || !p.amount_entered;
    merged.set(key, share);
  });

  return [...merged.values()].map((s) => ({
    category_id: s.category_id,
    amount: s.paise / 100,
    labels: s.labels,
    estimated: s.estimated,
  }));
}

/** The single category a split transaction is shown under: the one holding the
 *  most of the stored amounts, the earliest on a tie. The transaction's own
 *  category when it is not split. */
export function dominantCategoryId(txn: Splittable, parts: SplitPart[] | undefined): string | null {
  const ordered = activeParts(txn, parts);
  if (!ordered) return txn.category_id ?? null;
  const sums = new Map<string, { category_id: string | null; paise: number }>();
  for (const p of ordered) {
    const key = p.category_id ?? "";
    const sum = sums.get(key) ?? { category_id: p.category_id ?? null, paise: 0 };
    sum.paise += toPaise(p.amount);
    sums.set(key, sum);
  }
  let best: { category_id: string | null; paise: number } | null = null;
  for (const sum of sums.values()) if (!best || sum.paise > best.paise) best = sum;
  return best?.category_id ?? null;
}
