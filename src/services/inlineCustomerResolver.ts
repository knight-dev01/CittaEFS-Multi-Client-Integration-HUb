import { buildInlineCustomer, type CustomerDetails, type InlineCustomer } from "../lib/inlineCustomer";

export interface InlineCustomerSubject {
  tenantId: string;
  customerCode: string;
  customerName: string;
  customerTin?: string | null;
}

export interface InlineCustomerSource {
  sourceErp: string | null;
  customerTin: string | null;
  qboInvoiceId: string | null;
  invoiceType: string;
}

/**
 * CittaEFS's inline customer for an unregistered B2B buyer, from the source
 * ERP's live customer record. `missing` lists details to fill in in the ERP;
 * neither field set means the source has no customer reader (registration
 * hold applies). A failed ERP read throws, so the caller can retry later.
 *
 * Shared by the invoice worker (at send time) and the correction recheck
 * (to notice that missing details have since been filled in).
 */
export async function resolveInlineCustomer(
  subject: InlineCustomerSubject,
  invoice: InlineCustomerSource,
): Promise<{ customer?: InlineCustomer; missing?: string[] }> {
  let details: CustomerDetails;
  try {
    if (invoice.sourceErp === "qbo") {
      const { fetchQboCustomerDetails, qboEntityForInvoiceType } = await import("./qboService");
      details = await fetchQboCustomerDetails(subject.tenantId, subject.customerCode, invoice.qboInvoiceId, qboEntityForInvoiceType(invoice.invoiceType));
    } else if (invoice.sourceErp === "odoo") {
      const { fetchOdooCustomerDetails } = await import("./odooService");
      details = await fetchOdooCustomerDetails(subject.tenantId, subject.customerCode);
    } else {
      return {};
    }
  } catch (e: any) {
    throw new Error(`Could not read customer details from ${invoice.sourceErp === "qbo" ? "QuickBooks" : "Odoo"}: ${e?.message || e}`);
  }
  const { customer, missing } = buildInlineCustomer({
    ...details,
    name: details.name || subject.customerName,
    tin: invoice.customerTin || subject.customerTin,
  });
  return customer ? { customer } : { missing };
}
