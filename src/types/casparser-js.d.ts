declare module "@chikatina/casparser-js" {
  export class IncorrectPasswordError extends Error {}
  export function createPdfjsBackend(pdfjsLib: unknown): unknown;
  export function setPdfBackend(backend: unknown): void;
  export function setIsinProvider(provider: unknown): void;
  export function readCasPdf(
    source: Uint8Array,
    password: string,
    options?: { sortTransactions?: boolean },
  ): Promise<unknown>;
}
