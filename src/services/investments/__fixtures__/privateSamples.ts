import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * The owner's real statements and the figures expected from them live outside
 * this public repository, in ../investment-samples (expected.json beside the
 * files). Tests that use them skip when either is missing.
 */
export const SAMPLE_DIR = resolve(process.cwd(), "../investment-samples");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const expected: any = (() => {
  const file = resolve(SAMPLE_DIR, "expected.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf-8")) : null;
})();

/** The sample file whose name matches `pattern`, or undefined. */
export function sampleFile(pattern: string | undefined): string | undefined {
  if (!pattern || !existsSync(SAMPLE_DIR)) return undefined;
  const re = new RegExp(pattern);
  const name = readdirSync(SAMPLE_DIR).find((f) => re.test(f));
  return name ? resolve(SAMPLE_DIR, name) : undefined;
}
