import crypto from "crypto";
import { qrLinkFor } from "../lib/qrLink";
import { findOdooStampFields, odooStampValues } from "../lib/odooStampFields";
import { PrismaClient } from "@prisma/client";
import { getDatabaseUrl } from "../config/dbConfig";
import {
  unpackAndDecryptString,
  packEncryptedString,
} from "../config/encryption";
import { OdooAdapter } from "../adapters/connectorAdapters";
import { invoiceQueue } from "../queues/invoiceQueue";
import { invoiceIngestionSchema } from "../schemas/invoice.schema";
import { isValidCittaCode, getCittaCodeType, normalizeCittaCode } from "../data/referenceData";
import { findRememberedCode } from "../lib/codeMemory";
import { claimWriteback, releaseWriteback } from "../lib/writebackDedupe";
import { buildQueuePayloadOrRecord } from "../lib/queuePayloadGuard";
import { isAwaitingCorrection, recheckRejectedInvoice } from "./invoiceCorrection";

const prisma = new PrismaClient({
  datasources: { db: { url: getDatabaseUrl() } },
});
const odooAdapter = new OdooAdapter();

const SOURCE_SYSTEM = "ODOO";

// Odoo API keys are static (no OAuth expiry) — Integration.accessTokenExpiresAt
// is a non-nullable DateTime column shared with QBO's refresh-token logic, so
// we park a far-future sentinel here instead of overloading the schema.
const STATIC_KEY_SENTINEL_EXPIRY = new Date("2099-12-31T00:00:00Z");
const INERT_REFRESH_TOKEN_MARKER = "odoo-static-api-key-no-refresh-token";

export interface OdooCredentials {
  url: string;
  database: string;
  username: string;
  apiKey: string;
  uid: number;
}

interface OdooErpConfig {
  odooUrl?: string;
  odooDatabase?: string;
  odooUsername?: string;
  odooUid?: number;
  [key: string]: any;
}

function readTenantErpConfig(erpConfigJson: string | null | undefined): OdooErpConfig {
  if (!erpConfigJson) return {};
  try {
    return JSON.parse(erpConfigJson) || {};
  } catch {
    return {};
  }
}

async function updateTenantOdooConfig(tenantId: string, patch: OdooErpConfig): Promise<void> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { erpConfig: true } });
  const existing = readTenantErpConfig(tenant?.erpConfig);
  const merged = { ...existing, ...patch };
  await prisma.tenant.update({ where: { id: tenantId }, data: { erpConfig: JSON.stringify(merged) } });
}

/**
 * Generic Odoo JSON-RPC caller. Every call is stateless — database, uid, and
 * api key are passed on every request rather than relying on a session cookie.
 */
export async function callOdoo(url: string, service: string, method: string, args: any[]): Promise<any> {
  const rpcUrl = `${url.replace(/\/$/, "")}/jsonrpc`;
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "call",
      params: { service, method, args },
      id: Date.now(),
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Odoo JSON-RPC call failed (${response.status}): ${errText}`);
  }

  const data = (await response.json()) as any;
  if (data.error) {
    const message = data.error?.data?.message || data.error?.message || "Unknown Odoo RPC error";
    throw new Error(`Odoo RPC error: ${message}`);
  }
  return data.result;
}

/**
 * Authenticates against Odoo's common service to obtain a uid. Used both at
 * connect-time (to validate credentials) and whenever a caller needs a fresh uid.
 */
export async function authenticateOdoo(
  url: string,
  database: string,
  username: string,
  apiKey: string,
): Promise<number> {
  const uid = await callOdoo(url, "common", "authenticate", [database, username, apiKey, {}]);
  if (!uid || typeof uid !== "number") {
    throw new Error("Odoo authentication failed — check URL, database name, username, and API key.");
  }
  return uid;
}

/**
 * Connects a tenant to an Odoo instance: validates credentials via authenticateOdoo,
 * then persists the encrypted API key on the Integration row and the non-secret
 * connection details (url, database, username, uid) on Tenant.erpConfig.
 */
export async function connectOdoo(
  tenantId: string,
  params: { odooUrl: string; odooDatabase: string; odooUsername: string; odooApiKey: string },
): Promise<{ connected: boolean; uid: number }> {
  const { odooUrl, odooDatabase, odooUsername, odooApiKey } = params;
  const normalizedUrl = odooUrl.replace(/\/$/, "");
  const uid = await authenticateOdoo(normalizedUrl, odooDatabase, odooUsername, odooApiKey);

  const encryptedApiKey = packEncryptedString(odooApiKey);
  const encryptedRefreshMarker = packEncryptedString(INERT_REFRESH_TOKEN_MARKER);

  await prisma.integration.upsert({
    where: { tenantId_sourceSystem: { tenantId, sourceSystem: SOURCE_SYSTEM } },
    create: {
      tenantId,
      sourceSystem: SOURCE_SYSTEM,
      accessToken: encryptedApiKey,
      refreshToken: encryptedRefreshMarker,
      companyId: odooDatabase,
      accessTokenExpiresAt: STATIC_KEY_SENTINEL_EXPIRY,
      status: "CONNECTED",
    },
    update: {
      accessToken: encryptedApiKey,
      refreshToken: encryptedRefreshMarker,
      companyId: odooDatabase,
      accessTokenExpiresAt: STATIC_KEY_SENTINEL_EXPIRY,
      status: "CONNECTED",
    },
  });

  await updateTenantOdooConfig(tenantId, {
    odooUrl: normalizedUrl,
    odooDatabase,
    odooUsername,
    odooUid: uid,
  });

  return { connected: true, uid };
}

/**
 * Loads and decrypts a tenant's Odoo connection details. No refresh logic is
 * needed (unlike QBO) since Odoo API keys are static.
 */
export async function getValidOdooCredentials(tenantId: string): Promise<OdooCredentials> {
  const integration = await prisma.integration.findFirst({
    where: { tenantId, sourceSystem: SOURCE_SYSTEM },
  });
  if (!integration) {
    throw new Error(`No Odoo integration found for tenant ${tenantId}`);
  }

  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { erpConfig: true } });
  const cfg = readTenantErpConfig(tenant?.erpConfig);
  if (!cfg.odooUrl || !cfg.odooUsername || cfg.odooUid === undefined) {
    await prisma.integration.update({ where: { id: integration.id }, data: { status: "DISCONNECTED" } }).catch(() => {});
    throw new Error("Odoo connection needs reauthorization — missing connection details. Please reconnect Odoo.");
  }

  let apiKey = "";
  try {
    apiKey = unpackAndDecryptString(integration.accessToken);
  } catch (e: any) {
    await prisma.integration.update({ where: { id: integration.id }, data: { status: "DISCONNECTED" } }).catch(() => {});
    throw new Error(`Failed to decrypt Odoo API key: ${e.message}`);
  }

  return {
    url: cfg.odooUrl,
    database: cfg.odooDatabase || integration.companyId,
    username: cfg.odooUsername,
    apiKey,
    uid: cfg.odooUid,
  };
}

/**
 * Fetches basic company info for a tenant's connected Odoo instance — a
 * lightweight, real connectivity check used by "Test Connection" actions in the UI.
 */
export async function fetchOdooCompanyInfo(tenantId: string): Promise<any> {
  const creds = await getValidOdooCredentials(tenantId);
  const companyIds = await callOdoo(creds.url, "object", "execute_kw", [
    creds.database, creds.uid, creds.apiKey,
    "res.company", "search_read",
    [[]],
    { fields: ["name", "currency_id", "email"], limit: 1 },
  ]);
  return companyIds?.[0] || null;
}

/**
 * Batched line-item fetch for a set of account.move ids. Odoo's search_read
 * does not support nested fields, so line items always require a separate call.
 */
async function fetchOdooInvoiceLines(creds: OdooCredentials, invoiceIds: number[]): Promise<Record<number, any[]>> {
  if (!invoiceIds.length) return {};
  // Real billable lines are display_type=False/null on Odoo <=15, and display_type='product'
  // from Odoo 16+ (where display_type also gained 'tax'/'rounding'/'payment_term'/'cogs'/
  // 'discount'/'epd' values for non-product technical lines, alongside the older
  // 'line_section'/'line_note' layout markers) — match both so real product/service lines
  // are found across versions without also pulling in tax/rounding/section/note rows.
  const lines = await callOdoo(creds.url, "object", "execute_kw", [
    creds.database, creds.uid, creds.apiKey,
    "account.move.line", "search_read",
    [[["move_id", "in", invoiceIds], ["display_type", "in", [false, "product"]]]],
    { fields: ["move_id", "product_id", "name", "quantity", "price_unit", "price_subtotal", "price_total"] },
  ]);
  const byInvoice: Record<number, any[]> = {};
  for (const line of lines || []) {
    const moveId = Array.isArray(line.move_id) ? line.move_id[0] : line.move_id;
    if (!byInvoice[moveId]) byInvoice[moveId] = [];
    byInvoice[moveId].push(line);
  }
  return byInvoice;
}

/**
 * The buyer's live details from Odoo (res.partner), for CittaEFS's inline
 * customer. customerCode is the hub's "CUST<partner id>". The country comes
 * from res.country's ISO code.
 */
export async function fetchOdooCustomerDetails(
  tenantId: string,
  customerCode: string,
): Promise<import("../lib/inlineCustomer").CustomerDetails> {
  const partnerId = Number(String(customerCode).replace(/^CUST/i, ""));
  if (!Number.isInteger(partnerId) || partnerId <= 0) throw new Error(`Not an Odoo customer reference: ${customerCode}`);
  const creds = await getValidOdooCredentials(tenantId);
  const [partner] = (await callOdoo(creds.url, "object", "execute_kw", [
    creds.database, creds.uid, creds.apiKey,
    "res.partner", "read",
    [[partnerId]],
    { fields: ["name", "commercial_company_name", "email", "street", "street2", "city", "zip", "country_id"] },
  ])) || [];
  if (!partner) throw new Error(`Odoo customer ${partnerId} not found`);
  let country: string | null = null;
  const countryId = Array.isArray(partner.country_id) ? partner.country_id[0] : null;
  if (countryId) {
    const [row] = (await callOdoo(creds.url, "object", "execute_kw", [
      creds.database, creds.uid, creds.apiKey,
      "res.country", "read",
      [[countryId]],
      { fields: ["code"] },
    ])) || [];
    country = row?.code || partner.country_id[1] || null;
  }
  return {
    name: partner.commercial_company_name || partner.name,
    email: partner.email,
    street: [partner.street, partner.street2].filter(Boolean).join(", "),
    city: partner.city,
    postalCode: partner.zip,
    country,
  };
}

/**
 * Batched partner tax-ID (vat) fetch for a set of res.partner ids.
 */
async function fetchOdooPartnerVat(creds: OdooCredentials, partnerIds: number[]): Promise<Record<number, string>> {
  if (!partnerIds.length) return {};
  const partners = await callOdoo(creds.url, "object", "execute_kw", [
    creds.database, creds.uid, creds.apiKey,
    "res.partner", "read",
    [partnerIds],
    { fields: ["vat"] },
  ]);
  const byPartner: Record<number, string> = {};
  for (const p of partners || []) {
    if (p.vat) byPartner[p.id] = p.vat;
  }
  return byPartner;
}

/**
 * Composes a page of raw account.move records with their line items and partner
 * VAT batch-attached (as _lines / _partnerVat) so ingestOdooInvoice can consume
 * each one exactly like a single self-contained payload, without an N+1 fetch pattern.
 */
async function composeInvoicePage(creds: OdooCredentials, moves: any[]): Promise<any[]> {
  if (!moves.length) return [];
  const invoiceIds = moves.map((m) => m.id);
  const partnerIds = Array.from(new Set(moves.map((m) => (Array.isArray(m.partner_id) ? m.partner_id[0] : null)).filter((id): id is number => id !== null)));

  const [linesByInvoice, vatByPartner] = await Promise.all([
    fetchOdooInvoiceLines(creds, invoiceIds),
    fetchOdooPartnerVat(creds, partnerIds),
  ]);

  return moves.map((move) => {
    const partnerId = Array.isArray(move.partner_id) ? move.partner_id[0] : undefined;
    return {
      ...move,
      _lines: linesByInvoice[move.id] || [],
      _partnerVat: partnerId !== undefined ? vatByPartner[partnerId] : undefined,
    };
  });
}

const POSTED_INVOICE_DOMAIN = [
  ["move_type", "in", ["out_invoice", "out_refund"]],
  ["state", "=", "posted"],
];
const INVOICE_FIELDS = ["id", "name", "invoice_date", "move_type", "partner_id", "amount_untaxed", "amount_tax", "amount_total", "currency_id", "write_date", "reversed_entry_id"];

/**
 * Fetches one page of posted invoices (offset/limit). Cursor is the next
 * offset, or null on the last page. Does not touch lastSyncAt — the shared sync
 * pipeline marks a completed run.
 */
export async function fetchOdooInvoicePage(
  tenantId: string,
  cursor: number | null,
  options?: { limit?: number; since?: Date | string | null },
): Promise<{ records: any[]; nextCursor: number | null }> {
  const creds = await getValidOdooCredentials(tenantId);
  const limit = options?.limit ?? 100;
  const offset = cursor ?? 0;

  const domain: any[] = [...POSTED_INVOICE_DOMAIN];
  if (options?.since) {
    domain.push([
      "write_date",
      ">",
      new Date(options.since).toISOString().replace("T", " ").substring(0, 19),
    ]);
  }

  let page: any[];
  try {
    page = await callOdoo(creds.url, "object", "execute_kw", [
      creds.database, creds.uid, creds.apiKey,
      "account.move", "search_read",
      [domain],
      { fields: INVOICE_FIELDS, offset, limit },
    ]);
  } catch (e: any) {
    throw new Error(`Could not reach Odoo, please try again: ${e.message}`);
  }

  const records = page?.length ? await composeInvoicePage(creds, page) : [];
  const nextCursor = (page?.length ?? 0) < limit ? null : offset + limit;

  return { records, nextCursor };
}

/**
 * Fetches all historical posted invoices from Odoo using offset/limit pagination.
 */
export async function fetchAllOdooInvoicesPaginated(tenantId: string): Promise<any[]> {
  const integration = await prisma.integration.findFirst({
    where: { tenantId, sourceSystem: SOURCE_SYSTEM },
  });
  if (!integration) throw new Error(`Integration details not found for tenant ${tenantId}`);

  const allMoves: any[] = [];
  let cursor: number | null = null;

  while (true) {
    const page = await fetchOdooInvoicePage(tenantId, cursor);
    allMoves.push(...page.records);
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }

  await prisma.integration.update({ where: { id: integration.id }, data: { lastSyncAt: new Date() } });

  return allMoves;
}

/**
 * Fetches posted invoices updated since the last sync (write_date domain filter).
 */
/**
 * Loads one posted customer invoice / credit note by its Odoo id, composed the
 * same way as the poll. Returns null when the record is not (yet) a posted
 * customer invoice, e.g. a draft or a vendor bill.
 */
export async function fetchOdooInvoiceById(tenantId: string, moveId: number): Promise<any | null> {
  const creds = await getValidOdooCredentials(tenantId);
  const moves = await callOdoo(creds.url, "object", "execute_kw", [
    creds.database, creds.uid, creds.apiKey,
    "account.move", "search_read",
    [[...POSTED_INVOICE_DOMAIN, ["id", "=", moveId]]],
    { fields: INVOICE_FIELDS, limit: 1 },
  ]);
  if (!moves?.length) return null;
  const [composed] = await composeInvoicePage(creds, moves);
  return composed || null;
}

/**
 * Odoo's "Send Webhook Notification" automation action cannot sign requests or
 * add headers, so each tenant gets a long random token that is part of the
 * webhook URL. The payload itself is never trusted: the Hub re-reads the
 * invoice from Odoo over the authenticated JSON-RPC connection.
 */
export async function getOdooWebhookToken(tenantId: string, opts: { rotate?: boolean } = {}): Promise<string> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { erpConfig: true } });
  const cfg = readTenantErpConfig(tenant?.erpConfig);
  if (cfg.odooWebhookToken && !opts.rotate) return String(cfg.odooWebhookToken);
  const token = crypto.randomBytes(24).toString("hex");
  await updateTenantOdooConfig(tenantId, { odooWebhookToken: token });
  return token;
}

export async function verifyOdooWebhookToken(tenantId: string, token: string): Promise<boolean> {
  if (!token) return false;
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { erpConfig: true } });
  const expected = readTenantErpConfig(tenant?.erpConfig).odooWebhookToken;
  if (!expected) return false;
  const a = Buffer.from(String(expected));
  const b = Buffer.from(String(token));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Odoo returns write_date as "YYYY-MM-DD HH:MM:SS" in UTC. */
export function latestOdooWriteDate(moves: Array<{ write_date?: string | false }>): Date | null {
  let newest: Date | null = null;
  for (const m of moves) {
    if (!m?.write_date) continue;
    const d = new Date(`${String(m.write_date).replace(" ", "T")}Z`);
    if (!Number.isNaN(d.getTime()) && (!newest || d > newest)) newest = d;
  }
  return newest;
}

export async function fetchOdooInvoicesSince(tenantId: string, lastSyncAt?: Date): Promise<any[]> {
  const creds = await getValidOdooCredentials(tenantId);
  const integration = await prisma.integration.findFirst({
    where: { tenantId, sourceSystem: SOURCE_SYSTEM },
  });
  if (!integration) throw new Error(`Integration details not found for tenant ${tenantId}`);

  const since = lastSyncAt || integration.lastSyncAt;
  const domain = since
    ? [...POSTED_INVOICE_DOMAIN, ["write_date", ">", new Date(since).toISOString().replace("T", " ").substring(0, 19)]]
    : POSTED_INVOICE_DOMAIN;

  let moves: any[];
  try {
    moves = await callOdoo(creds.url, "object", "execute_kw", [
      creds.database, creds.uid, creds.apiKey,
      "account.move", "search_read",
      [domain],
      { fields: INVOICE_FIELDS },
    ]);
  } catch (e: any) {
    throw new Error(`Could not reach Odoo, please try again: ${e.message}`);
  }

  const composed = await composeInvoicePage(creds, moves || []);

  // Advance the cursor with Odoo's own clock (newest write_date seen), not the
  // Hub's, so clock drift between the two servers can never skip an invoice.
  // When nothing changed the cursor stays put, which keeps each poll cheap.
  const newest = latestOdooWriteDate(moves || []);
  if (newest && (!since || newest > new Date(since))) {
    await prisma.integration.update({ where: { id: integration.id }, data: { lastSyncAt: newest } });
  } else if (!since) {
    await prisma.integration.update({ where: { id: integration.id }, data: { lastSyncAt: new Date() } });
  }

  return composed;
}

/**
 * Upserts Customer and Item master records from a validated Odoo invoice ingestion,
 * mirroring qboService's upsertQboMasterData. Existing records are left untouched.
 */
async function upsertOdooMasterData(
  tenantId: string,
  customerCode: string,
  customerName: string,
  customerTin: string | undefined,
  lineItems: Array<{
    itemCode: string;
    description: string;
    unitPrice: number;
    hsOrServiceCode: string;
    vatRate: number;
  }>,
): Promise<void> {
  const existingCustomer = await prisma.customer.findFirst({
    where: { tenantId, clientSystemCustId: customerCode },
  });
  if (!existingCustomer) {
    await prisma.customer.create({
      data: {
        tenantId,
        clientSystemCustId: customerCode,
        // No name on the ERP record: show its real customer code, not an invented label.
        companyName: customerName || customerCode,
        taxId: customerTin || null,
        taxClassification: customerTin ? "B2B" : "B2C",
        street: null,
        city: null,
      },
    });
  }
  for (const item of lineItems) {
    const existingItem = await prisma.item.findFirst({
      where: { tenantId, clientSku: item.itemCode },
    });
    if (!existingItem) {
      await prisma.item.create({
        data: {
          tenantId,
          clientSku: item.itemCode,
          name: item.description,
          description: item.description,
          hsOrServiceCode: item.hsOrServiceCode,
          categoryType: getCittaCodeType(item.hsOrServiceCode) === "SERVICE_CODE" ? "SERVICE" : "GOODS",
          isService: getCittaCodeType(item.hsOrServiceCode) === "SERVICE_CODE",
          defaultVatRate: item.vatRate,
        },
      });
    }
  }
}

/**
 * Resolves the original invoice's IRN for an Odoo refund / credit note.
 *
 * Odoo links a refund to its source move through reversed_entry_id. The source
 * invoice's CittaEFS IRN lives in the Hub, not in Odoo, so the link is resolved
 * against the Hub's own Invoice row.
 */
async function resolveOdooBillingReferenceIrns(
  tenantId: string,
  rawMove: any,
  transformed: any,
): Promise<string[] | undefined> {
  const direct = transformed.billingReferenceIrns;
  if (Array.isArray(direct) && direct.length) return direct;

  const reversed = rawMove.reversed_entry_id;
  const reversedId = Array.isArray(reversed) ? reversed[0] : reversed;
  if (!reversedId) return undefined;

  const original = await prisma.invoice.findFirst({
    where: { tenantId, odooInvoiceId: String(reversedId), irn: { not: null } },
    select: { irn: true },
  });
  return original?.irn ? [original.irn] : undefined;
}

/**
 * Ingests a composed raw Odoo invoice (account.move + _lines + _partnerVat).
 * Mirrors ingestQboInvoice's pipeline: dedup, validate, transform, HS/service-code
 * inference + validation, master-data upsert, and conditional auto-enqueue.
 */
// The webhook and the poll can see the same invoice at the same moment. Calls
// for the same Odoo invoice share one in-flight ingest instead of racing to
// create the same row.
const inFlightOdooIngests = new Map<string, Promise<any>>();

/**
 * Validates and transforms a raw Odoo move into the row and line items the hub
 * stores and sends. Shared by first ingest and the correction recheck. Throws
 * when the invoice is not sendable; with recordErrors false (recheck) no new
 * validation-error row is written, so an unchanged problem is not reported again.
 */
async function prepareOdooInvoice(
  tenantId: string,
  rawMove: any,
  opts: { clientInvoiceId: string; recordErrors: boolean },
) {
  const { clientInvoiceId } = opts;
  const recordError = (args: { data: any }) =>
    opts.recordErrors ? prisma.validationError.create(args) : Promise.resolve(null);

  const validation = odooAdapter.validate(rawMove);
  if (!validation.valid) {
    const errorMsg = validation.errors.join(" | ");
    await recordError({
      data: {
        tenantId,
        clientInvoiceNumber: clientInvoiceId,
        errorCategory: "INVALID_TIN_FORMAT",
        fieldAffected: "metadata",
        errorMessage: `Odoo validation failed: ${errorMsg}`,
        rawPayloadSample: JSON.stringify(rawMove),
        sourceErp: "odoo",
        status: "OPEN",
      },
    });
    throw new Error(`Validation failed for Odoo Invoice ${clientInvoiceId}: ${errorMsg}`);
  }

  const transformed = odooAdapter.transform(rawMove);
  const billingReferenceIrns = await resolveOdooBillingReferenceIrns(
    tenantId,
    rawMove,
    transformed,
  );

  const tenantItems = await prisma.item.findMany({ where: { tenantId } });
  const processedLineItems = transformed.lineItems.map((li: any) => {
    const mapping = tenantItems.find((m) => m.clientSku === li.clientSku);
    const mappingCode = mapping?.hsOrServiceCode;
    const mappingIsGeneric = !mappingCode || !isValidCittaCode(mappingCode);
    const erpCode = li.hsOrServiceCode ? normalizeCittaCode(li.hsOrServiceCode) : "";
    const hsOrServiceCode = !mappingIsGeneric
      ? mappingCode
      : erpCode && isValidCittaCode(erpCode)
        ? erpCode
        : findRememberedCode(tenantItems, null, li.description)?.code || li.hsOrServiceCode;
    const qty = Number(li.quantity || 1);
    const price = Number(li.unitPrice || 0);
    const taxable = li.taxableAmount !== undefined ? Number(li.taxableAmount) : qty * price;
    const vatRate = li.vatRate !== undefined ? Number(li.vatRate) : Number(mapping?.defaultVatRate || 7.5); // Nigeria STANDARD_VAT is 7.5%, not 16%
    const vatAmount = li.vatAmount !== undefined ? Number(li.vatAmount) : (taxable * vatRate) / 100;
    const totalAmount = taxable + vatAmount;

    return {
      itemCode: li.clientSku || "SKU-GENERIC",
      description: li.description || "Odoo Invoice Line",
      quantity: qty,
      unitPrice: price,
      taxableAmount: taxable,
      vatRate,
      vatAmount,
      totalAmount,
      hsOrServiceCode,
    };
  });

  if (!processedLineItems.length) {
    await recordError({
      data: {
        tenantId,
        clientInvoiceNumber: clientInvoiceId,
        errorCategory: "MISSING_HS_CODE",
        fieldAffected: "lineItems",
        errorMessage: `No invoice data provided — Odoo invoice ${clientInvoiceId} has no line items`,
        rawPayloadSample: JSON.stringify(rawMove),
        sourceErp: "odoo",
        status: "OPEN",
      },
    });
    throw new Error(`No invoice data provided for Odoo Invoice ${clientInvoiceId}`);
  }

  for (const li of processedLineItems) {
    if (!isValidCittaCode(li.hsOrServiceCode)) {
      await recordError({
        data: {
          tenantId,
          clientInvoiceNumber: clientInvoiceId,
          errorCategory: "MISSING_HS_CODE",
          fieldAffected: "hsOrServiceCode",
          errorMessage: `Invalid Product Code - must be valid HS Code or Service Code (found ${li.hsOrServiceCode} for ${li.itemCode}) — map in Item Dictionary`,
          rawPayloadSample: JSON.stringify(rawMove),
          sourceErp: "odoo",
          status: "OPEN",
        },
      });
      throw new Error(`Invalid Product Code - must be valid HS Code or Service Code (found ${li.hsOrServiceCode})`);
    }
  }

  const subtotal = processedLineItems.reduce((acc, item) => acc + item.taxableAmount, 0);
  const totalVat = processedLineItems.reduce((acc, item) => acc + item.vatAmount, 0);
  const grandTotal = subtotal + totalVat;

  // Returned rather than run: a recheck that finds nothing changed writes nothing.
  const syncMasterData = () => upsertOdooMasterData(tenantId, transformed.customerCode!, transformed.customerName, transformed.customerTin, processedLineItems);

  return { transformed, billingReferenceIrns, processedLineItems, subtotal, totalVat, grandTotal, syncMasterData };
}

export function ingestOdooInvoice(
  tenantId: string,
  rawMove: any,
  opts?: { autoEnqueue?: boolean },
): Promise<any> {
  const key = `${tenantId}:${rawMove?.id}`;
  const running = inFlightOdooIngests.get(key);
  if (running) return running;
  const p = ingestOdooInvoiceOnce(tenantId, rawMove, opts).finally(() => inFlightOdooIngests.delete(key));
  inFlightOdooIngests.set(key, p);
  return p;
}

async function ingestOdooInvoiceOnce(
  tenantId: string,
  rawMove: any,
  opts?: { autoEnqueue?: boolean },
): Promise<any> {
  const odooId = String(rawMove.id);
  const clientInvoiceId = String(rawMove.name || `ODOO-${odooId}`).trim();

  let shouldAutoEnqueue = opts?.autoEnqueue;
  let tenantErpId: string | undefined;
  try {
    // autoEnqueueQbo is a generic "preview inbox vs auto-enqueue" toggle despite its
    // QBO-era name — reused here rather than adding an Odoo-specific column.
    const odooErp = await prisma.tenantErp.findFirst({
      where: { tenantId, platformType: "Odoo ERP" },
      select: { id: true, autoEnqueueQbo: true },
    });
    tenantErpId = odooErp?.id;
    if (shouldAutoEnqueue === undefined) shouldAutoEnqueue = odooErp?.autoEnqueueQbo ?? false;
  } catch {
    if (shouldAutoEnqueue === undefined) shouldAutoEnqueue = false;
  }

  const existing = await prisma.invoice.findFirst({ where: { tenantId, clientInvoiceId } });
  if (existing) {
    if (!existing.odooInvoiceId) {
      try { await prisma.invoice.update({ where: { id: existing.id }, data: { odooInvoiceId: odooId } }); } catch {}
    }
    // Rejected / failed earlier: resubmit only if something has actually been
    // corrected since. The poll and webhook see every edit, including the
    // hub's own chatter notes, which must change nothing and notify no one.
    if (isAwaitingCorrection(existing)) {
      await recheckRejectedInvoice(existing.id, {
        autoEnqueue: Boolean(shouldAutoEnqueue),
        tenantErpId,
        prepare: async () => {
          const p = await prepareOdooInvoice(tenantId, rawMove, { clientInvoiceId, recordErrors: false });
          return {
            row: {
              invoiceType: p.transformed.invoiceType || "STANDARD",
              invoiceKind: p.transformed.invoiceKind || "B2C",
              documentNumber: p.transformed.documentNumber || null,
              billingReferenceIrns: p.billingReferenceIrns?.length ? p.billingReferenceIrns.join(",") : null,
              issueDate: new Date(p.transformed.issueDate),
              customerCode: p.transformed.customerCode!,
              customerName: p.transformed.customerName,
              customerTin: p.transformed.customerTin || null,
              currency: p.transformed.currency || "NGN",
              subtotal: p.subtotal,
              taxAmount: p.totalVat,
              totalAmount: p.grandTotal,
            },
            lineItems: p.processedLineItems,
            syncMasterData: p.syncMasterData,
          };
        },
      });
      return (await prisma.invoice.findUnique({ where: { id: existing.id } })) ?? existing;
    }
    console.log(`Invoice ${clientInvoiceId} (odooId ${odooId}) already exists for tenant ${tenantId}. Skipping.`);
    return existing;
  }

  const { transformed, billingReferenceIrns, processedLineItems, subtotal, totalVat, grandTotal, syncMasterData } =
    await prepareOdooInvoice(tenantId, rawMove, { clientInvoiceId, recordErrors: true });
  await syncMasterData();

  // Build what will be sent BEFORE saving: a saved row whose payload cannot be
  // built would never be sent, and every later sync would skip it as existing.
  const validatedPayload = await buildQueuePayloadOrRecord(tenantId, clientInvoiceId, "odoo", rawMove, () => invoiceIngestionSchema.parse({
    tenantId,
    clientInvoiceNumber: clientInvoiceId,
    documentNumber: transformed.documentNumber,
    invoiceType: (transformed.invoiceType || "STANDARD") as any,
    invoiceKind: (transformed.invoiceKind || "B2C") as any,
    issueDate: transformed.issueDate,
    customerCode: transformed.customerCode,
    customerName: transformed.customerName,
    customerTin: transformed.customerTin || undefined,
    originalIrn: billingReferenceIrns?.[0],
    billingReferenceIrns,
    lineItems: processedLineItems.map((li) => ({
      itemCode: li.itemCode,
      description: li.description,
      quantity: li.quantity,
      unitPrice: li.unitPrice,
      discountAmount: 0,
      hsOrServiceCode: li.hsOrServiceCode,
      codeType: (getCittaCodeType(li.hsOrServiceCode) || "SERVICE_CODE") as any,
      vatRate: li.vatRate,
    })),
  }));

  const dbInvoice = await prisma.invoice.create({
    data: {
      tenantId,
      sourceErp: "odoo",
      tenantErpId,
      odooInvoiceId: odooId,
      clientInvoiceId,
      documentNumber: transformed.documentNumber,
      invoiceType: transformed.invoiceType || "STANDARD",
      invoiceKind: transformed.invoiceKind || "B2C",
      billingReferenceIrns: billingReferenceIrns?.length
        ? billingReferenceIrns.join(",")
        : null,
      issueDate: new Date(transformed.issueDate),
      customerCode: transformed.customerCode!,
      customerName: transformed.customerName,
      customerTin: transformed.customerTin || null,
      currency: transformed.currency || "NGN",
      subtotal,
      taxAmount: totalVat,
      totalAmount: grandTotal,
      status: "PENDING_NRS_STAMP",
      ledgerWritebackStatus: "PENDING",
      lineItems: { create: processedLineItems },
    },
    include: { lineItems: true },
  });

  if (shouldAutoEnqueue) {
    await invoiceQueue.add("signInvoice", { ...validatedPayload, dbInvoiceId: dbInvoice.id, tenantErpId }, { idempotencyKey: `${tenantId}:${clientInvoiceId}` });
    console.log(`Successfully ingested and enqueued Odoo Invoice ${clientInvoiceId} (odooId ${odooId}) for tenant ${tenantId} — auto-enqueue ON`);
  } else {
    console.log(`Odoo Invoice ${clientInvoiceId} (odooId ${odooId}) ingested to preview inbox for tenant ${tenantId} — awaiting operator approval (autoEnqueue OFF)`);
  }
  return dbInvoice;
}

/**
 * Internal Odoo users who should get the Hub's message in their Odoo Inbox:
 * the invoice's salesperson, whoever created it, and the user the Hub is
 * connected as. Portal/public users (share=true) are excluded, and so is the
 * customer, so nothing is ever emailed outside the client's own team.
 */
export async function resolveOdooInboxPartners(creds: OdooCredentials, moveId: number): Promise<number[]> {
  const [move] = await callOdoo(creds.url, "object", "execute_kw", [
    creds.database, creds.uid, creds.apiKey,
    "account.move", "read",
    [[moveId]],
    { fields: ["invoice_user_id", "create_uid"] },
  ]) || [];
  const m2oId = (v: any) => (Array.isArray(v) ? Number(v[0]) : typeof v === "number" ? v : null);
  const userIds = Array.from(new Set(
    [m2oId(move?.invoice_user_id), m2oId(move?.create_uid), creds.uid].filter((v): v is number => !!v),
  ));
  if (!userIds.length) return [];
  const users = await callOdoo(creds.url, "object", "execute_kw", [
    creds.database, creds.uid, creds.apiKey,
    "res.users", "read",
    [userIds],
    { fields: ["partner_id", "share", "active"] },
  ]) || [];
  return Array.from(new Set(
    users
      .filter((u: any) => !u.share && u.active !== false)
      .map((u: any) => m2oId(u.partner_id))
      .filter((v: number | null): v is number => !!v),
  ));
}

/**
 * Posts a message on an Odoo invoice and delivers it to the team's Odoo Inbox.
 *
 * It is posted as an internal note (mail.mt_note) that explicitly notifies the
 * invoice's internal users, so it appears in Discuss > Inbox (or as an email,
 * per each user's Odoo notification preference) — never to the customer, who
 * may be a follower of the invoice. `mail_notify_author` makes sure the person
 * whose account the Hub is connected with is notified too.
 *
 * If the instance rejects the notification options (older Odoo versions), the
 * message is still posted to the chatter as a plain log entry.
 */
export async function postOdooInvoiceMessage(
  creds: OdooCredentials,
  moveId: number,
  body: string,
  attachmentIds: number[] = [],
): Promise<{ inboxNotified: number }> {
  const base: Record<string, any> = attachmentIds.length ? { body, attachment_ids: attachmentIds } : { body };
  let partnerIds: number[] = [];
  try {
    partnerIds = await resolveOdooInboxPartners(creds, moveId);
  } catch (e: any) {
    console.warn(`Odoo inbox recipients lookup failed for move ${moveId}: ${e?.message}`);
  }

  if (partnerIds.length) {
    try {
      await callOdoo(creds.url, "object", "execute_kw", [
        creds.database, creds.uid, creds.apiKey,
        "account.move", "message_post",
        [[moveId]],
        {
          ...base,
          message_type: "comment",
          subtype_xmlid: "mail.mt_note",
          partner_ids: partnerIds,
          context: { mail_notify_author: true },
        },
      ]);
      return { inboxNotified: partnerIds.length };
    } catch (e: any) {
      console.warn(`Odoo inbox notification not accepted for move ${moveId}, posting to chatter only: ${e?.message}`);
    }
  }

  await callOdoo(creds.url, "object", "execute_kw", [
    creds.database, creds.uid, creds.apiKey,
    "account.move", "message_post",
    [[moveId]],
    base,
  ]);
  return { inboxNotified: 0 };
}

/**
 * Writes a validation / ingest problem back to Odoo as a chatter note.
 *
 * This is deliberately separate from the compliance writeback: a failed invoice
 * has no IRN to stamp, but the client still needs to see why the Hub rejected it
 * without leaving Odoo. Odoo's universal message log is the only safe target
 * because a client instance is not guaranteed to have custom fields.
 */
export async function writebackProblemToOdoo(
  tenantId: string,
  odooInvoiceId: string,
  problem: string,
): Promise<void> {
  const creds = await getValidOdooCredentials(tenantId);
  const body = problem;
  const where = { tenantId, OR: [{ odooInvoiceId }, { clientInvoiceId: odooInvoiceId }] };
  const deliveryKey = `${odooInvoiceId}:${problem}`;
  if (!(await claimWriteback(tenantId, odooInvoiceId, "ODOO_PROBLEM", deliveryKey))) return;
  try {
    await postOdooInvoiceMessage(creds, Number(odooInvoiceId), body);
  } catch (e) {
    await releaseWriteback(tenantId, odooInvoiceId, "ODOO_PROBLEM", deliveryKey);
    await prisma.invoice
      .updateMany({ where, data: { ledgerWritebackStatus: "FAILED" } })
      .catch(() => {});
    throw e;
  }
  // The note reached the client's ERP, so the writeback itself is done even
  // though the invoice is rejected in the Hub.
  await prisma.invoice
    .updateMany({ where, data: { ledgerWritebackStatus: "SYNCED" } })
    .catch(() => {});
}

/**
 * Posts a hub status update (e.g. "correction received, resubmitted, stamp
 * expected by 14:32 WAT") to the Odoo invoice's chatter, once per deliveryKey.
 * Plain text: Odoo escapes it, so ERP-supplied names cannot inject markup.
 */
export async function postOdooStatusNote(
  tenantId: string,
  odooInvoiceId: string,
  text: string,
  deliveryKey: string,
): Promise<boolean> {
  if (!(await claimWriteback(tenantId, odooInvoiceId, "ODOO_STATUS", deliveryKey))) return false;
  try {
    const creds = await getValidOdooCredentials(tenantId);
    await postOdooInvoiceMessage(creds, Number(odooInvoiceId), text);
    return true;
  } catch (e) {
    await releaseWriteback(tenantId, odooInvoiceId, "ODOO_STATUS", deliveryKey);
    throw e;
  }
}

/**
 * Puts the IRN / QR into the client's own custom fields on the invoice (see
 * lib/odooStampFields), so they can be printed on the invoice PDF. Best-effort:
 * the chatter note already carries the stamp, so a missing field or a refused
 * write is logged and never fails the writeback.
 */
async function writeOdooStampFields(
  creds: OdooCredentials,
  moveId: number,
  clientInvoiceId: string,
  stamp: { irn: string; qrPngBase64: string | null; qrLink: string | null },
): Promise<void> {
  try {
    const fields = await callOdoo(creds.url, "object", "execute_kw", [
      creds.database, creds.uid, creds.apiKey,
      "ir.model.fields", "search_read",
      [[["model", "=", "account.move"], ["name", "=like", "x_%"]]],
      { fields: ["name", "field_description", "ttype", "readonly"] },
    ]);
    const values = odooStampValues(findOdooStampFields(Array.isArray(fields) ? fields : []), stamp);
    if (!Object.keys(values).length) {
      console.log(`Odoo invoice ${clientInvoiceId}: no custom IRN / QR field on invoices - stamp is in the chatter only.`);
      return;
    }
    await callOdoo(creds.url, "object", "execute_kw", [
      creds.database, creds.uid, creds.apiKey,
      "account.move", "write",
      [[moveId], values],
    ]);
    console.log(`Odoo invoice ${clientInvoiceId}: stamp written to ${Object.keys(values).join(", ")}`);
  } catch (e: any) {
    console.warn(`Odoo IRN / QR fields not written for ${clientInvoiceId}: ${e?.message} - stamp is in the chatter.`);
  }
}

/**
 * Writes the IRN and QR code URL back to Odoo as a chatter (message_post) entry
 * on the source account.move record. Odoo has no guaranteed custom fields on a
 * client's instance, so the universal notes/log API is used instead of QBO's
 * CustomField sparse-update trick.
 */
export async function writebackToOdoo(
  tenantId: string,
  clientInvoiceId: string,
  irn: string,
  qrCodeUrl: string,
): Promise<any> {
  console.log(`Ledger Writeback: Writing back IRN & QR to Odoo invoice ${clientInvoiceId} for tenant ${tenantId}`);

  const creds = await getValidOdooCredentials(tenantId);
  const invoice = await prisma.invoice.findFirst({ where: { tenantId, clientInvoiceId } });
  if (!invoice || !invoice.odooInvoiceId) {
    throw new Error(`No Odoo invoice id on file for ${clientInvoiceId} (tenant ${tenantId})`);
  }

  // The same stamp can come from the worker, a webhook, the archive check and
  // the writeback retry. Claim it before anything is created in Odoo, so a
  // repeat delivery adds neither a second note nor a second QR file.
  const deliveryKey = `${invoice.odooInvoiceId}:${irn}:${qrCodeUrl}`;
  if (!(await claimWriteback(tenantId, invoice.odooInvoiceId, "ODOO_IRN", deliveryKey))) {
    // A claim is released whenever the post fails, so a held one means it landed.
    await prisma.invoice.updateMany({
      where: { tenantId, clientInvoiceId },
      data: { ledgerWritebackStatus: "SYNCED" },
    }).catch(() => {});
    return { success: true, skipped: true };
  }

  // CittaEFS delivers the QR as a base64 PNG (data URI). Attach it to the
  // invoice as a real image file so it renders as a thumbnail in the chatter,
  // and keep the message itself short and readable (IRN as text).
  const isImage = typeof qrCodeUrl === "string" && qrCodeUrl.startsWith("data:image/");
  const attachmentIds: number[] = [];
  if (isImage) {
    try {
      const b64 = qrCodeUrl.slice(qrCodeUrl.indexOf(",") + 1);
      const attId = await callOdoo(creds.url, "object", "execute_kw", [
        creds.database, creds.uid, creds.apiKey,
        "ir.attachment", "create",
        [{
          name: `CittaEFS-QR-${irn}.png`,
          type: "binary",
          datas: b64,
          mimetype: "image/png",
          res_model: "account.move",
          res_id: Number(invoice.odooInvoiceId),
        }],
      ]);
      if (attId) attachmentIds.push(Number(attId));
    } catch (e: any) {
      console.warn(`Odoo QR attachment skipped for ${clientInvoiceId}: ${e?.message}`);
    }
  }

  const escapeHtml = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  // The hub's QR page opens, prints and downloads the QR without a CittaEFS login.
  const qrPage = qrLinkFor(invoice.id);
  const link = (href: string, text: string) => `<a href="${escapeHtml(href)}" target="_blank" rel="noopener">${escapeHtml(text)}</a>`;
  // An IRN can be issued before CittaEFS sends the QR. Say so: the QR, when it
  // arrives, is a new delivery (the key includes it) and posts its own note.
  const qrHtml = !qrCodeUrl
    ? escapeHtml("QR code: not yet received from CittaEFS.")
    : qrPage
      ? `QR code: ${link(qrPage, "open / download")}${attachmentIds.length ? " (also attached below)" : ""}`
      : isImage
        ? escapeHtml(attachmentIds.length ? "QR code attached below." : "QR code available on the CittaEFS portal.")
        : `QR code: ${link(qrCodeUrl, qrCodeUrl)}`;
  const body = `<p><b>CittaEFS Compliance Stamp</b><br/>IRN: ${escapeHtml(irn)}<br/>${qrHtml}</p>`;
  let inboxNotified: number;
  try {
    ({ inboxNotified } = await postOdooInvoiceMessage(creds, Number(invoice.odooInvoiceId), body, attachmentIds));
  } catch (e) {
    await releaseWriteback(tenantId, invoice.odooInvoiceId, "ODOO_IRN", deliveryKey);
    // Remove the QR file made for this note, so a retry does not leave a second copy.
    if (attachmentIds.length) {
      await callOdoo(creds.url, "object", "execute_kw", [
        creds.database, creds.uid, creds.apiKey, "ir.attachment", "unlink", [attachmentIds],
      ]).catch(() => {});
    }
    throw e;
  }
  if (inboxNotified) console.log(`Odoo Inbox: notified ${inboxNotified} user(s) for invoice ${clientInvoiceId}`);

  await writeOdooStampFields(creds, Number(invoice.odooInvoiceId), clientInvoiceId, {
    irn,
    qrPngBase64: isImage ? qrCodeUrl.slice(qrCodeUrl.indexOf(",") + 1) : null,
    qrLink: qrCodeUrl ? qrPage || (/^https?:\/\//i.test(qrCodeUrl) ? qrCodeUrl : null) : null,
  });

  console.log(`Odoo Ledger Writeback completed successfully for invoice ${clientInvoiceId}`);

  await prisma.invoice.updateMany({
    where: { tenantId, clientInvoiceId },
    data: { ledgerWritebackStatus: "SYNCED" },
  });

  return { success: true };
}
