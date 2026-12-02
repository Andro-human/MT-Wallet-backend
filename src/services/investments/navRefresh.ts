import { shouldFetch } from "./sourceTiming.js";
import * as store from "./store.js";

const AMFI_SOURCE = "amfi";
const AMFI_NAV_URL = "https://www.amfiindia.com/spages/NAVAll.txt";
const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
const ISIN_RE = /^IN[A-Z0-9]{10}$/;
const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

export interface AmfiNav {
  amfi_code: string;
  name: string;
  nav: string;
  date: string;
  /** The heading the scheme is listed under, such as "Equity Scheme - Flexi Cap Fund". */
  category: string;
}

/** AMFI lists every ETF under a heading that names ETFs; index funds and fund of funds sit elsewhere. */
export const isEtfCategory = (category: string) => /\bETFs?\b/i.test(category);

/**
 * AMFI has published this file with 6 columns and with 8 (Plan and Option
 * added), so the NAV and date are read from the end of each row. The scheme
 * name is column 4 in both.
 */
export function parseNavAll(text: string): Map<string, AmfiNav> {
  const byIsin = new Map<string, AmfiNav>();
  let category = "";
  for (const line of text.split(/\r?\n/)) {
    const heading = /^(?:Open|Close|Interval)[^;]*?Schemes?\s*\((.*)\)\s*$/i.exec(line.trim());
    if (heading) {
      category = heading[1].replace(/\s+/g, " ");
      continue;
    }
    const cols = line.split(";").map((col) => col.trim());
    if (cols.length < 6 || !/^\d+$/.test(cols[0])) continue;
    const nav = cols[cols.length - 2];
    const dateMatch = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec(cols[cols.length - 1]);
    if (!/^\d+(\.\d+)?$/.test(nav) || Number(nav) <= 0 || !dateMatch) continue;
    const month = MONTHS[dateMatch[2].toLowerCase()];
    if (!month) continue;
    const entry = {
      amfi_code: cols[0],
      name: cols[3].replace(/\s+/g, " "),
      nav,
      date: `${dateMatch[3]}-${month}-${dateMatch[1]}`,
      category,
    };
    for (const isin of [cols[1], cols[2]]) {
      if (ISIN_RE.test(isin)) byIsin.set(isin, entry);
    }
  }
  return byIsin;
}

export interface NavRefreshDeps {
  listFunds: typeof store.listMutualFundAssets;
  assetIdsWithAnyPrice: typeof store.assetIdsWithAnyPrice;
  statuses: typeof store.getSourceStatuses;
  fetchNavAll: () => Promise<string>;
  upsertPrices: typeof store.upsertPrices;
  setFundIdentity: typeof store.setFundIdentity;
  recordResult: typeof store.recordSourceResult;
  now: () => Date;
}

async function fetchNavAll(): Promise<string> {
  const response = await fetch(AMFI_NAV_URL, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`AMFI NAV file returned HTTP ${response.status}`);
  return response.text();
}

const defaultDeps: NavRefreshDeps = {
  listFunds: store.listMutualFundAssets,
  assetIdsWithAnyPrice: store.assetIdsWithAnyPrice,
  statuses: store.getSourceStatuses,
  fetchNavAll,
  upsertPrices: store.upsertPrices,
  setFundIdentity: store.setFundIdentity,
  recordResult: store.recordSourceResult,
  now: () => new Date(),
};

/**
 * AMFI's scheme name replaces the statement's, which the PDF parser can print
 * with spaces dropped ("Nifty50Index"); imports never overwrite it.
 *
 * Whether to fetch is decided from stored state, not process memory: a restart
 * cannot trigger a second fetch, and downtime is caught up on the next call.
 */
export async function refreshMutualFundNavs(
  deps: NavRefreshDeps = defaultDeps,
  force = false,
): Promise<{ fetched: boolean; priced: number; missing: number }> {
  const startedAt = deps.now();
  const funds = await deps.listFunds();
  if (funds.length === 0) return { fetched: false, priced: 0, missing: 0 };

  const priced = await deps.assetIdsWithAnyPrice(funds.map((fund) => fund.id));
  const [status] = (await deps.statuses(AMFI_SOURCE)).filter((s) => s.source === AMFI_SOURCE);
  if (!shouldFetch({ status, now: startedAt, intervalMs: REFRESH_INTERVAL_MS, force, assets: funds, priced })) {
    return { fetched: false, priced: 0, missing: 0 };
  }

  let navs: Map<string, AmfiNav>;
  try {
    navs = parseNavAll(await deps.fetchNavAll());
    if (navs.size === 0) throw new Error("AMFI NAV file had no readable rows");
  } catch (err) {
    await deps.recordResult(AMFI_SOURCE, (err as Error).message, startedAt);
    throw err;
  }

  const rows: { asset_id: string; price_date: string; price: string; source: string }[] = [];
  let missing = 0;
  for (const fund of funds) {
    const nav = navs.get(fund.isin);
    if (!nav) {
      missing += 1;
      continue;
    }
    rows.push({ asset_id: fund.id, price_date: nav.date, price: nav.nav, source: AMFI_SOURCE });
    if (fund.amfi_code !== nav.amfi_code || (nav.name && fund.name !== nav.name)) {
      await deps.setFundIdentity(fund.id, { amfi_code: nav.amfi_code, name: nav.name || fund.name });
    }
  }
  await deps.upsertPrices(rows);
  await deps.recordResult(AMFI_SOURCE, null, startedAt);
  return { fetched: true, priced: rows.length, missing };
}
