import { describe, it, expect } from 'vitest';
import { invoiceIngestionSchema } from '../../schemas/invoice.schema';

describe('invoiceIngestionSchema — ERP-sourced gateway', () => {
  const base = {
    tenantId: 'tenant_qbo_smb',
    clientInvoiceNumber: 'INV123',
    issueDate: '2026-09-10',
    customerName: 'Acme',
    customerCode: 'CUST20',
    customerTin: '12345678901234',
    sourceErp: 'qbo',
    lineItems: [{ itemCode: 'SKU1', description: 'Gardening', quantity: 1, unitPrice: 100, hsOrServiceCode: '8130', vatRate: 7.5 }],
  };

  it('accepts qbo-sourced invoice with bare 8130', () => {
    expect(() => invoiceIngestionSchema.parse(base)).not.toThrow();
  });

  it('B2B without TIN downgrades to B2C and strips tin', () => {
    const parsed: any = invoiceIngestionSchema.parse({ ...base, customerTin: '' });
    expect(parsed.invoiceKind).toBe('B2C');
    expect(parsed.customerTin).toBeUndefined();
  });

  it('keeps ERP invoice numbers whose CittaEFS form is A-Z/0-9', () => {
    // Odoo and QBO credit-memo numbers; cittaEfsClient sends INV202600017 / CM1041.
    for (const n of ['INV/2026/00017', 'CM-1041', 'inv-123']) {
      expect(invoiceIngestionSchema.parse({ ...base, clientInvoiceNumber: n }).clientInvoiceNumber).toBe(n);
    }
  });

  it('rejects an invoice number with nothing CittaEFS can use', () => {
    expect(() => invoiceIngestionSchema.parse({ ...base, clientInvoiceNumber: '/' })).toThrow();
    expect(() => invoiceIngestionSchema.parse({ ...base, clientInvoiceNumber: '---' })).toThrow();
  });

  it('computes taxable/vat/total with headerDiscount', () => {
    const parsed: any = invoiceIngestionSchema.parse({ ...base, headerDiscount: 10 });
    expect(parsed.subtotal).toBeDefined();
    expect(parsed.grandTotal).toBeLessThan(parsed.subtotal + parsed.totalVat + 0.01);
  });

  it('channel scoping lives at the route layer — schema strips unknown sourceErp', () => {
    const parsed: any = invoiceIngestionSchema.parse({ ...base, sourceErp: 'excel' as any });
    expect(parsed.sourceErp).toBeUndefined();
  });
});
