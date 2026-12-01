import type { NormalizedAsset, NormalizedImport, NormalizedTransaction, Refusal, SchemeSummary } from "./casNormalize.js";
import type { ExistingLedgerRow } from "./importPlan.js";
import { stockAsset, type BrokerNormalized } from "./brokerNormalize.js";
import { BadPasswordError, UnreadableStatementError } from "./casParse.js";
import { divideDecimal, scaledAt, toScaled } from "./units.js";

export interface PdfItem {
  page: number;
  x: number;
  y: number;
  width: number;
  str: string;
}

interface Line {
  page: number;
  y: number;
  items: PdfItem[];
}

/**
 * pdfjs detaches the buffer it is given, so it reads a copy: the CAS parser
 * may need the same bytes afterwards. Errors are replaced with fixed ones
 * because pdfjs messages can quote the document.
 */
export async function readPdfItems(bytes: Uint8Array, password: string): Promise<PdfItem[]> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  let doc: Awaited<ReturnType<typeof pdfjs.getDocument>["promise"]>;
  try {
    doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), password, isEvalSupported: false, verbosity: 0 }).promise;
  } catch (err) {
    if ((err as { name?: string } | null)?.name === "PasswordException") throw new BadPasswordError("bad password");
    throw new UnreadableStatementError("unreadable");
  }
  try {
    const items: PdfItem[] = [];
    for (let page = 1; page <= doc.numPages; page++) {
      const content = await (await doc.getPage(page)).getTextContent();
      for (const item of content.items) {
        if (!("str" in item) || !item.str.trim()) continue;
        items.push({ page, x: item.transform[4], y: item.transform[5], width: item.width, str: item.str.trim() });
      }
    }
    return items;
  } catch {
    throw new UnreadableStatementError("unreadable");
  } finally {
    await doc.destroy();
  }
}

const NUM_RE = /^-?\d+(?:\.\d+)?$/;
const INT_RE = /^-?\d+$/;
const ISIN_RE = /^IN[A-Z0-9]{10}$/;
const DATE_RE = /^(\d{2})-(\d{2})-(\d{4})$/;
const TIME_RE = /^\d{2}:\d{2}:\d{2}$/;
/**
 * Exchange order numbers: NSE prints 16 digits, BSE 19 (the last 3 wrap onto
 * the next line). Notes from 2023 to early 2025 cut BSE numbers to their
 * first 16 digits with no wrap; those are completed from the stored order
 * history by completeBseOrderKeys, or the note is refused.
 */
const ORDER_DIGITS: Record<string, number[]> = { NSE: [16], BSE: [16, 19] };

const center = (item: PdfItem) => item.x + item.width / 2;
const paise = (text: string) => scaledAt(text, 2);
const isoDate = (text: string | null) => {
  const m = text ? DATE_RE.exec(text) : null;
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
};
const rupees = (p: bigint) => {
  const abs = p < 0n ? -p : p;
  return `${p < 0n ? "-" : ""}${abs / 100n}.${(abs % 100n).toString().padStart(2, "0")}`;
};
const amountText = (p: bigint) => rupees(p).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1");

export function toLines(items: PdfItem[]): Line[] {
  const byKey = new Map<string, Line>();
  for (const item of items) {
    const y = Math.round(item.y);
    const key = `${item.page}:${y}`;
    const line = byKey.get(key) ?? { page: item.page, y, items: [] };
    line.items.push(item);
    byKey.set(key, line);
  }
  return [...byKey.values()]
    .map((line) => ({ ...line, items: line.items.sort((a, b) => a.x - b.x) }))
    .sort((a, b) => a.page - b.page || b.y - a.y);
}

function valueAfter(lines: Line[], label: string): string | null {
  for (const line of lines) {
    const at = line.items.findIndex((item) => item.str === label);
    if (at >= 0) return line.items[at + 1]?.str ?? null;
  }
  return null;
}

/** The 2026 layout prints "Contract Note no.", the 2024 one "Contract Note no". */
const NOTE_LABELS = ["Contract Note no.", "Contract Note no"];

export function isContractNote(items: PdfItem[]): boolean {
  const first = items.filter((item) => item.page === 1).map((item) => item.str);
  return NOTE_LABELS.some((label) => first.includes(label)) && first.includes("Unique Client Code");
}

const fail = (code: string, message: string): BrokerNormalized => ({ import: null, schemes: [], refusals: [{ code, message }] });
const layout = (what: string) =>
  fail("unsupported_layout", `This contract note's layout is not supported yet (${what}). Nothing was imported.`);
const check = (what: string) => fail("checks_failed", `This contract note does not add up: ${what}. Nothing was imported.`);

interface SummaryRow {
  isin: string;
  name: string;
  buyQty: bigint;
  buyBrokerage: string;
  sellQty: bigint;
  sellBrokerage: string;
  netQty: bigint;
}

interface Fill {
  orderNo: string;
  orderCenter: number;
  name: string;
  exchange: string;
  side: "B" | "S";
  qty: bigint;
  price: string;
  netRate: string;
  /** Printed sign: receivable on a sell, payable (negative) on a buy. */
  netTotal: bigint;
  isin?: string;
}

const CHARGE_KINDS = ["brokerage", "exchange", "gst", "stt", "sebi", "ipft", "stamp"] as const;
type ChargeKind = (typeof CHARGE_KINDS)[number];
const CHARGE_LABEL: Record<ChargeKind, string> = {
  brokerage: "brokerage",
  exchange: "exchange",
  gst: "GST",
  stt: "STT",
  sebi: "SEBI",
  ipft: "IPFT",
  stamp: "stamp duty",
};

function chargeRowKind(label: string): ChargeKind | "obligation" | "net" | "settlement" | null {
  if (label.startsWith("Settlement Number")) return "settlement";
  if (label.startsWith("Pay In / Pay Out Obligation")) return "obligation";
  if (label.startsWith("Taxable Value of Supply (Brokerage)")) return "brokerage";
  if (label.startsWith("Exchange Transaction Charges")) return "exchange";
  if (/^(CGST|SGST|IGST|UTT)\b/.test(label)) return "gst";
  if (label.startsWith("Securities Transaction Tax")) return "stt";
  if (label.startsWith("SEBI Turnover Fees")) return "sebi";
  if (label.startsWith("Stamp Duty")) return "stamp";
  if (label.startsWith("IPFT Charges")) return "ipft";
  if (label.startsWith("Net Amount Receivable")) return "net";
  return null;
}

interface ChargesTable {
  obligation: bigint;
  net: bigint;
  charges: Record<ChargeKind, bigint>;
  optionsValues: boolean;
}

/** Columns are told apart by position: an empty column prints nothing, and values are centred under their header. */
function readChargesTable(lines: Line[]): ChargesTable | BrokerNormalized {
  const at = lines.findIndex((l) => l.items.some((i) => i.str === "Equity") && l.items.some((i) => i.str === "Net Total"));
  if (at < 0) return layout("no charges table");
  const header = lines[at];
  const options = lines
    .filter((l) => l.page === header.page && Math.abs(l.y - header.y) <= 20)
    .flatMap((l) => l.items)
    .find((i) => i.str.startsWith("Future"));
  if (!options) return layout("charges table columns");
  const columns: [string, number][] = [
    ["equity", center(header.items.find((i) => i.str === "Equity")!)],
    ["options", center(options)],
    ["net", center(header.items.find((i) => i.str === "Net Total")!)],
  ];
  const nearest = (item: PdfItem) =>
    columns.reduce((best, col) => (Math.abs(col[1] - center(item)) < Math.abs(best[1] - center(item)) ? col : best))[0];

  const charges = Object.fromEntries(CHARGE_KINDS.map((k) => [k, 0n])) as Record<ChargeKind, bigint>;
  let obligation: bigint | null = null;
  let optionsValues = false;
  for (const line of lines.slice(at + 1)) {
    if (line.page !== header.page) break;
    const [label, ...cells] = line.items;
    if (center(label) >= columns[0][1] - 100) continue;
    const kind = chargeRowKind(label.str);
    let equity = 0n;
    for (const cell of cells) {
      if (!NUM_RE.test(cell.str)) return layout("charges table value");
      const column = nearest(cell);
      if (column === "equity") equity = paise(cell.str);
      if (column === "options" && kind !== "settlement" && paise(cell.str) !== 0n) optionsValues = true;
    }
    if (kind === "settlement") continue;
    if (kind === null) {
      if (equity !== 0n) return layout(`unknown charge "${label.str.slice(0, 40)}"`);
      continue;
    }
    if (kind === "obligation") obligation = equity;
    else if (kind === "net") {
      if (obligation === null) return layout("charges table order");
      return { obligation, net: equity, charges, optionsValues };
    } else charges[kind] += equity;
  }
  return layout("charges table has no net amount");
}

interface DpCharges {
  rows: { label: string; charge: bigint; total: bigint }[];
}

function readDpInvoice(lines: Line[], tradeDate: string): DpCharges | BrokerNormalized | null {
  const at = lines.findIndex(
    (l) => l.items.some((i) => i.str === "Transaction description") && l.items.some((i) => i.str === "Total amount"),
  );
  if (at < 0) return null;
  const rows: DpCharges["rows"] = [];
  for (const line of lines.slice(at + 1)) {
    const s = line.items.map((i) => i.str);
    if (s[0] === "Total") {
      const total = s[s.length - 1];
      if (!NUM_RE.test(total)) return layout("DP invoice total");
      const sum = rows.reduce((a, r) => a + r.total, 0n);
      if (sum !== paise(total)) return check("the DP charges do not add up to the invoice total");
      return { rows };
    }
    const dateAt = s.findIndex((v) => DATE_RE.test(v));
    if (dateAt < 0) continue;
    const description = s.slice(dateAt + 1, -3).join(" ");
    const [charge, gst, total] = s.slice(-3);
    // "CDSL DP Charges" and "Groww DP Charges" since 2026; one "DP Charges" line before.
    const label = /^(?:(.+) )?DP Charges$/.exec(description);
    if (!label || ![charge, gst, total].every((v) => v !== undefined && NUM_RE.test(v))) {
      return layout("DP invoice row");
    }
    if (isoDate(s[dateAt]) !== tradeDate) return check("a DP charge is dated another day");
    if (paise(charge) + paise(gst) !== paise(total)) return check("a DP charge plus its GST does not equal its total");
    rows.push({ label: label[1] ?? "DP", charge: paise(charge), total: paise(total) });
  }
  return layout("DP invoice has no total");
}

function parseFill(line: Line): Fill | null {
  const s = line.items.map((i) => i.str);
  if (!TIME_RE.test(s[1] ?? "") || !/^\d+$/.test(s[2] ?? "") || !TIME_RE.test(s[3] ?? "")) return null;
  const ex = s.findIndex((v, i) => i >= 4 && (v === "NSE" || v === "BSE") && (s[i + 1] === "B" || s[i + 1] === "S"));
  if (ex < 0) return null;
  const [qty, price, netRate, netTotal] = s.slice(ex + 2, ex + 6);
  if (![qty, price, netRate, netTotal].every((v) => v !== undefined && NUM_RE.test(v)) || !INT_RE.test(qty)) return null;
  if (s.slice(ex + 6).some((v) => NUM_RE.test(v))) return null;
  return {
    orderNo: s[0],
    orderCenter: center(line.items[0]),
    name: s.slice(4, ex).join(" "),
    exchange: s[ex],
    side: s[ex + 1] as "B" | "S",
    qty: BigInt(qty),
    price,
    netRate,
    netTotal: paise(netTotal),
  };
}

/** Largest remainder in paise, ties to the lower ISIN, so the parts always sum to `total`. */
export function splitPaise(total: bigint, weights: [string, bigint][]): Map<string, bigint> {
  const sum = weights.reduce((a, [, w]) => a + w, 0n);
  const out = new Map<string, bigint>();
  if (total === 0n) return out;
  if (sum <= 0n) throw new Error("nothing to split across");
  const parts = weights.map(([isin, w]) => ({ isin, base: (total * w) / sum, rem: (total * w) % sum }));
  let left = total - parts.reduce((a, p) => a + p.base, 0n);
  parts.sort((a, b) => (a.rem === b.rem ? a.isin.localeCompare(b.isin) : a.rem > b.rem ? -1 : 1));
  for (const p of parts) {
    out.set(p.isin, p.base + (left > 0n ? 1n : 0n));
    if (left > 0n) left -= 1n;
  }
  return out;
}

const absBig = (v: bigint) => (v < 0n ? -v : v);

/**
 * A Groww contract note: one ledger row per exchange order, keyed like the
 * order history export so it replaces that row, plus each stock's share of
 * the day's charges. Only the equity sections are read. Any figure that does
 * not reconcile refuses the whole note (PLAN-investments.md, step 6).
 */
export function normalizeContractNote(items: PdfItem[]): BrokerNormalized & { notes?: Refusal[] } {
  const lines = toLines(items);
  const first = lines.filter((l) => l.page === 1);
  const clientCode = valueAfter(first, "Unique Client Code");
  const noteNo = NOTE_LABELS.map((label) => valueAfter(first, label)).find((v) => v) ?? null;
  const tradeDate = isoDate(valueAfter(first, "Trade Date"));
  if (!clientCode || !/^\d{6,12}$/.test(clientCode) || !noteNo || !/^CN\/[\d-]+\/\d+$/.test(noteNo) || !tradeDate) {
    return layout("header");
  }

  // The 2026 layout has a per-stock summary, then the fills under "Annexure A".
  // The 2024 layout has only the fills, straight under the EQUITY heading.
  const annexureAt = lines.findIndex((l) => l.items.length === 1 && l.items[0].str === "Annexure A");
  const hasSummary = annexureAt >= 0;
  const front = hasSummary ? lines.slice(0, annexureAt) : [];
  const back = hasSummary ? lines.slice(annexureAt + 1) : lines;
  const single = (l: Line, text: string) => l.items.length === 1 && l.items[0].str === text;

  const summary = new Map<string, SummaryRow>();
  for (let i = 0; i < front.length; i++) {
    const line = front[i];
    const head = line.items[0];
    if (!ISIN_RE.test(head.str)) continue;
    const nums = line.items.slice(-12);
    if (line.items.length < 14 || !nums.every((n) => NUM_RE.test(n.str))) return layout("summary row");
    let name = line.items.slice(1, -12).map((n) => n.str).join(" ");
    for (let j = i + 1; j < front.length; j++) {
      const next = front[j];
      const only = next.items[0];
      if (next.page !== line.page || next.items.length !== 1 || NUM_RE.test(only.str) || ISIN_RE.test(only.str)) break;
      if (only.x < line.items[1].x - 100 || only.x > nums[0].x) break;
      name += ` ${only.str}`;
    }
    const v = nums.map((n) => n.str);
    if (![v[0], v[5], v[10]].every((q) => INT_RE.test(q))) return layout("fractional quantity");
    if (summary.has(head.str)) return layout("a stock is listed twice");
    summary.set(head.str, {
      isin: head.str,
      name,
      buyQty: BigInt(v[0]),
      buyBrokerage: v[2],
      sellQty: absBig(BigInt(v[5])),
      sellBrokerage: v[7],
      netQty: BigInt(v[10]),
    });
  }
  const optionsSummary = front.some((l) => single(l, "FUTURE & OPTIONS"));

  const table = readChargesTable(lines);
  if ("refusals" in table) return table;

  let section: "equity" | "options" | null = null;
  let pending: Fill[] = [];
  let last: Fill | null = null;
  let optionsFills = 0;
  let equityNetTotal: bigint | null = null;
  const fills: Fill[] = [];
  const totals = new Map<string, { qty: bigint; net: bigint }>();
  for (const line of back) {
    const s = line.items.map((i) => i.str);
    if (single(line, "EQUITY") || single(line, "FUTURE & OPTIONS")) {
      section = s[0] === "EQUITY" ? "equity" : "options";
      last = null;
      continue;
    }
    if (section === null) continue;
    if (section === "options") {
      if (/^\d{10,}$/.test(s[0]) && TIME_RE.test(s[1] ?? "")) optionsFills++;
      continue;
    }
    if (s.length === 1 && /^\d{1,4}$/.test(s[0]) && center(line.items[0]) < 250) {
      if (!last || Math.abs(center(line.items[0]) - last.orderCenter) > 40) return layout("order number continuation");
      last.orderNo += s[0];
      last = null;
      continue;
    }
    if (s[0] === "Net Total") {
      const value = s[s.length - 1];
      if (!NUM_RE.test(value)) return layout("annexure net total");
      equityNetTotal = paise(value);
      last = null;
      section = null;
      continue;
    }
    if (s[0] === "Total") {
      const [isin, qty, net] = s.slice(1);
      if (!ISIN_RE.test(isin ?? "") || !INT_RE.test(qty ?? "") || !NUM_RE.test(net ?? "") || s.length !== 4) {
        return layout("annexure total row");
      }
      if (pending.length === 0 || totals.has(isin)) return layout("annexure total row");
      const sumQty = pending.reduce((a, f) => a + f.qty, 0n);
      const sumNet = pending.reduce((a, f) => a + f.netTotal, 0n);
      if (sumQty !== BigInt(qty) || sumNet !== paise(net)) return check(`the fills for ${isin} do not add up to its total`);
      totals.set(isin, { qty: sumQty, net: sumNet });
      for (const f of pending) f.isin = isin;
      fills.push(...pending);
      pending = [];
      last = null;
      continue;
    }
    if (/^\d{10,}$/.test(s[0])) {
      const fill = parseFill(line);
      if (!fill) return layout("annexure row");
      pending.push(fill);
      last = fill;
    }
  }
  if (pending.length > 0) return layout("fills without a total row");

  const hasEquity = summary.size > 0 || fills.length > 0;
  if (!hasEquity) {
    return fail("no_stock_trades", "This contract note has no stock trades (options only), so there is nothing to import.");
  }
  if (optionsSummary || optionsFills > 0 || table.optionsValues) {
    return fail("unsupported_day", "This contract note has both stock and options trades. Mixed days are not supported yet, so nothing was imported.");
  }
  const boughtAndSold = [...totals.keys()].some(
    (isin) => fills.some((f) => f.isin === isin && f.side === "B") && fills.some((f) => f.isin === isin && f.side === "S"),
  );
  if (boughtAndSold) {
    return fail("unsupported_day", "This contract note buys and sells the same stock on one day. Intraday trades are not supported yet, so nothing was imported.");
  }

  for (const f of fills) {
    if (scaledAt(f.netRate, 4) !== scaledAt(f.price, 4)) return layout("net rate differs from trade price");
    const sellOk = f.side === "S" && f.qty < 0n && f.netTotal > 0n;
    const buyOk = f.side === "B" && f.qty > 0n && f.netTotal < 0n;
    if (!sellOk && !buyOk) return check("a fill's side, quantity and amount disagree");
    if (scaledAt(f.price, 4) * absBig(f.qty) !== absBig(f.netTotal) * 100n) {
      return check("a fill's quantity times price does not equal its amount");
    }
    if (!ORDER_DIGITS[f.exchange].includes(f.orderNo.length)) return check(`an ${f.exchange} order number has ${f.orderNo.length} digits`);
  }

  if (equityNetTotal === null) return layout("annexure has no net total");
  const sumTotals = [...totals.values()].reduce((a, t) => a + t.net, 0n);
  if (sumTotals !== equityNetTotal) return check("the stocks' totals do not add up to the annexure's net total");
  if (equityNetTotal !== table.obligation) return check("the annexure's net total differs from the pay-in/pay-out obligation");
  const chargeSum = CHARGE_KINDS.reduce((a, k) => a + table.charges[k], 0n);
  if (table.obligation + chargeSum !== table.net) return check("the obligation less charges differs from the net amount");
  if (CHARGE_KINDS.some((k) => table.charges[k] > 0n)) return layout("a charge is a credit");

  const isins = [...totals.keys()].sort();
  if (hasSummary && (isins.length !== summary.size || isins.some((isin) => !summary.has(isin)))) {
    return check("the summary and the annexure list different stocks");
  }
  for (const isin of hasSummary ? isins : []) {
    const row = summary.get(isin)!;
    const mine = fills.filter((f) => f.isin === isin);
    const sold = mine.filter((f) => f.side === "S").reduce((a, f) => a - f.qty, 0n);
    const bought = mine.filter((f) => f.side === "B").reduce((a, f) => a + f.qty, 0n);
    if (sold !== row.sellQty || bought !== row.buyQty || bought - sold !== row.netQty) {
      return check(`the summary quantity for ${isin} differs from its fills`);
    }
  }

  const orders = new Map<string, Fill[]>();
  for (const f of fills) orders.set(f.orderNo, [...(orders.get(f.orderNo) ?? []), f]);
  for (const group of orders.values()) {
    if (group.some((f) => f.exchange !== group[0].exchange || f.side !== group[0].side || f.isin !== group[0].isin)) {
      return check("one order number covers different stocks or sides");
    }
  }

  const gross = new Map(isins.map((isin) => [isin, fills.filter((f) => f.isin === isin).reduce((a, f) => a + absBig(f.netTotal), 0n)]));
  const buyValue = new Map(
    isins.map((isin) => [isin, fills.filter((f) => f.isin === isin && f.side === "B").reduce((a, f) => a + absBig(f.netTotal), 0n)]),
  );

  // The 2024 layout prints no per-share brokerage; it charged a percentage of
  // trade value, so trade value is the split.
  const brokerageWeights: [string, bigint][] = isins.map((isin) => {
    const r = summary.get(isin);
    return [isin, r ? scaledAt(r.buyBrokerage, 4) * r.buyQty + scaledAt(r.sellBrokerage, 4) * r.sellQty : gross.get(isin)!];
  });
  if (hasSummary) {
    const printedBrokerage = -table.charges.brokerage * 100n;
    const weighted = brokerageWeights.reduce((a, [, w]) => a + w, 0n);
    const shares = [...summary.values()].reduce((a, r) => a + r.buyQty + r.sellQty, 0n);
    if (absBig(weighted - printedBrokerage) > shares / 2n + 100n) {
      return check("brokerage per share does not add up to the brokerage charged");
    }
  }

  const parts = new Map<ChargeKind, Map<string, bigint>>();
  try {
    for (const kind of CHARGE_KINDS) {
      const total = -table.charges[kind];
      const weights =
        kind === "brokerage" ? brokerageWeights : kind === "stamp" ? isins.map((i) => [i, buyValue.get(i)!] as [string, bigint]) : isins.map((i) => [i, gross.get(i)!] as [string, bigint]);
      parts.set(kind, splitPaise(total, weights));
    }
  } catch {
    return check("a charge has no trades to belong to");
  }

  const dp = readDpInvoice(lines, tradeDate);
  if (dp && "refusals" in dp) return dp;
  const delivered = isins.filter((isin) => totals.get(isin)!.qty < 0n);
  const dpParts = new Map<string, { label: string; amount: bigint }[]>();
  for (const row of dp?.rows ?? []) {
    if (row.total === 0n) continue;
    const n = BigInt(delivered.length);
    if (n === 0n) return check("DP charges with no shares delivered");
    // The depository charges a flat fee per stock delivered; GST is worked out
    // on the line's total, so only the charge before GST divides evenly.
    if (row.charge % n !== 0n) {
      return check(`the ${row.label === "DP" ? "" : `${row.label} `}DP charge does not split evenly across the ${n} stocks sold`);
    }
    const shares = splitPaise(row.total, delivered.map((isin) => [isin, 1n] as [string, bigint]));
    for (const isin of delivered) dpParts.set(isin, [...(dpParts.get(isin) ?? []), { label: row.label, amount: shares.get(isin) ?? 0n }]);
  }

  const assets = new Map<string, NormalizedAsset>();
  for (const isin of isins) {
    const asset = stockAsset(isin, summary.get(isin)?.name ?? fills.find((f) => f.isin === isin)!.name, null);
    assets.set(asset.identity_key, asset);
  }

  const transactions: NormalizedTransaction[] = [];
  for (const [orderNo, group] of orders) {
    const { exchange, side, isin } = group[0];
    const units = group.reduce((a, f) => a + f.qty, 0n);
    const amount = -group.reduce((a, f) => a + f.netTotal, 0n);
    const amountStr = amountText(amount);
    transactions.push({
      identity_key: `isin:${isin}`,
      account_ref: clientCode,
      txn_date: tradeDate,
      txn_type: side === "S" ? "sell" : "buy",
      raw_type: side === "S" ? "SELL" : "BUY",
      description: exchange,
      units: units.toString(),
      price: divideDecimal(rupees(absBig(amount)), absBig(units).toString(), 6),
      amount: amountStr,
      currency: "INR",
      amount_inr: amountStr,
      source_key: `groww|${exchange}|${orderNo}`,
    });
  }

  let leviesTotal = 0n;
  let dpTotal = 0n;
  for (const isin of isins) {
    const mine = CHARGE_KINDS.map((k) => [k, parts.get(k)!.get(isin) ?? 0n] as const).filter(([, p]) => p !== 0n);
    const levies = mine.reduce((a, [, p]) => a + p, 0n);
    const fee = (kind: string, amount: bigint, detail: string): NormalizedTransaction => ({
      identity_key: `isin:${isin}`,
      account_ref: clientCode,
      txn_date: tradeDate,
      txn_type: "fee",
      raw_type: `contract_note_${kind}`,
      description: `Contract note ${noteNo}: ${detail}`,
      units: null,
      price: null,
      amount: amountText(amount),
      currency: "INR",
      amount_inr: amountText(amount),
      source_key: `groww-cn|${clientCode}|${tradeDate}|${kind}|${isin}`,
    });
    if (levies > 0n) {
      leviesTotal += levies;
      transactions.push(fee("levies", levies, mine.map(([k, p]) => `${CHARGE_LABEL[k]} ${rupees(p)}`).join(", ")));
    }
    const dpMine = dpParts.get(isin) ?? [];
    const dpSum = dpMine.reduce((a, d) => a + d.amount, 0n);
    if (dpSum > 0n) {
      dpTotal += dpSum;
      transactions.push(fee("dp", dpSum, `DP charges (${dpMine.map((d) => `${d.label} ${rupees(d.amount)}`).join(", ")})`));
    }
  }

  const schemes: SchemeSummary[] = [...assets.values()].map((a) => ({
    identity_key: a.identity_key,
    name: a.name,
    isin: a.isin,
    account_ref: clientCode,
    closing_units: null,
  }));
  const normalized: NormalizedImport = {
    source_kind: "groww_contract_note",
    account_ref: clientCode,
    period_start: tradeDate,
    period_end: tradeDate,
    assets: [...assets.values()],
    transactions,
    observations: [],
  };
  return {
    import: normalized,
    schemes,
    refusals: [],
    notes: [
      {
        code: "charges",
        message: `Charges of ₹${rupees(leviesTotal + dpTotal)}${dpTotal > 0n ? ` (₹${rupees(leviesTotal)} on the note, ₹${rupees(dpTotal)} DP)` : ""} are split across ${isins.length} stock${isins.length === 1 ? "" : "s"}.`,
      },
    ],
  };
}

const GROWW_TRADE_KINDS = new Set(["groww_orders", "groww_contract_note"]);
const EXCHANGE_KEY_RE = /^groww\|(NSE|BSE)\|\d+(?:\|\d+)?$/;
const MIN_UPGRADE_SHIFT = toScaled("1");
/** The order history stores average price x quantity with the price rounded, at worst to the rupee. */
const UPGRADE_SHIFT_PER_SHARE = toScaled("0.5");

/**
 * The export and the contract note describe the same orders under the same
 * keys. Before either replaces or skips the other's rows, the stored rows of
 * the other source must line up: same client code, every stored order on a
 * day the file covers is one the file has, and a replaced order keeps its
 * units and moves by under a rupee.
 */
export function checkAgainstStoredGroww(normalized: NormalizedImport, existing: ExistingLedgerRow[]): Refusal[] {
  if (!GROWW_TRADE_KINDS.has(normalized.source_kind)) return [];
  const other = existing.filter((r) => r.source_kind && GROWW_TRADE_KINDS.has(r.source_kind) && r.source_kind !== normalized.source_kind);
  if (other.length === 0) return [];
  const refusals: Refusal[] = [];

  if (other.some((r) => r.account_ref !== normalized.account_ref)) {
    refusals.push({
      code: "account_mismatch",
      message: "This file's client code differs from the one on the Groww rows already imported, so nothing was imported.",
    });
    return refusals;
  }

  const trades = normalized.transactions.filter((t) => t.txn_type === "buy" || t.txn_type === "sell");
  const group = (identity: string, date: string, type: string) => `${identity}|${date}|${type}`;
  const incoming = new Map<string, Set<string>>();
  for (const t of trades) {
    if (!EXCHANGE_KEY_RE.test(t.source_key)) continue;
    const g = group(t.identity_key, t.txn_date, t.txn_type);
    incoming.set(g, (incoming.get(g) ?? new Set()).add(t.source_key));
  }
  const stray = other.filter((r) => {
    if (!EXCHANGE_KEY_RE.test(r.source_key) || (r.txn_type !== "buy" && r.txn_type !== "sell")) return false;
    const keys = incoming.get(group(r.identity_key, r.txn_date, r.txn_type));
    return keys !== undefined && !keys.has(r.source_key);
  });
  if (stray.length > 0) {
    refusals.push({
      code: "key_mismatch",
      message: `${stray.length} order${stray.length === 1 ? "" : "s"} already imported from Groww on the same day${stray.length === 1 ? " is" : "s are"} missing from this file under the same order number, so nothing was imported.`,
    });
  }

  const stored = new Map(other.map((r) => [r.source_key, r]));
  for (const t of trades) {
    const s = stored.get(t.source_key);
    if (!s) continue;
    const unitsDiffer = s.units === null || t.units === null || toScaled(s.units) !== toScaled(t.units);
    const shift = s.amount == null || t.amount === null ? null : toScaled(s.amount) - toScaled(t.amount);
    const shares = t.units === null ? 0n : (toScaled(t.units) < 0n ? -toScaled(t.units) : toScaled(t.units)) / toScaled("1");
    const allowed = shares * UPGRADE_SHIFT_PER_SHARE > MIN_UPGRADE_SHIFT ? shares * UPGRADE_SHIFT_PER_SHARE : MIN_UPGRADE_SHIFT;
    if (unitsDiffer || shift === null || (shift < 0n ? -shift : shift) > allowed) {
      refusals.push({
        code: "upgrade_mismatch",
        message: `Order ${t.source_key.split("|")[2]} differs from the copy already imported by more than rounding, so nothing was imported.`,
      });
    }
  }
  return refusals;
}

const TRUNCATED_BSE_RE = /^groww\|BSE\|(\d{16})$/;

/**
 * A BSE order number printed as its first 16 digits is completed to the one
 * stored order-history key that starts with them, on the same day for the
 * same stock and side. With none or several, the note is refused: a short
 * key would otherwise sit beside the real one and count the trade twice.
 */
export function completeBseOrderKeys(
  normalized: NormalizedImport,
  existing: ExistingLedgerRow[],
): { transactions: NormalizedTransaction[]; refusals: Refusal[] } {
  const refusals: Refusal[] = [];
  const transactions = normalized.transactions.map((t) => {
    const short = TRUNCATED_BSE_RE.exec(t.source_key)?.[1];
    if (!short) return t;
    const full = existing.filter(
      (r) => r.identity_key === t.identity_key && r.txn_date === t.txn_date && r.txn_type === t.txn_type
        && new RegExp(`^groww\\|BSE\\|${short}\\d{3}$`).test(r.source_key),
    );
    if (full.length !== 1) {
      refusals.push({
        code: "bse_order_truncated",
        message: `A BSE order number on this note is cut short and ${full.length === 0 ? "no" : "more than one"} order in the imported Groww order history completes it. Import the order history first. Nothing was imported.`,
      });
      return t;
    }
    return { ...t, source_key: full[0].source_key };
  });
  return { transactions, refusals };
}
