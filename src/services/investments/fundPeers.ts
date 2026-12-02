import { supabase } from "../supabase.js";
import { parseMfapi, type PricePoint } from "./priceBackfill.js";
import { FORCED_GAP_MS, lastAttempt } from "./sourceTiming.js";
import * as store from "./store.js";

/**
 * Each held fund's trailing CAGR against its category's peers: the direct growth
 * plans in the same SEBI category, open today. AMFI's NAVAll.txt names each
 * category twice over (e.g. "Equity Scheme - Mid Cap Fund" and "Equity Schemes -
 * Mid Cap Fund" list different AMCs), so headings map onto one canonical list.
 * Categories that mix different markets (index funds, fund of funds, sectoral)
 * compare only funds tracking the same index or theme. Anything unmapped gets no
 * comparison rather than a misleading one.
 */

export const NAVALL_URL = "https://portal.amfiindia.com/spages/NAVAll.txt";
const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};
const DAY_MS = 86_400_000;
/** A scheme whose NAV is older than this against the file's date is closed or segregated. */
const STALE_NAV_DAYS = 7;
/** A peer's NAV must be this close to the comparison date (overseas fund of funds lag a day or two). */
const NAV_SLACK_DAYS = 5;
const MIN_PEERS = 3;
export const PERIODS = [
  { key: "1Y", years: 1 },
  { key: "3Y", years: 3 },
  { key: "5Y", years: 5 },
] as const;
export type PeriodKey = (typeof PERIODS)[number]["key"];

interface CategoryRule {
  match: RegExp;
  category: string;
  label: string;
  /** Peers must also share an index or theme key. */
  narrow?: "index" | "theme";
}

/** Matched against the text inside "Open Ended Schemes(...)". Order matters only where patterns overlap. */
const RULES: CategoryRule[] = [
  { match: /^Equity Schemes? - Large Cap Fund$/, category: "large_cap", label: "large-cap" },
  { match: /^Equity Schemes? - Large & Mid Cap Fund$/, category: "large_mid_cap", label: "large & mid-cap" },
  { match: /^Equity Schemes? - Mid Cap Fund$/, category: "mid_cap", label: "mid-cap" },
  { match: /^Equity Schemes? - Small Cap Fund$/, category: "small_cap", label: "small-cap" },
  { match: /^Equity Schemes? - Multi Cap Fund$/, category: "multi_cap", label: "multi-cap" },
  { match: /^Equity Schemes? - Flexi Cap Fund$/, category: "flexi_cap", label: "flexi-cap" },
  { match: /^Equity Schemes? - Focused Fund$/, category: "focused", label: "focused" },
  { match: /^Equity Schemes? - Value Fund$/, category: "value", label: "value" },
  { match: /^Equity Schemes? - Contra Fund$/, category: "contra", label: "contra" },
  { match: /^Equity Schemes? - Dividend Yield Fund$/, category: "dividend_yield", label: "dividend yield" },
  { match: /^Equity Schemes? - ELSS(- Tax Saver Fund)?$/, category: "elss", label: "ELSS" },
  { match: /^Equity Schemes? - (Sectoral\/ Thematic|Sectoral Fund|Thematic Fund)$/, category: "sectoral", label: "sectoral", narrow: "theme" },
  { match: /^Hybrid Schemes? - Aggressive Hybrid Fund$/, category: "aggressive_hybrid", label: "aggressive hybrid" },
  { match: /^Hybrid Schemes? - Conservative Hybrid Fund$/, category: "conservative_hybrid", label: "conservative hybrid" },
  { match: /^Hybrid Schemes? - Balanced Hybrid Fund$/, category: "balanced_hybrid", label: "balanced hybrid" },
  {
    match: /^Hybrid Schemes? - (Dynamic Asset Allocation or Balanced Advantage|Balanced Advantage Fund\/ Dynamic Asset Allocation)$/,
    category: "balanced_advantage",
    label: "balanced advantage",
  },
  { match: /^Hybrid Schemes? - Arbitrage Fund$/, category: "arbitrage", label: "arbitrage" },
  { match: /^Hybrid Schemes? - Equity Savings( Fund)?$/, category: "equity_savings", label: "equity savings" },
  { match: /^Hybrid Schemes? - Multi Asset Allocation( Fund)?$/, category: "multi_asset", label: "multi asset" },
  { match: /^(Debt Scheme - Liquid Fund|Income\/Debt Oriented Schemes - Liquid Fund)$/, category: "liquid", label: "liquid" },
  { match: /^(Debt Scheme - Overnight Fund|Income\/Debt Oriented Schemes - Overnight Fund)$/, category: "overnight", label: "overnight" },
  { match: /^(Debt Scheme - Money Market Fund|Income\/Debt Oriented Schemes - Money Market Fund)$/, category: "money_market", label: "money market" },
  { match: /^(Debt Scheme - Ultra Short Duration Fund|Income\/Debt Oriented Schemes - Ultra Short Term Fund)$/, category: "ultra_short", label: "ultra short duration" },
  { match: /^(Debt Scheme - Low Duration Fund|Income\/Debt Oriented Schemes - Ultra Short to Short Term Fund)$/, category: "low_duration", label: "low duration" },
  { match: /^(Debt Scheme - Short Duration Fund|Income\/Debt Oriented Schemes - Short Term Fund)$/, category: "short_duration", label: "short duration" },
  { match: /^(Debt Scheme - Medium Duration Fund|Income\/Debt Oriented Schemes - Medium Term Fund)$/, category: "medium_duration", label: "medium duration" },
  {
    match: /^(Debt Scheme - Medium to Long Duration Fund|Income\/Debt Oriented Schemes - Medium to Long Term Fund)$/,
    category: "medium_long_duration",
    label: "medium to long duration",
  },
  { match: /^(Debt Scheme - Long Duration Fund|Income\/Debt Oriented Schemes - Long Term Fund)$/, category: "long_duration", label: "long duration" },
  { match: /^(Debt Scheme - Dynamic Bond|Income\/Debt Oriented Schemes - Dynamic Term Fund)$/, category: "dynamic_bond", label: "dynamic bond" },
  { match: /^(Debt Scheme - Corporate Bond Fund|Income\/Debt Oriented Schemes - Corporate Bond Fund)$/, category: "corporate_bond", label: "corporate bond" },
  { match: /^(Debt Scheme - Credit Risk Fund|Income\/Debt Oriented Schemes - Credit Risk Fund)$/, category: "credit_risk", label: "credit risk" },
  { match: /^(Debt Scheme - Banking and PSU Fund|Income\/Debt Oriented Schemes - Banking and PSU Debt Fund)$/, category: "banking_psu", label: "banking & PSU" },
  { match: /^(Debt Scheme - Gilt Fund|Income\/Debt Oriented Schemes - Gilt Fund)$/, category: "gilt", label: "gilt" },
  { match: /^(Debt Scheme - Floater Fund|Income\/Debt Oriented Schemes - Floating Interest Rates Fund)$/, category: "floater", label: "floater" },
  { match: /^(Other Scheme - Index Funds|Index Funds - Equity Funds)$/, category: "index_equity", label: "index", narrow: "index" },
  { match: /^(Other Scheme - FoF Overseas|Overseas Fund of Funds - Fund of Funds investing overseas)$/, category: "fof_overseas", label: "overseas fund of funds", narrow: "index" },
  {
    match: /^(Other Scheme - FoF Domestic|Fund of Funds Scheme \(Domestic\) - Fund of Funds Scheme \(Domestic\))$/,
    category: "fof_domestic",
    label: "fund of funds",
    narrow: "index",
  },
];

/** Token-bounded and longest first, so "nifty 50" never matches Nifty 500 or Nifty 50 Equal Weight. */
const INDEX_KEYS: { key: string; label: string; passive?: boolean }[] = [
  { key: "nifty 50 equal weight", label: "Nifty 50 Equal Weight" },
  { key: "nifty 50 value 20", label: "Nifty 50 Value 20" },
  { key: "nifty next 50", label: "Nifty Next 50" },
  { key: "nifty midcap 150", label: "Nifty Midcap 150" },
  { key: "nifty smallcap 250", label: "Nifty Smallcap 250" },
  { key: "nifty midcap 50", label: "Nifty Midcap 50" },
  { key: "nifty midcap 100", label: "Nifty Midcap 100" },
  { key: "nifty 500", label: "Nifty 500" },
  { key: "nifty 100", label: "Nifty 100" },
  { key: "nifty 200", label: "Nifty 200" },
  { key: "nifty bank", label: "Nifty Bank" },
  { key: "nifty it", label: "Nifty IT" },
  { key: "nifty 50", label: "Nifty 50" },
  { key: "sensex next 50", label: "Sensex Next 50" },
  { key: "sensex", label: "Sensex" },
  { key: "nasdaq 100", label: "Nasdaq 100" },
  { key: "s p 500", label: "S&P 500" },
  { key: "silver", label: "silver" },
  { key: "gold mining", label: "gold mining" },
  { key: "gold", label: "gold" },
];

const THEME_KEYS: { keys: string[]; label: string }[] = [
  { keys: ["technology", "digital", "it"], label: "technology" },
  { keys: ["banking", "financial", "bfsi"], label: "banking & financial" },
  { keys: ["pharma", "healthcare", "health"], label: "healthcare" },
  { keys: ["infrastructure", "infra"], label: "infrastructure" },
  { keys: ["consumption", "consumer", "fmcg"], label: "consumption" },
  { keys: ["manufacturing"], label: "manufacturing" },
  { keys: ["psu"], label: "PSU" },
  { keys: ["energy", "power"], label: "energy" },
  { keys: ["mnc"], label: "MNC" },
  { keys: ["esg"], label: "ESG" },
];

const tokens = (name: string) => ` ${name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;

export interface PeerGroupKey {
  peerKey: string;
  category: string;
  label: string;
  passive: boolean;
}

/** The canonical category of an AMFI heading, or null when the heading is not mapped. */
export function categoryOf(heading: string): string | null {
  const inner = /^Open Ended Schemes\((.*)\)$/.exec(heading.trim())?.[1]?.replace(/\s+/g, " ");
  return inner ? (RULES.find((r) => r.match.test(inner))?.category ?? null) : null;
}

/** The peer group a scheme belongs to, or null when no fair comparison exists. */
export function peerGroupOf(heading: string, name: string): PeerGroupKey | null {
  const inner = /^Open Ended Schemes\((.*)\)$/.exec(heading.trim())?.[1]?.replace(/\s+/g, " ");
  if (!inner) return null;
  const rule = RULES.find((r) => r.match.test(inner));
  if (!rule) return null;
  if (!rule.narrow) return { peerKey: rule.category, category: rule.category, label: rule.label, passive: false };
  const t = tokens(name);
  // Funds tracking one index are peers whichever category AMFI files them under:
  // Nasdaq 100 index funds sit under Index Funds, most others under overseas fund of funds.
  if (rule.narrow === "index") {
    const hit = INDEX_KEYS.find((k) => t.includes(` ${k.key} `));
    if (!hit) return null;
    return { peerKey: `index:${hit.key.replace(/ /g, "_")}`, category: rule.category, label: `${hit.label} funds`, passive: true };
  }
  const theme = THEME_KEYS.find((k) => k.keys.some((key) => t.includes(` ${key} `)));
  if (!theme) return null;
  return {
    peerKey: `${rule.category}:${theme.label.toLowerCase().replace(/[^a-z]+/g, "_")}`,
    category: rule.category,
    label: `${theme.label} ${rule.label}`,
    passive: false,
  };
}

export interface NavAllScheme {
  code: string;
  amc: string;
  heading: string;
  name: string;
  directGrowth: boolean;
  /** Plan and option were readable; ETFs and some funds leave them blank. */
  planKnown: boolean;
  navDate: string;
}

const PLAN_EXCLUDE = /idcw|bonus|dividend|payout|reinvest/i;

/** Every scheme row with its AMC and category heading. Reads the 8-column file (plan and
 *  option in their own columns) and the older 6-column one (both inside the name). */
export function parseNavAllSchemes(text: string): { schemes: NavAllScheme[]; fileDate: string } {
  const schemes: NavAllScheme[] = [];
  let heading = "";
  let amc = "";
  let fileDate = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const cols = line.split(";").map((c) => c.trim());
    if (cols.length === 1) {
      if (/^(Open|Close|Interval) Ended Schemes\(/.test(line) || /^Interval Fund Schemes\(/.test(line)) heading = line;
      else amc = line;
      continue;
    }
    if (!/^\d+$/.test(cols[0]) || cols.length < 6) continue;
    const m = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec(cols[cols.length - 1]);
    const month = m ? MONTHS[m[2].toLowerCase()] : undefined;
    if (!m || !month) continue;
    const navDate = `${m[3]}-${month}-${m[1]}`;
    if (navDate > fileDate) fileDate = navDate;
    const name = cols[3].replace(/\s+/g, " ");
    let directGrowth: boolean;
    let planKnown: boolean;
    if (cols.length >= 8) {
      const [plan, option] = [cols[4], cols[5]];
      planKnown = plan !== "" && option !== "";
      directGrowth = planKnown && /direct/i.test(plan) && /growth/i.test(option) && !PLAN_EXCLUDE.test(option);
    } else {
      planKnown = /direct|regular/i.test(name) && /growth|idcw|dividend/i.test(name);
      directGrowth = planKnown && /direct/i.test(name) && /growth/i.test(name) && !PLAN_EXCLUDE.test(name);
    }
    schemes.push({ code: cols[0], amc, heading, name, directGrowth, planKnown, navDate });
  }
  return { schemes, fileDate };
}

const shift = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const yearsBefore = (date: string, years: number) => {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y - years, m - 1, d)).toISOString().slice(0, 10);
};
const daysBetween = (a: string, b: string) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS;

/** The last point on or before `date`, if it is no more than NAV_SLACK_DAYS earlier. */
function navNear(sorted: PricePoint[], date: string): PricePoint | null {
  let best: PricePoint | null = null;
  for (const p of sorted) {
    if (p.date > date) break;
    best = p;
  }
  return best && best.date >= shift(date, -NAV_SLACK_DAYS) ? best : null;
}

/** Annualised on the actual days between the two NAV dates. Null for a scheme younger than the period. */
export function trailingCagr(sorted: PricePoint[], asOf: string, years: number): number | null {
  const end = navNear(sorted, asOf);
  const start = navNear(sorted, yearsBefore(asOf, years));
  if (!end || !start || !(Number(start.price) > 0)) return null;
  const days = daysBetween(start.date, end.date);
  if (days < 300 * years) return null;
  return Math.pow(Number(end.price) / Number(start.price), 365 / days) - 1;
}

/** Linear interpolation between closest ranks (Excel's QUARTILE.INC). */
export function quantile(sortedValues: number[], q: number): number {
  const pos = (sortedValues.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sortedValues[lo] + (sortedValues[hi] - sortedValues[lo]) * (pos - lo);
}

/** The most common latest NAV date among the peers; the later one on a tie. */
export function commonAsOf(latestDates: string[]): string {
  const counts = new Map<string, number>();
  for (const d of latestDates) counts.set(d, (counts.get(d) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]))[0][0];
}

export interface SchemeReturnRow {
  amfi_code: string;
  as_of: string;
  scheme_name: string;
  category: string;
  peer_key: string;
  peer_member: boolean;
  direct_code: string | null;
  nav_date: string;
  cagr_1y: number | null;
  cagr_3y: number | null;
  cagr_5y: number | null;
  pct_1y: number | null;
  pct_3y: number | null;
  pct_5y: number | null;
}

export interface PeerGroupRow {
  peer_key: string;
  as_of: string;
  category: string;
  label: string;
  passive: boolean;
  period: PeriodKey;
  peer_count: number;
  median: number | null;
  q1: number | null;
  q3: number | null;
}

const round = (n: number | null) => (n === null ? null : Math.round(n * 1e6) / 1e6);
const pctKey = { "1Y": "pct_1y", "3Y": "pct_3y", "5Y": "pct_5y" } as const;

/** Rows and stats for one peer group, from each scheme's NAV history. */
export function rankGroup(
  group: PeerGroupKey,
  members: { scheme: NavAllScheme; history: PricePoint[] }[],
  extras: { scheme: NavAllScheme; history: PricePoint[]; directCode: string | null }[],
): { rows: SchemeReturnRow[]; stats: PeerGroupRow[] } {
  const sortedOf = (h: PricePoint[]) => [...h].sort((a, b) => a.date.localeCompare(b.date));
  const live = members.map((m) => ({ ...m, history: sortedOf(m.history) })).filter((m) => m.history.length > 0);
  if (live.length === 0) return { rows: [], stats: [] };
  const asOf = commonAsOf(live.map((m) => m.history[m.history.length - 1].date));
  const cagrsOf = (h: PricePoint[]) =>
    Object.fromEntries(PERIODS.map((p) => [p.key, trailingCagr(h, asOf, p.years)])) as Record<PeriodKey, number | null>;

  const memberCagrs = live.map((m) => ({ m, c: cagrsOf(m.history) }));
  const stats: PeerGroupRow[] = PERIODS.map((p) => {
    const values = memberCagrs.map((x) => x.c[p.key]).filter((v): v is number => v !== null).sort((a, b) => a - b);
    const enough = values.length >= MIN_PEERS;
    return {
      peer_key: group.peerKey,
      as_of: asOf,
      category: group.peerKey.startsWith("index:") ? "index" : group.category,
      label: group.label,
      passive: group.passive,
      period: p.key,
      peer_count: values.length,
      median: enough ? round(quantile(values, 0.5)) : null,
      q1: enough ? round(quantile(values, 0.25)) : null,
      q3: enough ? round(quantile(values, 0.75)) : null,
    };
  });

  const categoryOf = (s: NavAllScheme) => peerGroupOf(s.heading, s.name)?.category ?? group.category;
  const rows: SchemeReturnRow[] = memberCagrs.map(({ m, c }) => {
    const row: SchemeReturnRow = {
      amfi_code: m.scheme.code,
      as_of: asOf,
      scheme_name: m.scheme.name,
      category: categoryOf(m.scheme),
      peer_key: group.peerKey,
      peer_member: true,
      direct_code: null,
      nav_date: m.history[m.history.length - 1].date,
      cagr_1y: round(c["1Y"]),
      cagr_3y: round(c["3Y"]),
      cagr_5y: round(c["5Y"]),
      pct_1y: null,
      pct_3y: null,
      pct_5y: null,
    };
    for (const p of PERIODS) {
      const own = c[p.key];
      const others = memberCagrs.filter((x) => x.m !== m).map((x) => x.c[p.key]).filter((v): v is number => v !== null);
      if (own !== null && others.length + 1 >= MIN_PEERS) row[pctKey[p.key]] = round(others.filter((v) => v < own).length / others.length);
    }
    return row;
  });

  for (const e of extras) {
    const h = sortedOf(e.history);
    if (h.length === 0) continue;
    const c = cagrsOf(h);
    rows.push({
      amfi_code: e.scheme.code,
      as_of: asOf,
      scheme_name: e.scheme.name,
      category: categoryOf(e.scheme),
      peer_key: group.peerKey,
      peer_member: false,
      direct_code: e.directCode,
      nav_date: h[h.length - 1].date,
      cagr_1y: round(c["1Y"]),
      cagr_3y: round(c["3Y"]),
      cagr_5y: round(c["5Y"]),
      pct_1y: null,
      pct_3y: null,
      pct_5y: null,
    });
  }
  return { rows, stats };
}

const baseName = (s: NavAllScheme) => `${s.amc}|${tokens(s.name).trim()}`;

export interface PeerPlan {
  groups: {
    group: PeerGroupKey;
    members: NavAllScheme[];
    extras: { scheme: NavAllScheme; directCode: string | null }[];
  }[];
  /** Held codes with no fair comparison, and why. */
  unmatched: { code: string; reason: string }[];
  /** Held codes in a known category but no peer group: stored unranked, so their category is still known. */
  unranked: { scheme: NavAllScheme; category: string }[];
}

/** Which groups to compute: those holding any held code, with their open direct growth members. */
export function planPeerGroups(schemes: NavAllScheme[], fileDate: string, heldCodes: string[]): PeerPlan {
  const fresh = (s: NavAllScheme) => s.navDate >= shift(fileDate, -STALE_NAV_DAYS);
  const byCode = new Map(schemes.map((s) => [s.code, s]));
  const groupOf = new Map<string, PeerGroupKey | null>();
  const keyOf = (s: NavAllScheme) => {
    if (!groupOf.has(s.code)) groupOf.set(s.code, peerGroupOf(s.heading, s.name));
    return groupOf.get(s.code)!;
  };

  const out = new Map<string, PeerPlan["groups"][number]>();
  const unmatched: PeerPlan["unmatched"] = [];
  const unranked: PeerPlan["unranked"] = [];
  for (const code of new Set(heldCodes)) {
    const s = byCode.get(code);
    if (!s) {
      unmatched.push({ code, reason: "not in AMFI's NAV file" });
      continue;
    }
    const g = keyOf(s);
    if (!g) {
      unmatched.push({ code, reason: `no fair peer group for "${s.heading}"` });
      const category = categoryOf(s.heading);
      if (category) unranked.push({ scheme: s, category });
      continue;
    }
    if (!out.has(g.peerKey)) {
      const members = schemes.filter((x) => x.directGrowth && fresh(x) && keyOf(x)?.peerKey === g.peerKey);
      out.set(g.peerKey, { group: g, members, extras: [] });
    }
    const entry = out.get(g.peerKey)!;
    if (!entry.members.some((m) => m.code === code)) {
      const sibling = entry.members.find((m) => baseName(m) === baseName(s));
      entry.extras.push({ scheme: s, directCode: sibling?.code ?? null });
    }
  }
  return { groups: [...out.values()], unmatched, unranked };
}

// ------------------------------------------------------------- job

/** A held scheme with no peer group: its own CAGRs at its latest NAV, and no rank. */
export function unrankedRow(scheme: NavAllScheme, category: string, history: PricePoint[]): SchemeReturnRow | null {
  const h = [...history].sort((a, b) => a.date.localeCompare(b.date));
  if (h.length === 0) return null;
  const asOf = h[h.length - 1].date;
  const c = Object.fromEntries(PERIODS.map((p) => [p.key, round(trailingCagr(h, asOf, p.years))])) as Record<PeriodKey, number | null>;
  return {
    amfi_code: scheme.code,
    as_of: asOf,
    scheme_name: scheme.name,
    category,
    peer_key: `unranked:${category}`,
    peer_member: false,
    direct_code: null,
    nav_date: asOf,
    cagr_1y: c["1Y"],
    cagr_3y: c["3Y"],
    cagr_5y: c["5Y"],
    pct_1y: null,
    pct_3y: null,
    pct_5y: null,
  };
}

export interface FundPeerDeps {
  heldCodes: () => Promise<string[]>;
  navAll: () => Promise<string>;
  history: (code: string) => Promise<PricePoint[]>;
  save: (rows: SchemeReturnRow[], stats: PeerGroupRow[]) => Promise<void>;
  saveUnranked: (row: SchemeReturnRow) => Promise<void>;
  log: (line: string) => void;
  /** Extends the run's lease; false when another run holds it now, and this run must stop. */
  keepLease?: () => Promise<boolean>;
}

export async function runFundPeers(
  deps: FundPeerDeps,
  write: boolean,
): Promise<{ groups: number; schemes: number; failed: number; stopped: boolean }> {
  const { schemes, fileDate } = parseNavAllSchemes(await deps.navAll());
  const plan = planPeerGroups(schemes, fileDate, await deps.heldCodes());
  for (const u of plan.unmatched) deps.log(`held ${u.code}: ${u.reason}`);
  let fetched = 0;
  let failed = 0;
  const stillHeld = async () => (deps.keepLease ? deps.keepLease() : true);
  for (const { group, members, extras } of plan.groups) {
    if (!(await stillHeld())) return { groups: plan.groups.length, schemes: fetched, failed, stopped: true };
    const withHistory: { scheme: NavAllScheme; history: PricePoint[] }[] = [];
    for (const scheme of members) {
      try {
        withHistory.push({ scheme, history: await deps.history(scheme.code) });
        fetched += 1;
      } catch {
        failed += 1;
      }
    }
    const extraHistory = [];
    for (const e of extras) {
      try {
        extraHistory.push({ ...e, history: await deps.history(e.scheme.code) });
        fetched += 1;
      } catch {
        failed += 1;
      }
    }
    const { rows, stats } = rankGroup(group, withHistory, extraHistory);
    const s3 = stats.find((s) => s.period === "3Y");
    deps.log(
      `${group.peerKey}: ${members.length} peers, ${rows.filter((r) => r.peer_member).length} priced, 3Y median ${
        s3?.median != null ? `${(s3.median * 100).toFixed(2)}%` : "n/a"
      } over ${s3?.peer_count ?? 0}`,
    );
    if (write && rows.length > 0) {
      if (!(await stillHeld())) return { groups: plan.groups.length, schemes: fetched, failed, stopped: true };
      await deps.save(rows, stats);
    }
  }
  for (const { scheme, category } of plan.unranked) {
    if (!(await stillHeld())) return { groups: plan.groups.length, schemes: fetched, failed, stopped: true };
    try {
      const row = unrankedRow(scheme, category, await deps.history(scheme.code));
      fetched += 1;
      deps.log(`held ${scheme.code}: stored unranked as ${category}`);
      if (write && row) await deps.saveUnranked(row);
    } catch {
      failed += 1;
    }
  }
  return { groups: plan.groups.length, schemes: fetched, failed, stopped: false };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchHistory(code: string): Promise<PricePoint[]> {
  const response = await fetch(`https://api.mfapi.in/mf/${encodeURIComponent(code)}`, { signal: AbortSignal.timeout(20_000) }).finally(() =>
    sleep(300),
  );
  if (!response.ok) throw new Error(`mfapi returned HTTP ${response.status}`);
  return parseMfapi(await response.json());
}

/** Replaces a group's rows atomically enough: the new as_of goes in first, older ones go only after. */
async function saveGroup(rows: SchemeReturnRow[], stats: PeerGroupRow[]): Promise<void> {
  const asOf = rows[0].as_of;
  const peerKey = rows[0].peer_key;
  const r1 = await supabase.from("fund_scheme_returns").upsert(rows, { onConflict: "amfi_code,as_of" });
  if (r1.error) throw new Error(`fund returns upsert failed: ${r1.error.message}`);
  const r2 = await supabase.from("fund_peer_groups").upsert(stats, { onConflict: "peer_key,as_of,period" });
  if (r2.error) throw new Error(`peer group upsert failed: ${r2.error.message}`);
  const d1 = await supabase.from("fund_scheme_returns").delete().eq("peer_key", peerKey).lt("as_of", asOf);
  if (d1.error) throw new Error(`old fund returns delete failed: ${d1.error.message}`);
  const d2 = await supabase.from("fund_peer_groups").delete().eq("peer_key", peerKey).lt("as_of", asOf);
  if (d2.error) throw new Error(`old peer groups delete failed: ${d2.error.message}`);
}

async function saveUnranked(row: SchemeReturnRow): Promise<void> {
  const r1 = await supabase.from("fund_scheme_returns").upsert(row, { onConflict: "amfi_code,as_of" });
  if (r1.error) throw new Error(`fund returns upsert failed: ${r1.error.message}`);
  const d1 = await supabase.from("fund_scheme_returns").delete().eq("amfi_code", row.amfi_code).lt("as_of", row.as_of);
  if (d1.error) throw new Error(`old fund returns delete failed: ${d1.error.message}`);
}

export const liveFundPeerDeps = (log: (line: string) => void): FundPeerDeps => ({
  heldCodes: async () => {
    const codes: string[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase
        .from("assets")
        .select("amfi_code")
        .eq("asset_class", "mutual_fund")
        .not("amfi_code", "is", null)
        .order("id")
        .range(from, from + 999);
      if (error) throw new Error(`held fund lookup failed: ${error.message}`);
      codes.push(...(data ?? []).map((r: { amfi_code: string }) => r.amfi_code));
      if (!data || data.length < 1000) break;
    }
    return codes;
  },
  navAll: async () => {
    const response = await fetch(NAVALL_URL, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`AMFI returned HTTP ${response.status}`);
    return response.text();
  },
  history: fetchHistory,
  save: saveGroup,
  saveUnranked,
  log,
});

const SOURCE = "fund_peers";
const WEEK_MS = 7 * DAY_MS;
const RETRY_MS = 6 * 60 * 60 * 1000;
/** Longer than a full run: about 280 schemes at 0.3 s pacing plus 1 to 3 s per fetch. */
const LEASE_MS = 30 * 60 * 1000;

/** Runs when the last success is a week old (and nothing was tried in 6 hours), or when forced and not tried in the last few minutes. */
export async function runScheduledFundPeers(force = false): Promise<void> {
  const now = Date.now();
  const [status] = (await store.getSourceStatuses(SOURCE)).filter((s) => s.source === SOURCE);
  const lastSuccess = status?.lastSuccess?.getTime() ?? 0;
  const lastTry = lastAttempt(status);
  if (force ? now - lastTry < FORCED_GAP_MS : now - lastSuccess < WEEK_MS || now - lastTry < RETRY_MS) return;
  let lease = await store.claimLease(SOURCE, LEASE_MS);
  if (!lease) return;
  const keepLease = async () => {
    lease = lease && (await store.renewLease(SOURCE, lease));
    return lease !== null;
  };
  try {
    const result = await runFundPeers({ ...liveFundPeerDeps(() => {}), keepLease }, true);
    console.log(`[investments] fund peers: ${result.groups} groups, ${result.schemes} schemes, ${result.failed} failed${result.stopped ? ", stopped: lease lost" : ""}`);
    if (result.stopped) return;
    await store.recordSourceResult(SOURCE, result.groups > 0 && result.failed > result.schemes / 2 ? "most mfapi fetches failed" : null);
  } catch (err) {
    await store.recordSourceResult(SOURCE, (err as Error).message);
    throw err;
  } finally {
    if (lease) await store.releaseLease(SOURCE, lease).catch(() => {});
  }
}

/** After an import: runs now if a held fund has no row yet and nothing was tried in the last hour. */
export async function runFundPeersIfMissing(): Promise<void> {
  const deps = liveFundPeerDeps(() => {});
  const held = [...new Set(await deps.heldCodes())];
  if (held.length === 0) return;
  const { data, error } = await supabase.from("fund_scheme_returns").select("amfi_code").in("amfi_code", held);
  if (error) throw new Error(`fund returns lookup failed: ${error.message}`);
  const have = new Set((data ?? []).map((r: { amfi_code: string }) => r.amfi_code));
  if (held.every((c) => have.has(c))) return;
  const [status] = (await store.getSourceStatuses(SOURCE)).filter((s) => s.source === SOURCE);
  const lastTry = Math.max(status?.lastSuccess?.getTime() ?? 0, status?.lastError?.getTime() ?? 0);
  if (Date.now() - lastTry < 60 * 60 * 1000) return;
  await runScheduledFundPeers(true);
}
