import type { SourceStatus } from "./store.js";

/** After a failed fetch, a source waits this long before the next scheduled try. */
export const FAILURE_WAIT_MS = 60 * 60 * 1000;
/** A forced fetch (a click, an import) skips a source tried this recently. */
export const FORCED_GAP_MS = 10 * 60 * 1000;

const time = (d: Date | null | undefined) => d?.getTime() ?? 0;

export const lastAttempt = (status: SourceStatus | undefined): number =>
  Math.max(time(status?.lastSuccess), time(status?.lastError));

export function waitingAfterFailure(status: SourceStatus | undefined, now: Date): boolean {
  const failedAt = time(status?.lastError);
  if (failedAt === 0 || time(status?.lastSuccess) >= failedAt) return false;
  return now.getTime() - failedAt < FAILURE_WAIT_MS;
}

/** Whether an unpriced asset was added after `since` (epoch ms). */
export function unpricedAddedAfter(assets: { id: string; created_at: string }[], priced: Set<string>, since: number): boolean {
  return assets.some((a) => !priced.has(a.id) && Date.parse(a.created_at) > since);
}

/**
 * Whether a source fetches now. An unpriced asset added since the last attempt
 * gets one fetch at once; one added since the last success is retried after
 * the failure wait. A forced call skips a source tried in the last few
 * minutes; otherwise a source fetches once its data is older than
 * `intervalMs`, but not within an hour of a failure.
 */
export function shouldFetch(input: {
  status: SourceStatus | undefined;
  now: Date;
  intervalMs: number;
  force: boolean;
  assets?: { id: string; created_at: string }[];
  priced?: Set<string>;
}): boolean {
  const { status, now, intervalMs, force, assets = [], priced = new Set<string>() } = input;
  if (unpricedAddedAfter(assets, priced, lastAttempt(status))) return true;
  if (force) return now.getTime() - lastAttempt(status) >= FORCED_GAP_MS;
  if (waitingAfterFailure(status, now)) return false;
  if (unpricedAddedAfter(assets, priced, time(status?.lastSuccess))) return true;
  return now.getTime() - time(status?.lastSuccess) > intervalMs;
}
