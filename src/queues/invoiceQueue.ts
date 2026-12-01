import { ValidatedInvoiceIngestion } from '../schemas/invoice.schema';
import { PrismaClient } from '@prisma/client';
import { getDatabaseUrl } from '../config/dbConfig';

// BullMQ / Redis — real distributed queue when REDIS_URL is set, otherwise DB-backed queue
let bullMqQueue: any = null;
let bullMqEnabled = false;
let bullMqInitPromise: Promise<any> | null = null;

function getRedisUrl(): string | null {
  const url = process.env.REDIS_URL?.trim();
  if (url) return url;
  const host = process.env.REDIS_HOST?.trim();
  if (host) {
    const port = process.env.REDIS_PORT?.trim() || '6379';
    const pass = process.env.REDIS_PASSWORD?.trim();
    const user = process.env.REDIS_USERNAME?.trim();
    if (pass) {
      const auth = user ? `${user}:${pass}` : `:${pass}`;
      return `redis://${auth}@${host}:${port}`;
    }
    return `redis://${host}:${port}`;
  }
  return null;
}

async function initBullMq(): Promise<any> {
  if (bullMqInitPromise) return bullMqInitPromise;
  const redisUrl = getRedisUrl();
  if (!redisUrl) return null;
  bullMqInitPromise = (async () => {
    try {
      const { Queue } = await import('bullmq');
      const IORedis = (await import('ioredis')).default as any;
      const connection = new IORedis(redisUrl, {
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
        lazyConnect: false,
      });
      connection.on('error', (err: any) => console.warn('[BullMQ] Redis error, using DB queue:', err.message));
      bullMqQueue = new Queue('citta-invoice-queue', {
        connection,
        defaultJobOptions: {
          attempts: 5,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: { count: 500 },
          removeOnFail: { count: 500 },
        },
      });
      // Test connection
      await bullMqQueue.waitUntilReady().catch(() => {});
      bullMqEnabled = true;
      console.log(`[BullMQ] Enabled — Redis ${redisUrl.replace(/\/\/.*@/, '//***@')} — queue citta-invoice-queue`);
      return bullMqQueue;
    } catch (e: any) {
      console.warn('[BullMQ] Init failed, DB queue will be used:', e.message);
      bullMqEnabled = false;
      return null;
    }
  })();
  return bullMqInitPromise;
}
// Kick off async init (non-blocking)
initBullMq().catch(() => {});

// The queued payload always carries the DB Invoice row's primary key (dbInvoiceId)
// and, when known, the TenantErp connection that produced it. tenantErpId is
// observability metadata only — the worker still rebuilds the gateway payload.
export type QueueablePayload = ValidatedInvoiceIngestion & {
  dbInvoiceId: string;
  tenantErpId?: string;
  /** Resubmitted because the hub detected a correction to a rejected invoice. */
  correction?: boolean;
};

export interface QueueJob<T> {
  id: string;
  tenantId: string;
  data: T;
  attempts: number;
  maxRetries: number;
  backoffMs: number[];
  status: 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'DLQ';
  lastError?: string;
  createdAt: string;
  updatedAt: string;
  nextAttemptAt: string;
}

function getPrisma(): PrismaClient {
  return new PrismaClient({ datasources: { db: { url: getDatabaseUrl() } } });
}

// DB-backed queue with in-memory cache for low latency + persistence across restarts
class InvoiceQueueManager {
  private queue: QueueJob<QueueablePayload>[] = [];
  private dlq: QueueJob<QueueablePayload>[] = [];
  private hydrated = false;

  private mapDbRow(row: any): QueueJob<QueueablePayload> {
    const payload = JSON.parse(row.payload);
    return {
      id: row.id,
      tenantId: row.tenantId,
      data: payload,
      attempts: row.attempts,
      maxRetries: row.maxRetries,
      backoffMs: [5000, 30000, 120000, 600000, 1800000],
      status: row.status as any,
      lastError: row.lastError || undefined,
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
      updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : row.updatedAt,
      nextAttemptAt: row.nextAttemptAt instanceof Date ? row.nextAttemptAt.toISOString() : row.nextAttemptAt,
    };
  }

  private async hydrateIfNeeded() {
    if (this.hydrated) return;
    this.hydrated = true;
    try {
      const prisma = getPrisma();
      const rows = await prisma.queueJob.findMany({
        where: { status: { in: ['QUEUED', 'PROCESSING'] } },
        orderBy: { createdAt: 'asc' },
        take: 500,
      });
      for (const r of rows) {
        const job = this.mapDbRow(r);
        if (!this.queue.find(j => j.id === job.id)) this.queue.push(job);
      }
      const dlqRows = await prisma.queueJob.findMany({ where: { status: 'DLQ' }, take: 200 });
      for (const r of dlqRows) {
        const job = this.mapDbRow(r);
        if (!this.dlq.find(j => j.id === job.id)) this.dlq.push(job);
      }
      await prisma.$disconnect().catch(()=>{});
    } catch (e) {
      console.warn('[Queue] Hydrate failed, using memory only:', (e as any)?.message);
    }
  }

  public async add(
    jobName: string,
    payload: QueueablePayload,
    options: { attempts?: number; backoff?: { type: string; delay: number }; idempotencyKey?: string } = {}
  ): Promise<QueueJob<QueueablePayload>> {
    // Idempotency: if key provided and job already queued/processing for same payload, return existing
    const idemId = options.idempotencyKey ? `idem_${options.idempotencyKey.replace(/[^a-zA-Z0-9:_\-]/g,'_')}` : null;
    if (idemId) {
      await this.hydrateIfNeeded();
      const existing = this.queue.find(j => j.id === idemId || (j.data as any).dbInvoiceId === payload.dbInvoiceId);
      if (existing) return existing;
      try {
        const prisma = getPrisma();
        const row = await prisma.queueJob.findFirst({ where: { id: idemId } });
        if (row) { await prisma.$disconnect().catch(()=>{}); return this.mapDbRow(row); }
        await prisma.$disconnect().catch(()=>{});
      } catch {}
    }
    const job: QueueJob<QueueablePayload> = {
      id: idemId || `job_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      tenantId: payload.tenantId,
      data: payload,
      attempts: 0,
      maxRetries: options.attempts || 5,
      backoffMs: [5000, 30000, 120000, 600000, 1800000],
      status: 'QUEUED',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nextAttemptAt: new Date().toISOString()
    };
    this.queue.push(job);
    // Persist to DB (always — DB is audit trail + backup)
    try {
      const prisma = getPrisma();
      await prisma.queueJob.create({
        data: {
          id: job.id,
          tenantId: job.tenantId,
          jobName,
          payload: JSON.stringify(payload),
          attempts: job.attempts,
          maxRetries: job.maxRetries,
          status: job.status,
          nextAttemptAt: new Date(job.nextAttemptAt),
        }
      });
      await prisma.$disconnect().catch(()=>{});
    } catch (e) {
      console.warn('[Queue] DB persist failed for job', job.id, (e as any)?.message);
    }
    // If BullMQ is enabled, also push to Redis for distributed workers
    try {
      const q = await initBullMq();
      if (q && bullMqEnabled) {
        await q.add(jobName, payload, {
          jobId: job.id,
          attempts: job.maxRetries,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: { count: 500 },
          removeOnFail: { count: 500 },
        }).catch((e: any) => console.warn('[BullMQ] add failed, DB queue remains:', e.message));
      }
    } catch {}
    return job;
  }

  public getPendingJobs(): QueueJob<QueueablePayload>[] {
    const now = Date.now();
    // If memory empty but DB has QUEUED rows (restart/multi-instance), hydrate synchronously via queue length check
    // Caller should have awaited recoverOrphans; we still handle empty memory gracefully
    if (this.queue.length === 0 && this.hydrated) {
      // memory empty after hydrate means no pending jobs — return empty correctly
    }
    return this.queue.filter(j => j.status === 'QUEUED' && new Date(j.nextAttemptAt).getTime() <= now);
  }

  public async getPendingJobsAsync(): Promise<QueueJob<QueueablePayload>[]> {
    await this.hydrateIfNeeded();
    const now = Date.now();
    return this.queue.filter(j => j.status === 'QUEUED' && new Date(j.nextAttemptAt).getTime() <= now);
  }

  public getDLQJobs(): QueueJob<QueueablePayload>[] {
    return this.dlq;
  }

  public async moveToDLQ(job: QueueJob<QueueablePayload>, reason: string) {
    job.status = 'DLQ';
    job.lastError = reason;
    job.updatedAt = new Date().toISOString();
    this.dlq.push(job);
    this.queue = this.queue.filter(j => j.id !== job.id);
    try {
      const prisma = getPrisma();
      await prisma.queueJob.update({
        where: { id: job.id },
        data: { status: 'DLQ', lastError: reason, attempts: job.attempts, updatedAt: new Date() }
      }).catch(async () => {
        // Row may not exist if created before DB migration
        await prisma.queueJob.create({
          data: {
            id: job.id,
            tenantId: job.tenantId,
            jobName: 'signInvoice',
            payload: JSON.stringify(job.data),
            attempts: job.attempts,
            maxRetries: job.maxRetries,
            status: 'DLQ',
            lastError: reason,
            nextAttemptAt: new Date(job.nextAttemptAt),
          }
        }).catch(()=>{});
      });
      await prisma.$disconnect().catch(()=>{});
    } catch {}
  }

  public async removeJob(jobId: string) {
    this.queue = this.queue.filter(j => j.id !== jobId);
    try {
      const prisma = getPrisma();
      await prisma.queueJob.update({
        where: { id: jobId },
        data: { status: 'COMPLETED', updatedAt: new Date() }
      }).catch(()=>{});
      // Optionally delete completed after 7 days retention - keep for audit now
      await prisma.$disconnect().catch(()=>{});
    } catch {}
  }

  // Distinct from removeJob (COMPLETED = success) and moveToDLQ (permanent
  // failure needing manual replay of the same job). This job stops here not
  // because it failed, but because a prerequisite (CittaEFS customer
  // registration) is missing — retrying won't help. Phase 3's "Confirm
  // Registered" action re-enqueues a fresh job once EntityMapping is MAPPED.
  public async removeForRegistration(jobId: string, reason: string) {
    this.queue = this.queue.filter(j => j.id !== jobId);
    try {
      const prisma = getPrisma();
      await prisma.queueJob.update({
        where: { id: jobId },
        data: { status: 'NEEDS_REGISTRATION', lastError: reason, updatedAt: new Date() }
      }).catch(()=>{});
      await prisma.$disconnect().catch(()=>{});
    } catch {}
  }

  public async updateJob(job: QueueJob<QueueablePayload>) {
    try {
      const prisma = getPrisma();
      await prisma.queueJob.update({
        where: { id: job.id },
        data: {
          attempts: job.attempts,
          status: job.status,
          lastError: job.lastError || null,
          nextAttemptAt: new Date(job.nextAttemptAt),
          updatedAt: new Date(job.updatedAt),
        }
      }).catch(()=>{});
      await prisma.$disconnect().catch(()=>{});
    } catch {}
  }

  public async retryJob(jobId: string): Promise<QueueJob<QueueablePayload> | null> {
    await this.hydrateIfNeeded();
    // Find in DLQ or queue
    let job = this.queue.find(j => j.id === jobId) || this.dlq.find(j => j.id === jobId) || null;
    let dbRow: any = null;
    try {
      const prisma = getPrisma();
      dbRow = await prisma.queueJob.findUnique({ where: { id: jobId } });
      if (dbRow) job = this.mapDbRow(dbRow);
      await prisma.$disconnect().catch(()=>{});
    } catch {}
    if (!job && !dbRow) return null;
    // Reset for retry
    job!.attempts = 0;
    job!.status = 'QUEUED';
    job!.lastError = undefined;
    job!.nextAttemptAt = new Date().toISOString();
    job!.updatedAt = new Date().toISOString();
    // Remove from DLQ, add to queue
    this.dlq = this.dlq.filter(j => j.id !== jobId);
    if (!this.queue.find(j => j.id === jobId)) this.queue.push(job!);
    try {
      const prisma = getPrisma();
      await prisma.queueJob.update({
        where: { id: jobId },
        data: { status: 'QUEUED', attempts: 0, lastError: null, nextAttemptAt: new Date(job!.nextAttemptAt) }
      }).catch(()=>{});
      await prisma.$disconnect().catch(()=>{});
    } catch {}
    return job!;
  }

  /**
   * Clears every queued / failed / processing job for one invoice before a
   * fresh retry is added. Retries should replace the previous attempt, not pile
   * up beside it in the queue and the DLQ.
   */
  public async clearInvoiceJobs(invoiceId: string): Promise<string[]> {
    await this.hydrateIfNeeded();
    const stale = [...this.queue, ...this.dlq].filter(
      (j) => (j.data as any).dbInvoiceId === invoiceId,
    );
    const ids = stale.map((j) => j.id);

    this.queue = this.queue.filter((j) => (j.data as any).dbInvoiceId !== invoiceId);
    this.dlq = this.dlq.filter((j) => (j.data as any).dbInvoiceId !== invoiceId);

    for (const id of ids) {
      try {
        const q = await initBullMq();
        if (q) await q.remove(id).catch(() => {});
      } catch {}
    }

    try {
      const prisma = getPrisma();
      await prisma.queueJob.updateMany({
        where: {
          payload: { contains: invoiceId },
          status: { in: ['QUEUED', 'PROCESSING', 'DLQ', 'FAILED'] },
        },
        data: {
          status: 'COMPLETED',
          lastError: 'Superseded by a newer retry',
          updatedAt: new Date(),
        },
      }).catch(() => {});
      await prisma.$disconnect().catch(() => {});
    } catch {}

    return ids;
  }

  public async requeueInvoice(invoiceId: string, tenantId: string): Promise<QueueJob<QueueablePayload> | null> {
    // Find existing queue job by payload containing invoiceId
    await this.hydrateIfNeeded();
    let job = this.queue.find(j => (j.data as any).dbInvoiceId === invoiceId) || this.dlq.find(j => (j.data as any).dbInvoiceId === invoiceId) || null;
    if (job) {
      return this.retryJob(job.id);
    }
    // No existing job — caller should create new via add()
    return null;
  }

  public getQueueStats() {
    return {
      queued: this.queue.filter(j => j.status === 'QUEUED').length,
      processing: this.queue.filter(j => j.status === 'PROCESSING').length,
      completed: this.queue.filter(j => j.status === 'COMPLETED').length,
      failedInDLQ: this.dlq.length,
      engine: bullMqEnabled ? 'bullmq+redis' as const : 'db-memory' as const,
      bullMqReady: bullMqEnabled,
    };
  }

  public isBullMqEnabled(): boolean { return bullMqEnabled; }
  public getBullMqQueue(): any { return bullMqQueue; }

  // A job is marked PROCESSING before the gateway call, then COMPLETED/DLQ
  // after. If the process dies mid-call (crash, redeploy, or a forced
  // restart during local dev) nothing else ever revisits it — recoverOrphans
  // only catches invoices with NO queue entry at all, so an already-PROCESSING
  // job looks "handled" forever. This reclaims any PROCESSING job that's been
  // stuck longer than the threshold: back to QUEUED if it still has retries
  // left, straight to DLQ if it doesn't (matches the normal max-retries path
  // instead of retrying indefinitely). Single-instance assumption — there's
  // no distributed lock, so this isn't safe to run against a job another
  // instance is genuinely still mid-call on within the same window.
  public async recoverStaleProcessingJobs(staleThresholdMs = 120000): Promise<number> {
    await this.hydrateIfNeeded();
    const cutoff = Date.now() - staleThresholdMs;
    const stale = this.queue.filter(
      (j) => j.status === 'PROCESSING' && new Date(j.updatedAt).getTime() < cutoff
    );
    for (const job of stale) {
      if (job.attempts >= job.maxRetries) {
        await this.moveToDLQ(
          job,
          `Abandoned mid-processing after ${job.attempts} attempt(s) — the worker process likely restarted before this job finished. Moved to DLQ instead of retrying indefinitely.`
        );
      } else {
        job.status = 'QUEUED';
        job.updatedAt = new Date().toISOString();
        job.nextAttemptAt = new Date().toISOString();
        await this.updateJob(job);
      }
    }
    if (stale.length > 0) {
      console.warn(`[Queue] Recovered ${stale.length} stale PROCESSING job(s) abandoned by a dead/restarted worker`);
    }
    return stale.length;
  }

  // Re-hydrate + recover orphaned PENDING_NRS_STAMP invoices that have no queue entry
  public async recoverOrphans(): Promise<number> {
    await this.hydrateIfNeeded();
    try {
      const prisma = getPrisma();
      const orphans = await prisma.invoice.findMany({
        where: { status: 'PENDING_NRS_STAMP' },
        include: { lineItems: true },
        take: 100,
        orderBy: { createdAt: 'asc' },
      });
      // Maps Invoice.sourceErp (qbo/odoo) to TenantErp.platformType so a
      // per-connection autoEnqueue preference can be looked up below.
      const SOURCE_ERP_TO_PLATFORM_TYPE: Record<string, string> = {
        qbo: 'QuickBooks Online',
        odoo: 'Odoo ERP',
      };
      let recovered = 0;
      for (const inv of orphans) {
        const alreadyQueued = this.queue.some(j => (j.data as any).dbInvoiceId === inv.id);
        if (alreadyQueued) continue;
        // Skip very recent invoices (<5s) to avoid double-enqueue on normal flow (reduced from 30s)
        if (Date.now() - new Date(inv.createdAt).getTime() < 5000) continue;
        // Don't auto-recover invoices deliberately parked in the preview inbox
        // (TenantErp.autoEnqueueQbo === false) — those are indistinguishable
        // from a genuine orphan by status alone, but recovering them would
        // silently bypass the operator-approval gate qboService/odooService
        // document. Only an ERP connection with autoEnqueue ON (or an invoice
        // with no tracked connection at all, e.g. direct-API ingestion) is a
        // genuine orphan worth recovering.
        const platformType = SOURCE_ERP_TO_PLATFORM_TYPE[(inv as any).sourceErp || ''];
        if (platformType) {
          const erpRow = await prisma.tenantErp.findFirst({
            where: { tenantId: inv.tenantId, platformType },
            select: { autoEnqueueQbo: true },
          });
          if (erpRow && erpRow.autoEnqueueQbo === false) continue;
        }
        const payload: any = {
          tenantId: inv.tenantId,
          clientInvoiceNumber: inv.clientInvoiceId,
          documentNumber: inv.documentNumber || undefined,
          invoiceType: inv.invoiceType as any,
          invoiceKind: inv.invoiceKind as any,
          issueDate: inv.issueDate.toISOString().substring(0,10),
          customerCode: inv.customerCode,
          customerName: inv.customerName,
          customerTin: inv.customerTin || undefined,
          lineItems: inv.lineItems.map((li: any) => ({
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
          dbInvoiceId: inv.id,
        };
        await this.add('signInvoice', payload, { idempotencyKey: `${inv.tenantId}:${inv.clientInvoiceId}` });
        recovered++;
      }
      await prisma.$disconnect().catch(()=>{});
      return recovered;
    } catch (e) {
      console.warn('[Queue] Orphan recovery failed:', (e as any)?.message);
      return 0;
    }
  }
}

export const invoiceQueue = new InvoiceQueueManager();
