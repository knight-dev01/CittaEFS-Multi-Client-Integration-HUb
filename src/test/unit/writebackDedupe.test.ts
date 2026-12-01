import { describe, it, expect, vi, beforeEach } from 'vitest';

const { create, deleteMany } = vi.hoisted(() => ({
  create: vi.fn(),
  deleteMany: vi.fn(),
}));

vi.mock('../../lib/prisma', () => ({
  prisma: { writebackDelivery: { create, deleteMany } },
}));

import { claimWriteback, releaseWriteback, writebackPayloadKey } from '../../lib/writebackDedupe';

beforeEach(() => {
  create.mockReset();
  deleteMany.mockReset();
});

describe('writeback delivery ledger', () => {
  it('claims a new delivery with a stable payload key', async () => {
    create.mockResolvedValue({ id: 'delivery-1' });

    const claimed = await claimWriteback('tenant-1', 'invoice-1040', 'QBO_STATUS', 'Pending - sending to NRS');

    expect(claimed).toBe(true);
    expect(create).toHaveBeenCalledWith({
      data: {
        tenantId: 'tenant-1',
        scopeKey: 'invoice-1040',
        outlet: 'QBO_STATUS',
        payloadKey: writebackPayloadKey('Pending - sending to NRS'),
      },
    });
  });

  it('refuses a repeat of the same delivery and releases a failed one', async () => {
    create.mockRejectedValueOnce({ code: 'P2002' });

    expect(await claimWriteback('tenant-1', 'invoice-1040', 'QBO_PROBLEM', 'bad TIN')).toBe(false);

    await releaseWriteback('tenant-1', 'invoice-1040', 'QBO_PROBLEM', 'bad TIN');
    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        tenantId: 'tenant-1',
        scopeKey: 'invoice-1040',
        outlet: 'QBO_PROBLEM',
        payloadKey: writebackPayloadKey('bad TIN'),
      },
    });
  });

  it('fails open when the ledger itself is unavailable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    create.mockRejectedValueOnce(new Error('ledger down'));

    expect(await claimWriteback('tenant-1', 'invoice-1040', 'ODOO_IRN', 'IRN-1')).toBe(true);
    expect(warn).toHaveBeenCalled();

    warn.mockRestore();
  });
});
