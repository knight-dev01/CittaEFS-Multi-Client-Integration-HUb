import { createHash } from 'node:crypto';
import { prisma } from './prisma';

/** Every outbound outlet that can repeat when a job is retried. */
export type WritebackOutlet =
  | 'QBO_STATUS'
  | 'QBO_IRN'
  | 'QBO_PROBLEM'
  | 'ODOO_IRN'
  | 'ODOO_PROBLEM'
  | 'ODOO_STATUS'
  | 'MERCHANT_WEBHOOK'
  | 'EMAIL_ERROR'
  | 'EMAIL_APPROVAL';

export function writebackPayloadKey(payload: string): string {
  return createHash('sha256').update(payload).digest('hex').slice(0, 32);
}

/**
 * Reserve one delivery. Returns false when this exact payload has already been
 * sent. Fails open when the ledger is unavailable: a lost dedupe row is safer
 * than a lost writeback.
 */
export async function claimWriteback(
  tenantId: string,
  scopeKey: string,
  outlet: WritebackOutlet,
  payload: string,
): Promise<boolean> {
  const payloadKey = writebackPayloadKey(payload);
  try {
    await prisma.writebackDelivery.create({
      data: { tenantId, scopeKey, outlet, payloadKey },
    });
    return true;
  } catch (e: any) {
    if (e?.code === 'P2002') return false;
    console.warn(`[Writeback] Dedupe ledger unavailable for ${outlet} (${scopeKey}): ${e?.message || e}`);
    return true;
  }
}

/** Release a reservation when the outbound call failed, so a retry can send it. */
export async function releaseWriteback(
  tenantId: string,
  scopeKey: string,
  outlet: WritebackOutlet,
  payload: string,
): Promise<void> {
  try {
    await prisma.writebackDelivery.deleteMany({
      where: {
        tenantId,
        scopeKey,
        outlet,
        payloadKey: writebackPayloadKey(payload),
      },
    });
  } catch (e: any) {
    console.warn(`[Writeback] Could not release ${outlet} reservation (${scopeKey}): ${e?.message || e}`);
  }
}
