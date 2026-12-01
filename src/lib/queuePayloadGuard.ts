import { prisma } from "./prisma";

/** "clientInvoiceNumber: Invoice Number must ..." instead of a raw Zod JSON dump. */
export function describePayloadError(e: any): string {
  const issues = Array.isArray(e?.issues) ? e.issues : null;
  if (!issues?.length) return e?.message || String(e);
  return issues.map((i: any) => `${(i.path || []).join(".") || "invoice"}: ${i.message}`).join("; ");
}

/**
 * Builds the CittaEFS queue payload for an ERP invoice before the invoice row
 * is saved. A payload that cannot be built must not leave a saved-but-unsent
 * row behind (every later sync would skip it as "already exists"); it is
 * recorded as a validation error the operator and the ERP can see, and thrown.
 */
export async function buildQueuePayloadOrRecord<T>(
  tenantId: string,
  clientInvoiceId: string,
  sourceErp: "qbo" | "odoo",
  rawPayload: unknown,
  build: () => T,
): Promise<T> {
  try {
    return build();
  } catch (e: any) {
    const message = `Invoice ${clientInvoiceId} cannot be sent to CittaEFS: ${describePayloadError(e)}`;
    await prisma.validationError.create({
      data: {
        tenantId,
        clientInvoiceNumber: clientInvoiceId,
        errorCategory: "INVALID_PAYLOAD",
        fieldAffected: (Array.isArray(e?.issues) ? e.issues.map((i: any) => (i.path || []).join(".")).join(", ") : "payload").slice(0, 250) || "payload",
        errorMessage: message.slice(0, 4000),
        rawPayloadSample: JSON.stringify(rawPayload ?? null).slice(0, 2000),
        sourceErp,
        status: "OPEN",
      },
    }).catch(() => {});
    throw new Error(message);
  }
}
