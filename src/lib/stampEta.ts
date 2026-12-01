/**
 * Expected time until an invoice sent to CittaEFS comes back stamped.
 *
 * Based on how long this tenant's recent submissions took (median, so one slow
 * day does not skew it), plus one NRS archive check interval because a stamp
 * whose CittaEFS webhook never arrives is picked up by that minute-by-minute
 * check. With no history yet, a conservative default is used.
 */

export const NRS_ARCHIVE_CHECK_MS = 60_000;
export const DEFAULT_SUBMISSION_MS = 60_000;
const MAX_SAMPLE_MS = 6 * 60 * 60 * 1000;
const MAX_WAIT_MS = 2 * 60 * 60 * 1000;

export function estimateStampWaitMs(samplesMs: number[]): number {
  const usable = samplesMs
    .filter(ms => Number.isFinite(ms) && ms > 0 && ms <= MAX_SAMPLE_MS)
    .sort((a, b) => a - b);
  let typical = DEFAULT_SUBMISSION_MS;
  if (usable.length) {
    const mid = Math.floor(usable.length / 2);
    typical = usable.length % 2 ? usable[mid] : (usable[mid - 1] + usable[mid]) / 2;
  }
  const minutes = Math.max(1, Math.ceil((typical + NRS_ARCHIVE_CHECK_MS) / 60_000));
  return Math.min(minutes * 60_000, MAX_WAIT_MS);
}

/** Nigerian clients read times in WAT; the hub server may run in UTC. */
export function formatStampEta(now: Date, waitMs: number, timeZone = "Africa/Lagos") {
  const at = new Date(now.getTime() + waitMs);
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hour12: false }).format(at);
  const minutes = Math.round(waitMs / 60_000);
  const about = minutes < 60
    ? `about ${minutes} minute${minutes === 1 ? "" : "s"}`
    : `about ${Math.round(minutes / 6) / 10} hours`;
  return {
    at,
    clock,
    /** Fits QuickBooks' 30-character custom field. */
    short: `Resubmitted - stamp by ${clock}`,
    long: `expected by ${clock} WAT (${about})`,
  };
}
