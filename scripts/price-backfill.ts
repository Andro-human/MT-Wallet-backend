/**
 * Month-end price history for the growth charts.
 *
 * Usage:
 *   npx tsx scripts/price-backfill.ts            dry run: coverage report, writes nothing
 *   npx tsx scripts/price-backfill.ts --write    stores the prices and USD/INR rates found
 */
import "dotenv/config";
import { liveBackfillDeps, planBackfill, writeBackfill } from "../src/services/investments/priceBackfill.js";

const stamp = () =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date());
const log = (line: string) => console.log(`[${stamp()} IST] ${line}`);

const write = process.argv.includes("--write");
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

log(`planning backfill up to the month before ${today.slice(0, 7)} (${write ? "write" : "dry run"})`);
const plan = await planBackfill(liveBackfillDeps(log), today);

console.log("\nclass        asset                              held  stored  found  missing");
for (const r of plan.coverage.sort((a, b) => a.asset.asset_class.localeCompare(b.asset.asset_class))) {
  const label = (r.asset.ticker ?? r.asset.name).slice(0, 34).padEnd(34);
  const missing = r.error ? `error: ${r.error}` : r.missing.length === 0 ? "-" : r.missing.join(" ");
  console.log(
    `${r.asset.asset_class.padEnd(12)} ${label} ${String(r.monthsHeld).padStart(4)} ${String(r.alreadyPriced).padStart(7)} ${String(r.fromSource).padStart(6)}  ${missing}`,
  );
}
const totals = plan.coverage.reduce(
  (t, r) => ({ held: t.held + r.monthsHeld, stored: t.stored + r.alreadyPriced, found: t.found + r.fromSource, missing: t.missing + r.missing.length }),
  { held: 0, stored: 0, found: 0, missing: 0 },
);
console.log(`\nasset-months held ${totals.held}: stored ${totals.stored}, found ${totals.found}, missing ${totals.missing}`);
console.log(`would write ${plan.prices.length} price rows and ${plan.fx.length} USD/INR rates`);

if (write) {
  const done = await writeBackfill(plan);
  log(`wrote ${done.prices} price rows (existing dates kept) and ${done.fx} USD/INR rates`);
}
