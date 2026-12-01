import { invoiceFingerprint, type FingerprintInvoice } from "./invoiceFingerprint";

/** Statuses a correction can recover from (see services/invoiceCorrection). */
export const CORRECTABLE_STATUSES = ["REJECTED", "FAILED"];

export function isAwaitingCorrection(inv: { status: string; irn?: string | null }): boolean {
  return !inv.irn && CORRECTABLE_STATUSES.includes(inv.status);
}

/** The reason to resubmit when what the gateway would see has changed, else null. */
export function contentChangeReason(stored: FingerprintInvoice, fresh: FingerprintInvoice): string | null {
  return invoiceFingerprint(stored) === invoiceFingerprint(fresh) ? null : "the invoice or its item codes were updated";
}
