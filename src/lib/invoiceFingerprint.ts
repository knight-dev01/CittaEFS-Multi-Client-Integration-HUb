import { createHash } from "node:crypto";

/**
 * What the hub would send to CittaEFS for an invoice, reduced to the fields a
 * correction can change. Used to tell a genuinely corrected invoice from an
 * ERP update that changed nothing the gateway sees (for example the hub's own
 * status / IRN writeback, which QuickBooks reports as an invoice Update).
 */
export interface FingerprintLine {
  itemCode: string;
  description?: string | null;
  quantity: number;
  unitPrice: number;
  taxableAmount?: number | null;
  vatRate?: number | null;
  hsOrServiceCode: string;
}

export interface FingerprintInvoice {
  invoiceType?: string | null;
  invoiceKind?: string | null;
  documentNumber?: string | null;
  billingReferenceIrns?: string | null;
  issueDate: Date | string;
  customerCode: string;
  customerName?: string | null;
  customerTin?: string | null;
  currency?: string | null;
  lineItems: FingerprintLine[];
}

const text = (v: unknown) => (v === null || v === undefined ? "" : String(v).replace(/\s+/g, " ").trim());
const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 10000) / 10000 : 0;
};
const day = (v: Date | string) => {
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? text(v) : d.toISOString().substring(0, 10);
};

export function invoiceFingerprint(inv: FingerprintInvoice): string {
  const canonical = {
    invoiceType: text(inv.invoiceType),
    invoiceKind: text(inv.invoiceKind),
    documentNumber: text(inv.documentNumber),
    billingReferenceIrns: text(inv.billingReferenceIrns)
      .split(",").map(s => s.trim()).filter(Boolean).sort().join(","),
    issueDate: day(inv.issueDate),
    customerCode: text(inv.customerCode),
    customerName: text(inv.customerName),
    customerTin: text(inv.customerTin),
    currency: text(inv.currency) || "NGN",
    // Line order is significant on the invoice, so it is kept as sent.
    lines: inv.lineItems.map(li => [
      text(li.itemCode),
      text(li.description),
      num(li.quantity),
      num(li.unitPrice),
      num(li.taxableAmount ?? num(li.quantity) * num(li.unitPrice)),
      num(li.vatRate),
      text(li.hsOrServiceCode).toUpperCase(),
    ]),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 32);
}
