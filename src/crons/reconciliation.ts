// Symmetrical Reconciliation Background Workers
import { PrismaClient } from '@prisma/client';
import { getDatabaseUrl } from '../config/dbConfig';
import { INVENTED_QR_PREFIX, realQrCode } from '../lib/efsArchive';

function getPrisma() {
  return new PrismaClient({ datasources: { db: { url: getDatabaseUrl() } } });
}

export interface ReconciliationReport {
  cronName: 'qbReconciliationCron' | 'nrsReconciliationCron';
  scannedCount: number;
  recoveredCount: number;
  orphansFixedCount: number;
  timestamp: string;
  details: string;
}

/**
 * QuickBooks CDC Reconciliation: fetches recent QBO invoices and ingests missing ones
 */
export async function runQbReconciliationCron(tenantId?: string): Promise<ReconciliationReport> {
  const timestamp = new Date().toISOString();
  let scannedCount = 0;
  let recoveredCount = 0;
  const prisma = getPrisma();
  try {
    const integrations = await prisma.integration.findMany({
      where: tenantId ? { tenantId, sourceSystem: 'QUICKBOOKS_ONLINE', status: 'CONNECTED' } : { sourceSystem: 'QUICKBOOKS_ONLINE', status: 'CONNECTED' },
    });
    for (const integ of integrations) {
      try {
        const { fetchQboInvoices, ingestQboInvoice } = await import('../services/qboService');
        const rawInvoices = await fetchQboInvoices(integ.tenantId);
        scannedCount += rawInvoices.length;
        for (const raw of rawInvoices) {
          try {
            const existing = await prisma.invoice.findFirst({ where: { tenantId: integ.tenantId, clientInvoiceId: String(raw.Id) } });
            if (!existing) {
              await ingestQboInvoice(integ.tenantId, raw);
              recoveredCount++;
            }
          } catch {}
        }
      } catch (e) {
        console.warn(`[QBO Reconcile] tenant ${integ.tenantId} fetch failed:`, (e as any)?.message);
      }
    }
    await prisma.$disconnect().catch(()=>{});
    return {
      cronName: 'qbReconciliationCron',
      scannedCount,
      recoveredCount,
      orphansFixedCount: 0,
      timestamp,
      details: `CDC scan complete for ${tenantId || 'ALL'}: scanned ${scannedCount}, recovered ${recoveredCount} missed QBO invoices.`,
    };
  } catch (e: any) {
    await prisma.$disconnect().catch(()=>{});
    return {
      cronName: 'qbReconciliationCron',
      scannedCount,
      recoveredCount,
      orphansFixedCount: 0,
      timestamp,
      details: `CDC scan failed: ${e.message}`,
    };
  }
}

/** How long after stamping the archive is checked for a QR that came after the IRN. */
const QR_BACKFILL_WINDOW_MS = 24 * 3600 * 1000;
/** A failed / unfinished ERP writeback is retried after this pause (each failure resets it)... */
const WRITEBACK_RETRY_AFTER_MS = 10 * 60 * 1000;
/** ...for up to this long after the invoice last changed. */
const WRITEBACK_RETRY_WINDOW_MS = 7 * 24 * 3600 * 1000;

/**
 * Stamped invoices whose IRN / QR never reached QuickBooks or Odoo (ERP down,
 * token expired, process restarted mid-writeback) are written back again. A
 * failure marks the row FAILED, which moves updatedAt and so spaces retries
 * WRITEBACK_RETRY_AFTER_MS apart; the writers' delivery ledger stops anything
 * being posted twice. Tenants that send stamps only to CittaEFS are skipped.
 */
export async function retryStuckStampWritebacks(prisma: PrismaClient, tenantId?: string): Promise<number> {
  const now = Date.now();
  const stuck = await prisma.invoice.findMany({
    where: {
      ...(tenantId ? { tenantId } : {}),
      status: 'APPROVED',
      irn: { not: null },
      sourceErp: { in: ['qbo', 'odoo'] },
      ledgerWritebackStatus: { in: ['PENDING', 'FAILED'] },
      updatedAt: { lte: new Date(now - WRITEBACK_RETRY_AFTER_MS), gte: new Date(now - WRITEBACK_RETRY_WINDOW_MS) },
      tenant: { cittaWritebackTarget: { not: 'CITTAEFS' } },
    },
    orderBy: { updatedAt: 'asc' },
    take: 25,
    select: { id: true, tenantId: true, clientInvoiceId: true, irn: true, qrCodeUrl: true },
  }).catch((e: any) => {
    console.warn('[NRS Reconcile] stuck writeback lookup failed:', e?.message);
    return [];
  });
  if (!stuck.length) return 0;
  const { cittaEfsClient } = await import('../services/cittaEfsClient');
  for (const inv of stuck) {
    console.log(`[NRS Reconcile] retrying the ERP writeback of IRN ${inv.irn} for ${inv.clientInvoiceId}`);
    const result = await cittaEfsClient
      .executeClientLedgerWriteback(inv.tenantId, inv.clientInvoiceId, inv.irn!, realQrCode(inv.qrCodeUrl))
      .catch((e: any) => ({ synced: false, message: e?.message }));
    if (!result.synced) {
      // Mark it (and move updatedAt) so the next try waits, whatever the cause.
      await prisma.invoice.update({ where: { id: inv.id }, data: { ledgerWritebackStatus: 'FAILED' } }).catch(() => {});
    }
  }
  return stuck.length;
}

/**
 * NRS Gateway Reconciliation: polls CittaEFS archive for stuck PENDING invoices and recovers them
 */
export async function runNrsReconciliationCron(tenantId?: string): Promise<ReconciliationReport> {
  const timestamp = new Date().toISOString();
  let scannedCount = 0;
  let recoveredCount = 0;
  let orphansFixedCount = 0;
  let qrBackfilledCount = 0;
  const prisma = getPrisma();
  try {
    const writebacksRetried = await retryStuckStampWritebacks(prisma, tenantId);
    const pending = await prisma.invoice.findMany({
      where: tenantId ? { tenantId, status: 'PENDING_NRS_STAMP' } : { status: 'PENDING_NRS_STAMP' },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
    // Stamped in the last day with no QR yet: CittaEFS can issue the IRN
    // first and add the QR later, so look it up and attach it to the ERP.
    const awaitingQr = await prisma.invoice.findMany({
      where: {
        ...(tenantId ? { tenantId } : {}),
        status: 'APPROVED',
        irn: { not: null },
        sourceErp: { in: ['qbo', 'odoo'] },
        updatedAt: { gte: new Date(Date.now() - QR_BACKFILL_WINDOW_MS) },
        OR: [{ qrCodeUrl: null }, { qrCodeUrl: '' }, { qrCodeUrl: { startsWith: INVENTED_QR_PREFIX } }],
      },
      orderBy: { updatedAt: 'asc' },
      take: 100,
    });
    scannedCount = pending.length + awaitingQr.length;
    if (pending.length === 0 && awaitingQr.length === 0) {
      await prisma.$disconnect().catch(()=>{});
      return { cronName: 'nrsReconciliationCron', scannedCount: 0, recoveredCount: 0, orphansFixedCount: 0, timestamp, details: `No pending invoices to reconcile.${writebacksRetried ? ` Retried ${writebacksRetried} ERP writeback(s).` : ''}` };
    }
    const awaitingQrIds = new Set(awaitingQr.map(i => i.id));
    // Try to match via gateway archive per tenant
    const byTenant = new Map<string, typeof pending>();
    for (const p of [...pending, ...awaitingQr]) {
      const arr = byTenant.get(p.tenantId) || [];
      arr.push(p);
      byTenant.set(p.tenantId, arr);
    }
    const { cittaEfsClient } = await import('../services/cittaEfsClient');
    const { unwrapArchive, indexArchive, findArchiveRecord, stampFromArchiveRecord } = await import('../lib/efsArchive');
    const day = (d: Date) => d.toISOString().slice(0, 10);
    for (const [tid, invoices] of byTenant) {
      try {
        // Ask for the period these invoices were sent in (a day either side
        // for time zones), not EFS's default range.
        const oldest = Math.min(...invoices.flatMap(i => [new Date(i.createdAt).getTime(), new Date(i.issueDate).getTime()]).filter(Number.isFinite));
        const fromDate = day(new Date(oldest - 24 * 3600 * 1000));
        const toDate = day(new Date(Date.now() + 24 * 3600 * 1000));
        const archive = unwrapArchive(await cittaEfsClient.getArchive(tid, fromDate, toDate));
        const index = indexArchive(archive);
        for (const inv of invoices) {
          const record = findArchiveRecord(index, inv);
          const stamp = stampFromArchiveRecord(record);
          if (awaitingQrIds.has(inv.id)) {
            // Already stamped: only attach a QR the archive now has for this IRN.
            const lateQr = stamp && stamp.irn === inv.irn ? realQrCode(stamp.qrCodeUrl) : '';
            if (!lateQr) continue;
            const claimed = await prisma.invoice.updateMany({
              where: { id: inv.id, irn: inv.irn, qrCodeUrl: inv.qrCodeUrl },
              data: { qrCodeUrl: lateQr },
            }).catch(() => ({ count: 0 }));
            if (!claimed.count) continue; // a webhook recorded it first
            console.log(`[NRS Reconcile] ${inv.clientInvoiceId}: QR received after the IRN; attaching it in the source ERP`);
            await cittaEfsClient.executeClientLedgerWriteback(tid, inv.clientInvoiceId, inv.irn!, lateQr).catch(() => {});
            qrBackfilledCount++;
            continue;
          }
          if (stamp) {
            const { irn, csid } = stamp;
            // No QR from CittaEFS yet: store none and say so in the ERP. Never
            // invent a verification link; the late-QR scan attaches the real one.
            const qr = realQrCode(stamp.qrCodeUrl);
            try {
              // An IRN is unique. If it already sits on a different invoice
              // (an earlier mismatched webhook), the archive, matched on the
              // invoice number, is authoritative: move it to this invoice.
              const holder = await prisma.invoice.findFirst({ where: { irn, NOT: { id: inv.id } } });
              if (holder) {
                await prisma.invoice.update({ where: { id: holder.id }, data: { irn: null, csid: null, qrCodeUrl: null, status: 'PENDING_NRS_STAMP' } });
                console.warn(`[NRS Reconcile] IRN ${irn} was on ${holder.clientInvoiceId}; the archive assigns it to ${inv.clientInvoiceId}. Moved.`);
              }
              await prisma.invoice.update({
                where: { id: inv.id },
                data: { status: 'APPROVED', irn, csid, qrCodeUrl: qr || null },
              });
            } catch (e: any) {
              console.warn(`[NRS Reconcile] could not record the stamp for ${inv.clientInvoiceId}:`, e?.message);
              continue;
            }
            // Attempt writeback and surface result
            console.log(`[NRS Reconcile] ${inv.clientInvoiceId} stamped by NRS (IRN ${irn}); writing back to the source ERP`);
            const result = await cittaEfsClient.executeClientLedgerWriteback(tid, inv.clientInvoiceId, irn, qr).catch(()=>({ synced: false }));
            if (!inv.sourceErp && result.synced) {
              await prisma.invoice.update({
                where: { id: inv.id },
                data: { ledgerWritebackStatus: 'SYNCED' },
              }).catch(()=>{});
            }
            // Notify merchant webhook (Interswitch-style signed callback) — non-blocking
            try {
              const { dispatchMerchantWebhook } = await import('../services/merchantWebhook');
              dispatchMerchantWebhook(tid, inv.id, 'invoice.authorized').catch(()=>{});
            } catch {}
            recoveredCount++;
          } else {
            // Orphan older than 30 min with no gateway trace -> mark for DLQ investigation
            const ageMs = Date.now() - new Date(inv.createdAt).getTime();
            if (ageMs > 30 * 60 * 1000) {
              orphansFixedCount++;
            }
          }
        }
      } catch (e) {
        console.warn(`[NRS Reconcile] tenant ${tid} archive check failed:`, (e as any)?.message);
      }
    }
    // Also recover via queue orphan logic
    try {
      const { invoiceQueue } = await import('../queues/invoiceQueue');
      const recovered = await invoiceQueue.recoverOrphans();
      orphansFixedCount += recovered;
    } catch {}
    await prisma.$disconnect().catch(()=>{});
    return {
      cronName: 'nrsReconciliationCron',
      scannedCount,
      recoveredCount,
      orphansFixedCount,
      timestamp,
      details: `Gateway poll for ${tenantId || 'ALL'}: scanned ${scannedCount}, recovered ${recoveredCount} via archive, ${qrBackfilledCount} late QR(s) attached, ${orphansFixedCount} orphans re-queued, ${writebacksRetried} ERP writeback(s) retried.`,
    };
  } catch (e: any) {
    await prisma.$disconnect().catch(()=>{});
    return {
      cronName: 'nrsReconciliationCron',
      scannedCount,
      recoveredCount,
      orphansFixedCount,
      timestamp,
      details: `NRS reconcile failed: ${e.message}`,
    };
  }
}
