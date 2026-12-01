/**
 * Automatic resubmission of corrected invoices.
 *
 * An invoice that came back REJECTED / FAILED is rechecked whenever its source
 * ERP reports it again (QuickBooks webhook, Odoo poll / webhook) and by a
 * periodic sweep (crons/correctionRecheck). It is resubmitted only when
 * something the gateway sees has actually changed:
 *   - the invoice itself (lines, TIN, customer, dates, codes from the Item
 *     dictionary), compared by fingerprint against what was last sent;
 *   - for a "customer details incomplete" rejection, the missing customer
 *     details are now filled in, or the customer is now registered in CittaEFS.
 * Nothing changed means nothing happens: no resubmit, no ERP note, no email.
 *
 * On a resubmit the source ERP is told once, with the expected stamp time.
 */
import { prisma } from "../lib/prisma";
import { invoiceQueue } from "../queues/invoiceQueue";
import { buildQueuePayloadFromInvoice } from "../lib/invoiceQueuePayload";
import { invoiceFingerprint, type FingerprintLine } from "../lib/invoiceFingerprint";
import { estimateStampWaitMs, formatStampEta } from "../lib/stampEta";
import { safeAuditLogCreate } from "../lib/serverHelpers";
import { resolveInlineCustomer } from "./inlineCustomerResolver";
import { contentChangeReason, isAwaitingCorrection } from "../lib/correctionRules";

export { CORRECTABLE_STATUSES, isAwaitingCorrection } from "../lib/correctionRules";

export interface PreparedLine extends FingerprintLine {
  description: string;
  taxableAmount: number;
  vatRate: number;
  vatAmount: number;
  totalAmount: number;
}

export interface PreparedInvoice {
  row: {
    invoiceType: string;
    invoiceKind: string;
    documentNumber: string | null;
    billingReferenceIrns: string | null;
    issueDate: Date;
    customerCode: string;
    customerName: string;
    customerTin: string | null;
    currency: string;
    subtotal: number;
    taxAmount: number;
    totalAmount: number;
  };
  lineItems: PreparedLine[];
  /** Keeps the Customers / Items directories in step; run only on a resubmit. */
  syncMasterData?: () => Promise<unknown>;
}

export type RecheckOutcome =
  | { outcome: "not-awaiting" }
  | { outcome: "still-invalid"; error: string }
  | { outcome: "unchanged" }
  | { outcome: "lost-race" }
  | { outcome: "resubmitted"; reason: string; queued: boolean; etaClock?: string };

async function customerSideReason(inv: any): Promise<string | null> {
  if (inv.invoiceKind !== "B2B" && inv.invoiceKind !== "B2G") return null;
  // Only a rejection that was about the customer can be cured on the customer.
  const customerError = await prisma.validationError.findFirst({
    where: { tenantId: inv.tenantId, clientInvoiceNumber: inv.clientInvoiceId, errorCategory: "CUSTOMER_DETAILS", status: "OPEN" },
    select: { id: true },
  });
  if (!customerError) return null;
  const mapping = await prisma.entityMapping.findUnique({
    where: { tenantId_entityType_sourceErpId: { tenantId: inv.tenantId, entityType: "CUSTOMER", sourceErpId: inv.customerCode } },
    select: { status: true },
  });
  if (mapping?.status === "MAPPED") return "the customer is now registered in CittaEFS";
  const inline = await resolveInlineCustomer(
    { tenantId: inv.tenantId, customerCode: inv.customerCode, customerName: inv.customerName, customerTin: inv.customerTin },
    { sourceErp: inv.sourceErp, customerTin: inv.customerTin, qboInvoiceId: inv.qboInvoiceId, invoiceType: inv.invoiceType },
  );
  return inline.customer ? "the customer's details were completed" : null;
}

async function recentSubmissionDurationsMs(tenantId: string): Promise<number[]> {
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const jobs = await prisma.queueJob.findMany({
    where: { tenantId, status: "COMPLETED", updatedAt: { gte: since } },
    select: { createdAt: true, updatedAt: true },
    orderBy: { updatedAt: "desc" },
    take: 50,
  }).catch(() => []);
  return jobs.map(j => j.updatedAt.getTime() - j.createdAt.getTime());
}

async function tellSourceErp(inv: any, reason: string, queued: boolean, fingerprint: string, etaMs: number) {
  const eta = formatStampEta(new Date(), etaMs);
  const longText = queued
    ? `Correction received (${reason}). Resubmitted to NRS; stamp ${eta.long}.`
    : `Correction received (${reason}). Waiting for approval in the hub before it is sent to NRS.`;
  try {
    if (inv.sourceErp === "qbo" && inv.qboInvoiceId) {
      const { setQboInvoiceStatus, qboEntityForInvoiceType } = await import("./qboService");
      const { QBO_STATUS } = await import("../lib/qboCustomFields");
      await setQboInvoiceStatus(
        inv.tenantId,
        inv.qboInvoiceId,
        qboEntityForInvoiceType(inv.invoiceType),
        queued ? eta.short : QBO_STATUS.review,
        longText,
      );
    } else if (inv.sourceErp === "odoo" && inv.odooInvoiceId) {
      const { postOdooStatusNote } = await import("./odooService");
      // One note per distinct correction: the fingerprint changes only when the invoice does.
      await postOdooStatusNote(inv.tenantId, inv.odooInvoiceId, `CittaEFS: ${longText}`, `correction:${fingerprint}:${reason}`);
    }
  } catch (e: any) {
    console.warn(`[Correction] Could not tell the source ERP about resubmitting ${inv.clientInvoiceId}: ${e?.message || e}`);
  }
  return eta;
}

/**
 * Rechecks one rejected / failed invoice against freshly prepared source data
 * and resubmits it if (and only if) something has been corrected.
 */
export async function recheckRejectedInvoice(
  invoiceId: string,
  opts: { prepare: () => Promise<PreparedInvoice>; autoEnqueue: boolean; tenantErpId?: string },
): Promise<RecheckOutcome> {
  const stored = await prisma.invoice.findUnique({ where: { id: invoiceId }, include: { lineItems: true } });
  if (!stored || !isAwaitingCorrection(stored)) return { outcome: "not-awaiting" };

  let fresh: PreparedInvoice;
  try {
    fresh = await opts.prepare();
  } catch (e: any) {
    // Still not sendable. The problem was reported when it first happened;
    // reporting it again on every ERP update or sweep is exactly the noise to avoid.
    return { outcome: "still-invalid", error: e?.message || String(e) };
  }

  const freshShape = { ...fresh.row, lineItems: fresh.lineItems };
  const reason = contentChangeReason(stored, freshShape) ?? (await customerSideReason(stored).catch((e: any) => {
    console.warn(`[Correction] Customer recheck failed for ${stored.clientInvoiceId}: ${e?.message || e}`);
    return null;
  }));
  if (!reason) return { outcome: "unchanged" };

  // Claim the invoice: a webhook and the sweep can see the same correction at
  // once, and only one of them may resubmit and notify.
  const claimed = await prisma.invoice.updateMany({
    where: { id: stored.id, status: stored.status, irn: null },
    data: { status: "PENDING_NRS_STAMP" },
  });
  if (claimed.count !== 1) return { outcome: "lost-race" };

  const fingerprint = invoiceFingerprint(freshShape);
  const updated = await prisma.$transaction(async (tx) => {
    await tx.invoiceLineItem.deleteMany({ where: { invoiceId: stored.id } });
    return tx.invoice.update({
      where: { id: stored.id },
      data: {
        ...fresh.row,
        ledgerWritebackStatus: "PENDING",
        lineItems: {
          create: fresh.lineItems.map(li => ({
            itemCode: li.itemCode,
            description: li.description,
            quantity: li.quantity,
            unitPrice: li.unitPrice,
            taxableAmount: li.taxableAmount,
            vatRate: li.vatRate,
            vatAmount: li.vatAmount,
            totalAmount: li.totalAmount,
            hsOrServiceCode: li.hsOrServiceCode,
          })),
        },
      },
      include: { lineItems: true },
    });
  });

  await fresh.syncMasterData?.().catch((e: any) => console.warn(`[Correction] Master data sync failed for ${stored.clientInvoiceId}: ${e?.message || e}`));
  await prisma.validationError.updateMany({
    where: { tenantId: stored.tenantId, clientInvoiceNumber: stored.clientInvoiceId, status: "OPEN" },
    data: { status: "RETRIED" },
  }).catch(() => {});

  let etaMs = 0;
  if (opts.autoEnqueue) {
    await invoiceQueue.clearInvoiceJobs(updated.id);
    await invoiceQueue.add(
      "signInvoice",
      { ...buildQueuePayloadFromInvoice(updated), dbInvoiceId: updated.id, tenantErpId: updated.tenantErpId || opts.tenantErpId, correction: true },
      { idempotencyKey: `${updated.tenantId}:${updated.clientInvoiceId}:correction:${fingerprint}:${Date.now()}` },
    );
    etaMs = estimateStampWaitMs(await recentSubmissionDurationsMs(updated.tenantId));
  }

  const eta = await tellSourceErp(updated, reason, opts.autoEnqueue, fingerprint, etaMs);

  await safeAuditLogCreate(prisma, {
    tenantId: updated.tenantId,
    action: "INVOICE_CORRECTION_RESUBMIT",
    entityType: "INVOICE",
    entityRef: updated.clientInvoiceId,
    details: `Was ${stored.status}; ${reason}. ${opts.autoEnqueue ? `Resubmitted to CittaEFS, stamp expected by ${eta.clock} WAT.` : "Held for approval (auto-send is off)."}`,
    performedBy: "System",
  });
  console.log(`[Correction] ${updated.clientInvoiceId}: ${reason} — ${opts.autoEnqueue ? `resubmitted, stamp expected by ${eta.clock} WAT` : "awaiting approval"}`);

  return { outcome: "resubmitted", reason, queued: opts.autoEnqueue, etaClock: opts.autoEnqueue ? eta.clock : undefined };
}
