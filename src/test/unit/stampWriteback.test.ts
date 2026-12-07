import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const db = vi.hoisted(() => ({
  integration: { findFirst: vi.fn(), update: vi.fn() },
  tenant: { findUnique: vi.fn() },
  invoice: { findFirst: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) },
}));
const ledger = vi.hoisted(() => ({ claimWriteback: vi.fn(), releaseWriteback: vi.fn() }));

vi.mock('@prisma/client', () => ({ PrismaClient: vi.fn(() => db) }));
vi.mock('../../config/dbConfig', () => ({ getDatabaseUrl: () => 'postgresql://u:p@localhost:5432/x' }));
vi.mock('../../config/encryption', () => ({ unpackAndDecryptString: () => 'key', packEncryptedString: (v: string) => v }));
vi.mock('../../queues/invoiceQueue', () => ({ invoiceQueue: { add: vi.fn() } }));
vi.mock('../../lib/writebackDedupe', () => ledger);

import { writebackToOdoo } from '../../services/odooService';
import { findOdooStampFields, odooStampValues } from '../../lib/odooStampFields';
import { withQboStampNote, QBO_QR_PENDING_LINE } from '../../lib/qboCustomFields';
import { realQrCode } from '../../lib/efsArchive';
import { retryStuckStampWritebacks } from '../../crons/reconciliation';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

function rpcServer(fields: any[] = []) {
  const calls: any[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
    const { params } = JSON.parse(init.body);
    const [, , , model, method, args, kw] = params.args;
    calls.push({ model, method, args, kw });
    let result: any = 1;
    if (model === 'ir.model.fields') result = fields;
    if (model === 'ir.attachment' && method === 'create') result = 77;
    if (model === 'account.move' && method === 'read') result = [{}];
    if (model === 'res.users') result = [];
    return { ok: true, json: async () => ({ result }) };
  }));
  return calls;
}

beforeEach(() => {
  vi.clearAllMocks();
  db.integration.findFirst.mockResolvedValue({ id: 'i1', companyId: 'db', accessToken: 'x' });
  db.tenant.findUnique.mockResolvedValue({ erpConfig: JSON.stringify({ odooUrl: 'https://odoo.test', odooUsername: 'u', odooUid: 2, odooDatabase: 'db' }) });
  db.invoice.findFirst.mockResolvedValue({ id: 'hub-1', clientInvoiceId: 'INV/1', odooInvoiceId: '42' });
});
afterEach(() => vi.unstubAllGlobals());

describe('findOdooStampFields', () => {
  it('uses only writable custom fields, preferring an image field for the QR', () => {
    const fields = findOdooStampFields([
      { name: 'ref', field_description: 'IRN', ttype: 'char' },
      { name: 'x_studio_irn', field_description: 'IRN', ttype: 'char' },
      { name: 'x_studio_qr_link', field_description: 'QR link', ttype: 'char' },
      { name: 'x_studio_qr_code', field_description: 'QR Code', ttype: 'binary' },
      { name: 'x_irn_locked', field_description: 'IRN', ttype: 'char', readonly: true },
    ]);
    expect(fields).toEqual({ irn: 'x_studio_irn', qr: { name: 'x_studio_qr_code', kind: 'image' } });
  });

  it('ignores names that only contain the letters', () => {
    expect(findOdooStampFields([{ name: 'x_firnance', field_description: 'Firnance', ttype: 'char' }])).toEqual({ irn: undefined, qr: undefined });
  });

  it('writes nothing it does not have: no QR value while CittaEFS has sent none', () => {
    const values = odooStampValues({ irn: 'x_irn', qr: { name: 'x_qr', kind: 'image' } }, { irn: 'IRN-1', qrPngBase64: null, qrLink: null });
    expect(values).toEqual({ x_irn: 'IRN-1' });
  });
});

describe('withQboStampNote', () => {
  it('adds the stamp once and keeps the existing memo', () => {
    const note = withQboStampNote('Deliver Friday', 'IRN-1', 'QR code: https://hub/qr/a');
    expect(note).toBe('Deliver Friday\nCittaEFS e-invoice stamped - IRN: IRN-1\nQR code: https://hub/qr/a');
    expect(withQboStampNote(note, 'IRN-1', 'QR code: https://hub/qr/a')).toBe(note);
  });

  it('replaces the "not yet received" line when the QR arrives later', () => {
    const first = withQboStampNote('', 'IRN-1', QBO_QR_PENDING_LINE);
    const later = withQboStampNote(first, 'IRN-1', 'QR code: https://hub/qr/a');
    expect(later).toBe('CittaEFS e-invoice stamped - IRN: IRN-1\nQR code: https://hub/qr/a');
  });
});

describe('realQrCode', () => {
  it('drops the invented verify link stored on older rows', () => {
    expect(realQrCode('https://nrs.portal.gov/verify?irn=IRN-1')).toBe('');
    expect(realQrCode(null)).toBe('');
    expect(realQrCode(PNG)).toBe(PNG);
  });
});

describe('writebackToOdoo', () => {
  it('attaches the QR, posts the stamp and fills the invoice IRN / QR fields', async () => {
    ledger.claimWriteback.mockResolvedValue(true);
    const calls = rpcServer([
      { name: 'x_studio_irn', field_description: 'IRN', ttype: 'char' },
      { name: 'x_studio_qr_code', field_description: 'QR Code', ttype: 'binary' },
    ]);
    await writebackToOdoo('t1', 'INV/1', 'IRN-1', PNG);
    const attach = calls.find(c => c.model === 'ir.attachment' && c.method === 'create');
    expect(attach.args[0]).toMatchObject({ res_model: 'account.move', res_id: 42, datas: 'iVBORw0KGgo=' });
    const post = calls.find(c => c.method === 'message_post');
    expect(post.kw.attachment_ids).toEqual([77]);
    const write = calls.find(c => c.model === 'account.move' && c.method === 'write');
    expect(write.args).toEqual([[42], { x_studio_irn: 'IRN-1', x_studio_qr_code: 'iVBORw0KGgo=' }]);
  });

  it('creates nothing in Odoo for a stamp already delivered, and records it as synced', async () => {
    ledger.claimWriteback.mockResolvedValue(false);
    const calls = rpcServer();
    const res = await writebackToOdoo('t1', 'INV/1', 'IRN-1', PNG);
    expect(res.skipped).toBe(true);
    expect(calls).toHaveLength(0);
    expect(db.invoice.updateMany).toHaveBeenCalledWith({ where: { tenantId: 't1', clientInvoiceId: 'INV/1' }, data: { ledgerWritebackStatus: 'SYNCED' } });
  });

  it('says the QR is not yet received instead of linking to nothing', async () => {
    ledger.claimWriteback.mockResolvedValue(true);
    const calls = rpcServer();
    await writebackToOdoo('t1', 'INV/1', 'IRN-1', '');
    const post = calls.find(c => c.method === 'message_post');
    expect(post.kw.body).toContain('QR code: not yet received from CittaEFS.');
    expect(post.kw.body).not.toContain('href=""');
    expect(calls.some(c => c.model === 'ir.attachment')).toBe(false);
  });
});

describe('retryStuckStampWritebacks', () => {
  it('writes stuck stamps back again, without the invented QR, and spaces out failures', async () => {
    const executeClientLedgerWriteback = vi.fn()
      .mockResolvedValueOnce({ synced: true })
      .mockResolvedValueOnce({ synced: false });
    vi.doMock('../../services/cittaEfsClient', () => ({ cittaEfsClient: { executeClientLedgerWriteback } }));
    const prisma: any = {
      invoice: {
        findMany: vi.fn(async () => [
          { id: 'a', tenantId: 't1', clientInvoiceId: 'INV-1', irn: 'IRN-1', qrCodeUrl: 'https://nrs.portal.gov/verify?irn=IRN-1' },
          { id: 'b', tenantId: 't1', clientInvoiceId: 'INV-2', irn: 'IRN-2', qrCodeUrl: PNG },
        ]),
        update: vi.fn(async () => ({})),
      },
    };
    expect(await retryStuckStampWritebacks(prisma)).toBe(2);
    const where = prisma.invoice.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ status: 'APPROVED', ledgerWritebackStatus: { in: ['PENDING', 'FAILED'] }, tenant: { cittaWritebackTarget: { not: 'CITTAEFS' } } });
    expect(executeClientLedgerWriteback).toHaveBeenNthCalledWith(1, 't1', 'INV-1', 'IRN-1', '');
    expect(executeClientLedgerWriteback).toHaveBeenNthCalledWith(2, 't1', 'INV-2', 'IRN-2', PNG);
    expect(prisma.invoice.update).toHaveBeenCalledTimes(1);
    expect(prisma.invoice.update).toHaveBeenCalledWith({ where: { id: 'b' }, data: { ledgerWritebackStatus: 'FAILED' } });
  });
});
