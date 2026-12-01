import { refreshCryptoPrices } from "./cryptoPrices.js";
import { refreshMutualFundNavs } from "./navRefresh.js";
import { refreshAlphaPrices, refreshNsePrices, refreshUsdInr } from "./stockPrices.js";
import { refreshYahooQuotes } from "./yahooPrices.js";

export type PriceSource = "amfi" | "nse" | "usdinr" | "alphavantage" | "yahoo" | "coindcx";

export interface RefreshJobs {
  amfi: () => Promise<unknown>;
  nse: () => Promise<unknown>;
  usdinr: () => Promise<unknown>;
  alphavantage: () => Promise<unknown>;
  yahoo: () => Promise<unknown>;
  coindcx: () => Promise<unknown>;
}

/** Alpha Vantage keeps its own schedule (25 free calls a day); Yahoo gives US and London holdings a live quote instead. */
const forcedJobs: RefreshJobs = {
  amfi: () => refreshMutualFundNavs(undefined, true),
  nse: () => refreshNsePrices(undefined, true),
  usdinr: () => refreshUsdInr(undefined, true),
  alphavantage: () => refreshAlphaPrices(),
  yahoo: () => refreshYahooQuotes(),
  coindcx: () => refreshCryptoPrices(undefined, true),
};

let running: Promise<{ failed: PriceSource[] }> | null = null;

/** Fetches every keyless source now. A click during a run joins that run. */
export function refreshAllPricesNow(jobs: RefreshJobs = forcedJobs): Promise<{ failed: PriceSource[] }> {
  if (running) return running;
  const sources = Object.keys(jobs) as PriceSource[];
  running = Promise.allSettled(sources.map((s) => jobs[s]()))
    .then((results) => {
      const failed = sources.filter((_, i) => results[i].status === "rejected");
      for (const s of failed) console.error(`[investments] ${s} refresh on request failed`);
      return { failed };
    })
    .finally(() => {
      running = null;
    });
  return running;
}
