import { describe, it, expect } from "vitest";
import { invoiceFingerprint, type FingerprintInvoice } from "../../lib/invoiceFingerprint";
import { estimateStampWaitMs, formatStampEta } from "../../lib/stampEta";
import { contentChangeReason, isAwaitingCorrection } from "../../lib/correctionRules";

const stored: FingerprintInvoice = {
  invoiceType: "STANDARD",
  invoiceKind: "B2B",
  documentNumber: "1040",
  billingReferenceIrns: null,
  issueDate: new Date("2026-11-30T00:00:00Z"),
  customerCode: "CUST58",
  customerName: "Adaeze Foods Ltd",
  customerTin: "12345678-0001",
  currency: "NGN",
  lineItems: [
    { itemCode: "SKU-1", description: "Rice 50kg", quantity: 2, unitPrice: 45000, taxableAmount: 90000, vatRate: 7.5, hsOrServiceCode: "1006.30" },
  ],
};

describe("correction detection", () => {
  it("treats the hub's own writeback as no change", () => {
    // What a QBO Update webhook after our note/status write re-reads: same content,
    // different representation (string date, spacing, float noise).
    const reread: FingerprintInvoice = {
      ...stored,
      issueDate: "2026-11-30",
      customerName: "  Adaeze Foods  Ltd ",
      lineItems: [{ ...stored.lineItems[0], taxableAmount: 90000.000001 }],
    };
    expect(contentChangeReason(stored, reread)).toBeNull();
  });

  it("sees a corrected TIN, line or item code", () => {
    expect(contentChangeReason(stored, { ...stored, customerTin: "98765432-0001" })).not.toBeNull();
    expect(contentChangeReason(stored, { ...stored, lineItems: [{ ...stored.lineItems[0], quantity: 3, taxableAmount: 135000 }] })).not.toBeNull();
    expect(contentChangeReason(stored, { ...stored, lineItems: [{ ...stored.lineItems[0], hsOrServiceCode: "1006.40" }] })).not.toBeNull();
  });

  it("ignores billing reference order but not a new reference", () => {
    const a = invoiceFingerprint({ ...stored, billingReferenceIrns: "IRN-A,IRN-B" });
    expect(invoiceFingerprint({ ...stored, billingReferenceIrns: "IRN-B, IRN-A" })).toBe(a);
    expect(invoiceFingerprint({ ...stored, billingReferenceIrns: "IRN-A" })).not.toBe(a);
  });

  it("only rechecks unstamped rejected or failed invoices", () => {
    expect(isAwaitingCorrection({ status: "REJECTED", irn: null })).toBe(true);
    expect(isAwaitingCorrection({ status: "FAILED", irn: null })).toBe(true);
    expect(isAwaitingCorrection({ status: "REJECTED", irn: "IRN-1" })).toBe(false);
    expect(isAwaitingCorrection({ status: "PENDING_NRS_STAMP", irn: null })).toBe(false);
    expect(isAwaitingCorrection({ status: "APPROVED", irn: "IRN-1" })).toBe(false);
  });
});

describe("expected stamp time", () => {
  it("uses two minutes with no history (submission + one archive check)", () => {
    expect(estimateStampWaitMs([])).toBe(2 * 60_000);
  });

  it("uses the median so one slow submission does not skew it", () => {
    const samples = [20_000, 25_000, 30_000, 35_000, 40 * 60_000];
    expect(estimateStampWaitMs(samples)).toBe(2 * 60_000);
  });

  it("caps the estimate and ignores nonsense samples", () => {
    expect(estimateStampWaitMs([-5, NaN, 0])).toBe(2 * 60_000);
    expect(estimateStampWaitMs([5 * 60 * 60_000])).toBe(2 * 60 * 60_000);
  });

  it("formats in WAT and fits the QuickBooks 30-character field", () => {
    const eta = formatStampEta(new Date("2026-12-01T13:30:00Z"), 2 * 60_000);
    expect(eta.clock).toBe("14:32");
    expect(eta.short).toBe("Resubmitted - stamp by 14:32");
    expect(eta.short.length).toBeLessThanOrEqual(30);
    expect(eta.long).toBe("expected by 14:32 WAT (about 2 minutes)");
  });
});
