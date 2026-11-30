import type { ParsedCas } from "./casNormalize.js";

export class BadPasswordError extends Error {}
export class UnreadableStatementError extends Error {}

let ready: Promise<typeof import("@chikatina/casparser-js")> | null = null;

async function loadParser() {
  if (!ready) {
    ready = (async () => {
      const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const parser = await import("@chikatina/casparser-js");
      parser.setPdfBackend(parser.createPdfjsBackend(pdfjsLib));
      // A demat CAS prints each fund's ISIN; echoing it back is all the parser
      // needs, and avoids its optional 49 MB lookup database.
      parser.setIsinProvider({
        directIsinLookup: (isin: string) => [{ isin, amfi_code: null, type: null }],
      });
      return parser;
    })();
  }
  return ready;
}

/**
 * The parser's own errors quote lines of the statement, so they are replaced
 * here with fixed messages and never rethrown or logged.
 *
 * `bytes` must be a Uint8Array: given a string, the PDF backend treats it as
 * a URL to fetch.
 */
export async function parseCasPdf(bytes: Uint8Array, password: string): Promise<ParsedCas> {
  const parser = await loadParser();
  let data: unknown;
  try {
    // sortTransactions rewrites printed running balances, which source_key relies on.
    data = await parser.readCasPdf(bytes, password, { sortTransactions: false });
  } catch (err) {
    if (err instanceof parser.IncorrectPasswordError) throw new BadPasswordError("bad password");
    throw new UnreadableStatementError("unreadable");
  }
  return JSON.parse(JSON.stringify(data)) as ParsedCas;
}
