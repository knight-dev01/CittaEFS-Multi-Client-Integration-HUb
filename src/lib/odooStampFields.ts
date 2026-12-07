/**
 * Finds a client's own IRN / QR fields on Odoo invoices (account.move), so the
 * stamp lands on the invoice itself and can be printed on the invoice PDF,
 * not only in the chatter. Odoo has no standard IRN field, so these are custom
 * fields (e.g. made in Studio: x_studio_irn, x_studio_qr_code), found by their
 * technical name or label. Pure (no I/O) so it is unit tested directly.
 */

export interface OdooFieldInfo {
  name: string;
  field_description?: string | false;
  ttype: string;
  readonly?: boolean;
}

export interface OdooStampFields {
  /** A text field that takes the IRN. */
  irn?: string;
  /** A field that takes the QR: an image/binary field gets the PNG, a text field the link. */
  qr?: { name: string; kind: "image" | "text" };
}

const IRN_NAME = /(^|[^a-z])irn([^a-z]|$)|invoice[\s_]*reference[\s_]*number/i;
const QR_NAME = /(^|[^a-z])qr([^a-z]|$)|qr[\s_-]*code/i;
const TEXT_TYPES = new Set(["char", "text"]);
const IMAGE_TYPES = new Set(["binary", "image"]);

function label(f: OdooFieldInfo): string {
  return `${f.name} ${f.field_description || ""}`;
}

/** Only writable custom (x_) fields are ever used: standard fields are never overwritten. */
export function findOdooStampFields(fields: OdooFieldInfo[]): OdooStampFields {
  const custom = (fields || []).filter(f => f?.name?.startsWith("x_") && !f.readonly);
  const sorted = [...custom].sort((a, b) => a.name.localeCompare(b.name));
  const irn = sorted.find(f => TEXT_TYPES.has(f.ttype) && IRN_NAME.test(label(f)) && !QR_NAME.test(label(f)));
  const qrCandidates = sorted.filter(f => f !== irn && QR_NAME.test(label(f)));
  const qrImage = qrCandidates.find(f => IMAGE_TYPES.has(f.ttype));
  const qrText = qrCandidates.find(f => TEXT_TYPES.has(f.ttype));
  return {
    irn: irn?.name,
    qr: qrImage ? { name: qrImage.name, kind: "image" } : qrText ? { name: qrText.name, kind: "text" } : undefined,
  };
}

/** The account.move values to write: only fields that exist and have a real value. */
export function odooStampValues(
  fields: OdooStampFields,
  stamp: { irn: string; qrPngBase64: string | null; qrLink: string | null },
): Record<string, string> {
  const values: Record<string, string> = {};
  if (fields.irn) values[fields.irn] = stamp.irn;
  if (fields.qr?.kind === "image" && stamp.qrPngBase64) values[fields.qr.name] = stamp.qrPngBase64;
  if (fields.qr?.kind === "text" && stamp.qrLink) values[fields.qr.name] = stamp.qrLink;
  return values;
}
