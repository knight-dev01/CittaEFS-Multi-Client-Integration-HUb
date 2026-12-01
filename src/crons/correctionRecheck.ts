import { prisma } from "../lib/prisma";
import { CORRECTABLE_STATUSES } from "../lib/correctionRules";

/**
 * Sweep for corrections that no invoice event announces: customer details
 * filled in on the customer record, a customer registered in CittaEFS, an
 * item re-classified in the hub's Item dictionary, or an ERP edit whose
 * webhook was lost. Each rejected / failed ERP invoice from the last
 * RECHECK_WINDOW_DAYS is re-read from its ERP and passed through the normal
 * ingest, which resubmits it only when something changed
 * (services/invoiceCorrection). Unchanged invoices produce no writes and no
 * notifications.
 */

export const RECHECK_INTERVAL_MS = 5 * 60 * 1000;
const RECHECK_WINDOW_DAYS = 14;
const PER_RUN = 25;

/** Least-recently-checked first, so a long backlog is covered in rotation. */
const lastCheckedAt = new Map<string, number>();

export async function runCorrectionRecheckCron(opts: { limit?: number } = {}) {
  const report = { checked: 0, resubmitted: 0, errors: 0 };
  const since = new Date(Date.now() - RECHECK_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const candidates = await prisma.invoice.findMany({
    where: {
      irn: null,
      status: { in: CORRECTABLE_STATUSES },
      sourceErp: { in: ["qbo", "odoo"] },
      updatedAt: { gte: since },
    },
    select: { id: true, tenantId: true, sourceErp: true, qboInvoiceId: true, odooInvoiceId: true, invoiceType: true, clientInvoiceId: true },
    orderBy: { updatedAt: "desc" },
    take: 500,
  });

  const live = new Set(candidates.map(c => c.id));
  for (const id of lastCheckedAt.keys()) if (!live.has(id)) lastCheckedAt.delete(id);
  if (!candidates.length) return report;

  const tenantIds = [...new Set(candidates.map(c => c.tenantId))];
  const integrations = await prisma.integration.findMany({
    where: { tenantId: { in: tenantIds }, sourceSystem: { in: ["QUICKBOOKS_ONLINE", "ODOO"] }, status: "CONNECTED" },
    select: { tenantId: true, sourceSystem: true },
  });
  const connected = new Set(integrations.map(i => `${i.tenantId}:${i.sourceSystem}`));

  const batch = candidates
    .filter(c => connected.has(`${c.tenantId}:${c.sourceErp === "qbo" ? "QUICKBOOKS_ONLINE" : "ODOO"}`))
    .sort((a, b) => (lastCheckedAt.get(a.id) ?? 0) - (lastCheckedAt.get(b.id) ?? 0))
    .slice(0, opts.limit ?? PER_RUN);

  for (const inv of batch) {
    lastCheckedAt.set(inv.id, Date.now());
    report.checked += 1;
    try {
      let after: { status?: string } | null = null;
      if (inv.sourceErp === "qbo" && inv.qboInvoiceId) {
        const { fetchAndIngestSpecificQboInvoice, qboEntityForInvoiceType } = await import("../services/qboService");
        after = await fetchAndIngestSpecificQboInvoice(inv.tenantId, inv.qboInvoiceId, qboEntityForInvoiceType(inv.invoiceType));
      } else if (inv.sourceErp === "odoo" && inv.odooInvoiceId) {
        const { fetchOdooInvoiceById, ingestOdooInvoice } = await import("../services/odooService");
        const move = await fetchOdooInvoiceById(inv.tenantId, Number(inv.odooInvoiceId));
        if (move) after = await ingestOdooInvoice(inv.tenantId, move);
      }
      if (after?.status && !CORRECTABLE_STATUSES.includes(after.status)) report.resubmitted += 1;
    } catch (e: any) {
      report.errors += 1;
      console.warn(`[CorrectionRecheck] ${inv.clientInvoiceId}: ${e?.message || e}`);
    }
  }
  if (report.resubmitted) console.log(`[CorrectionRecheck] Resubmitted ${report.resubmitted} corrected invoice(s) of ${report.checked} checked.`);
  return report;
}
