/**
 * Fetches and stores the benchmark closes the vs Benchmark chart reads, and USD/INR for the dollar ones.
 *
 * Usage: npx tsx scripts/benchmarks.ts
 */
import "dotenv/config";
import { benchmarkSummary, liveBenchmarkDeps, refreshBenchmarks } from "../src/services/investments/benchmarks.js";

const stamp = () =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date());
console.log(`[${stamp()} IST] fetching benchmarks`);
const result = await refreshBenchmarks(liveBenchmarkDeps);
console.log(`[${stamp()} IST] ${benchmarkSummary(result)}`);
