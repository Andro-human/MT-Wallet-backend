/**
 * Each held fund's trailing CAGR against its category peers.
 *
 * Usage:
 *   npx tsx scripts/fund-peers.ts            dry run: one line per peer group, writes nothing
 *   npx tsx scripts/fund-peers.ts --write    stores fund_scheme_returns and fund_peer_groups
 */
import "dotenv/config";
import { liveFundPeerDeps, runFundPeers } from "../src/services/investments/fundPeers.js";

const stamp = () =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date());
const log = (line: string) => console.log(`[${stamp()} IST] ${line}`);

const write = process.argv.includes("--write");
log(`fund peers (${write ? "write" : "dry run"})`);
const result = await runFundPeers(liveFundPeerDeps(log), write);
log(`${result.groups} groups, ${result.schemes} histories fetched, ${result.failed} failed`);
