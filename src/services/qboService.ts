import { PrismaClient } from "@prisma/client";
import { getDatabaseUrl } from "../config/dbConfig";
import { QuickBooksAdapter } from "../adapters/connectorAdapters";
import { invoiceQueue } from "../queues/invoiceQueue";
import { invoiceIngestionSchema } from "../schemas/invoice.schema";
import { buildQueuePayloadFromInvoice } from "../lib/invoiceQueuePayload";
import { claimWriteback, releaseWriteback } from "../lib/writebackDedupe";
import { buildQueuePayloadOrRecord } from "../lib/queuePayloadGuard";
import { isAwaitingCorrection, recheckRejectedInvoice } from "./invoiceCorrection";
import { CITTA_HS_CODES_REFERENCE, CITTA_SERVICE_CODES_REFERENCE, isValidCittaCode, getCittaCodeType, normalizeCittaCode } from "../data/referenceData";
import {
  buildAuthorizationUrl,
  exchangeAuthorizationCode,
  refreshAccessToken,
  revokeAccessToken,
  ensureFreshAccessToken,
} from "../connectors";
import type { OAuthProvider } from "../connectors";
import { findRememberedCode } from "../lib/codeMemory";
import { qrLinkFor } from "../lib/qrLink";
import { findQboStampFields, qrFieldValue, qboErrorStatus, QBO_CUSTOM_FIELD_MAX, QBO_QR_PENDING_LINE, QBO_STATUS, withHubStatusNote, withQboStampNote, type QboStampFieldIds } from "../lib/qboCustomFields";

const prisma = new PrismaClient({
  datasources: { db: { url: getDatabaseUrl() } },
});
const qboAdapter = new QuickBooksAdapter();

const QBO_MAX_RETRIES = 3;
const QBO_RETRY_BASE_MS = 1000;

async function qboFetchWithRetry(
  url: string,
  init: RequestInit,
  attempt = 0
): Promise<Response> {
  const res = await fetch(url, init);
  if (res.status === 429 && attempt < QBO_MAX_RETRIES) {
    const retryAfter = Number(res.headers.get('Retry-After') || '1');
    const delay = Math.max(retryAfter * 1000, QBO_RETRY_BASE_MS * Math.pow(2, attempt));
    await new Promise(r => setTimeout(r, delay));
    return qboFetchWithRetry(url, init, attempt + 1);
  }
  return res;
}

export interface QboOAuthConfig {
  clientId: string;
  clientSecret: string;
  environment: "sandbox" | "production" | string;
  redirectUri: string;
}

export interface QboTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  x_refresh_token_expires_in?: number;
  token_type: string;
}

/**
 * The QuickBooks half of the shared OAuth contract. Everything else — state,
 * exchange, refresh, revoke, token storage — comes from src/connectors.
 */
export const QBO_OAUTH_PROVIDER: OAuthProvider = {
  authorizationUrl: "https://appcenter.intuit.com/connect/oauth2",
  tokenUrl: "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer",
  revokeUrl: "https://oauth.platform.intuit.com/oauth2/v1/tokens/revoke",
  scopes: ["com.intuit.quickbooks.accounting"],
  tokenAuthStyle: "basic",
  revokeBodyStyle: "json",
};

/**
 * Fetch-backed QuickBooks Online OAuth2 client.
 * Kept as a thin compatibility wrapper for callers that still instantiate it;
 * the actual requests go through the shared connector kit.
 */
export class QboOAuthClient {
  clientId: string;
  clientSecret: string;
  environment: string;
  redirectUri: string;

  constructor(config: QboOAuthConfig) {
    this.clientId = config.clientId;
    this.clientSecret = config.clientSecret;
    this.environment = (config.environment || "sandbox").toLowerCase();
    this.redirectUri = config.redirectUri;
  }

  private credentials() {
    return {
      clientId: this.clientId,
      clientSecret: this.clientSecret,
      redirectUri: this.redirectUri,
    };
  }

  /** Generates the Intuit OAuth2 authorization URL. */
  authorizeUri(options?: { scope?: string[]; state?: string }): string {
    return buildAuthorizationUrl(
      options?.scope
        ? { ...QBO_OAUTH_PROVIDER, scopes: options.scope }
        : QBO_OAUTH_PROVIDER,
      this.credentials(),
      { state: options?.state || "citta_efs_state" },
    );
  }

  /** Alias for authorizeUri. */
  getAuthorizationUrl(options?: { scope?: string[]; state?: string }): string {
    return this.authorizeUri(options);
  }

  /** Exchanges an authorization code for access and refresh tokens. */
  async createToken(authCodeOrUrl: string): Promise<{ token: QboTokenResponse }> {
    let code = authCodeOrUrl;
    if (authCodeOrUrl.includes("code=")) {
      try {
        const urlObj = new URL(
          authCodeOrUrl.startsWith("http")
            ? authCodeOrUrl
            : `http://localhost${authCodeOrUrl}`,
        );
        code = urlObj.searchParams.get("code") || authCodeOrUrl;
      } catch {
        // retain original authorization code string
      }
    }

    const tokens = await exchangeAuthorizationCode(QBO_OAUTH_PROVIDER, this.credentials(), code);
    return { token: tokens.raw as QboTokenResponse };
  }

  /** Refreshes an access token. */
  async refreshTokens(refreshToken: string): Promise<{ token: QboTokenResponse }> {
    const tokens = await refreshAccessToken(QBO_OAUTH_PROVIDER, this.credentials(), refreshToken);
    return { token: tokens.raw as QboTokenResponse };
  }

  /** Revokes a token. */
  async revokeToken(token: string): Promise<boolean> {
    return revokeAccessToken(QBO_OAUTH_PROVIDER, this.credentials(), token);
  }
}

/**
 * Creates and returns a fetch-backed Intuit OAuth2 client instance.
 * Encapsulates token management logic without requiring external intuit-oauth SDK.
 */
export function getIntuitOAuthClient() {
  if (!process.env.QBO_CLIENT_ID || !process.env.QBO_CLIENT_SECRET) {
    throw new Error(
      "QBO_CLIENT_ID and QBO_CLIENT_SECRET environment variables are required.",
    );
  }
  if (!process.env.QBO_REDIRECT_URI) {
    throw new Error("QBO_REDIRECT_URI environment variable is required.");
  }

  const clientId = process.env.QBO_CLIENT_ID;
  const clientSecret = process.env.QBO_CLIENT_SECRET;
  const redirectUri = process.env.QBO_REDIRECT_URI;
  const environment =
    (process.env.QBO_ENVIRONMENT || "sandbox").toLowerCase() === "production"
      ? "production"
      : "sandbox";

  return new QboOAuthClient({
    clientId,
    clientSecret,
    environment,
    redirectUri,
  });
}

export type QboEnvironment = "sandbox" | "production";

/**
 * Resolves a tenant's chosen QBO environment from erpConfig.environment,
 * defaulting to the server-wide QBO_ENVIRONMENT (itself defaulting to
 * sandbox) for tenants that have never set a per-tenant preference —
 * preserves prior single-environment behavior until a tenant opts in.
 */
export async function getTenantQboEnvironment(tenantId: string): Promise<QboEnvironment> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { erpConfig: true } });
  let cfg: any = {};
  try { cfg = tenant?.erpConfig ? JSON.parse(tenant.erpConfig) : {}; } catch {}
  const env = String(cfg.environment || process.env.QBO_ENVIRONMENT || "sandbox").toLowerCase();
  return env === "production" ? "production" : "sandbox";
}

/**
 * Resolves OAuth client credentials for a given environment. Prefers
 * environment-specific env vars (QBO_CLIENT_ID_SANDBOX / _PRODUCTION) so a
 * single Intuit app's sandbox and production keysets can both be configured
 * at once; falls back to the original global QBO_CLIENT_ID/SECRET so a
 * deployment that only ever set those (the only kind possible before this)
 * keeps working unchanged.
 */
export function getQboCredentialsForEnvironment(environment: QboEnvironment): { clientId: string; clientSecret: string } {
  const suffix = environment === "production" ? "PRODUCTION" : "SANDBOX";
  const clientId = process.env[`QBO_CLIENT_ID_${suffix}`] || process.env.QBO_CLIENT_ID || "";
  const clientSecret = process.env[`QBO_CLIENT_SECRET_${suffix}`] || process.env.QBO_CLIENT_SECRET || "";
  return { clientId, clientSecret };
}

/**
 * Returns the base URL for QBO API calls depending on a tenant's environment.
 */
async function getQboBaseUrl(tenantId: string): Promise<string> {
  const environment = await getTenantQboEnvironment(tenantId);
  return environment === "production"
    ? "https://quickbooks.api.intuit.com"
    : "https://sandbox-quickbooks.api.intuit.com";
}

/**
 * Retrieves a valid, non-expired Access Token for a tenant's QBO integration.
 * Performs auto-refresh if the token is expired or close to expiring.
 * Throws explicit error if integration is missing, refresh token is invalid, or token exchange fails.
 */
export async function getValidQboAccessToken(
  tenantId: string,
): Promise<string> {
  const environment = await getTenantQboEnvironment(tenantId);
  const { clientId, clientSecret } = getQboCredentialsForEnvironment(environment);
  if (!clientId || !clientSecret) {
    throw new Error(
      `QBO_CLIENT_ID_${environment.toUpperCase()} (or QBO_CLIENT_ID) and the matching secret are required.`,
    );
  }

  return ensureFreshAccessToken({
    tenantId,
    sourceSystem: "QUICKBOOKS_ONLINE",
    platformLabel: "QuickBooks",
    provider: QBO_OAUTH_PROVIDER,
    credentials: {
      clientId,
      clientSecret,
      redirectUri: process.env.QBO_REDIRECT_URI,
    },
  });
}

/**
 * Fetches company info for a tenant's connected QBO realm — a lightweight, real
 * connectivity check used by the "Test Connection" actions in the UI.
 */
export async function fetchQboCompanyInfo(tenantId: string): Promise<any> {
  const accessToken = await getValidQboAccessToken(tenantId);
  const integration = await prisma.integration.findFirst({ where: { tenantId, sourceSystem: "QUICKBOOKS_ONLINE" } });

  if (!integration) {
    throw new Error(`Integration details not found for tenant ${tenantId}`);
  }

  const realmId = integration.companyId;
  const baseUrl = await getQboBaseUrl(tenantId);
  const url = `${baseUrl}/v3/company/${realmId}/companyinfo/${realmId}?minorversion=65`;

  const response = await qboFetchWithRetry(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`QBO company info fetch failed (${response.status}): ${errText}`);
  }

  const data = (await response.json()) as any;
  return data.CompanyInfo;
}

// ---------------------------------------------------------------------------
// QuickBooks credit memos
// ---------------------------------------------------------------------------
// QBO keeps credit memos in their own entity (CreditMemo) with their own
// numbering, so credit memo "1005" and invoice "1005" can coexist. The hub key
// for a credit memo is therefore prefixed "CM-" (CittaEFS also needs a unique
// number); the QBO DocNumber is kept as documentNumber.

export type QboTxnEntity = "Invoice" | "CreditMemo";

export function isQboCreditMemo(raw: any): boolean {
  return String(raw?.TxnType || "") === "CreditMemo";
}

/** Hub business key (clientInvoiceId) for a raw QBO Invoice or CreditMemo. */
export function qboClientInvoiceId(raw: any): string {
  const docNumber = String(raw?.DocNumber || `QBO-${raw?.Id}`).trim();
  if (!isQboCreditMemo(raw)) return docNumber;
  return /^CM/i.test(docNumber) ? docNumber : `CM-${docNumber}`;
}

/** QBO entity for a hub invoice row. */
export function qboEntityForInvoiceType(invoiceType?: string | null): QboTxnEntity {
  return String(invoiceType || "").toUpperCase() === "CREDIT_NOTE" ? "CreditMemo" : "Invoice";
}

function tagEntity(rows: any[], entity: QboTxnEntity): any[] {
  return entity === "CreditMemo" ? rows.map((r) => ({ ...r, TxnType: "CreditMemo" })) : rows;
}

async function qboQueryPage(
  tenantId: string,
  entity: QboTxnEntity,
  startPosition: number,
  maxResults: number,
  sinceIso?: string,
): Promise<any[]> {
  const accessToken = await getValidQboAccessToken(tenantId);
  const integration = await prisma.integration.findFirst({ where: { tenantId, sourceSystem: "QUICKBOOKS_ONLINE" } });
  if (!integration) throw new Error(`Integration details not found for tenant ${tenantId}`);
  const baseUrl = await getQboBaseUrl(tenantId);
  const where = sinceIso ? ` WHERE MetaData.LastUpdatedTime > '${sinceIso}'` : "";
  const query = `SELECT * FROM ${entity}${where} STARTPOSITION ${startPosition} MAXRESULTS ${maxResults}`;
  const url = `${baseUrl}/v3/company/${integration.companyId}/query?query=${encodeURIComponent(query)}&minorversion=65`;
  const response = await qboFetchWithRetry(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
  });
  if (!response.ok) {
    const errText = await response.text();
    if (response.status === 401 || response.status === 400) {
      throw new Error("QuickBooks connection needs reauthorization");
    }
    throw new Error(`Could not reach QuickBooks, please try again (${response.status}): ${errText}`);
  }
  const data = (await response.json()) as any;
  return tagEntity(data.QueryResponse?.[entity] || [], entity);
}

/** All QBO credit memos (optionally changed since a time), tagged TxnType=CreditMemo. */
export async function fetchQboCreditMemos(tenantId: string, since?: Date | null): Promise<any[]> {
  const sinceIso = since ? new Date(since).toISOString() : undefined;
  const all: any[] = [];
  const max = 1000;
  for (let start = 1; ; start += max) {
    const page = await qboQueryPage(tenantId, "CreditMemo", start, max, sinceIso);
    all.push(...page);
    if (page.length < max) break;
  }
  return all;
}


/**
 * Fetches recent invoices from QBO based on last sync date or a specific query.
 */
export async function fetchQboInvoices(
  tenantId: string,
  options?: { lastSyncAt?: Date },
): Promise<any[]> {
  const accessToken = await getValidQboAccessToken(tenantId);
  const integration = await prisma.integration.findFirst({ where: { tenantId, sourceSystem: "QUICKBOOKS_ONLINE" } });

  if (!integration) {
    throw new Error(`Integration details not found for tenant ${tenantId}`);
  }

  const realmId = integration.companyId;
  const baseUrl = await getQboBaseUrl(tenantId);

  let query = "SELECT * FROM Invoice";
  if (options?.lastSyncAt) {
    const formattedDate = options.lastSyncAt.toISOString();
    query += ` WHERE MetaData.LastUpdatedTime > '${formattedDate}'`;
  } else if (integration.lastSyncAt) {
    const formattedDate = new Date(integration.lastSyncAt).toISOString();
    query += ` WHERE MetaData.LastUpdatedTime > '${formattedDate}'`;
  }
  query += " ORDERBY MetaData.LastUpdatedTime DESC";

  const url = `${baseUrl}/v3/company/${realmId}/query?query=${encodeURIComponent(query)}&minorversion=65`;

  const response = await qboFetchWithRetry(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    const errText = await response.text();
    if (response.status === 401 || response.status === 400) {
      throw new Error("QuickBooks connection needs reauthorization");
    }
    throw new Error(
      `Could not reach QuickBooks, please try again (${response.status}): ${errText}`,
    );
  }

  const data = (await response.json()) as any;
  const rawInvoices = data.QueryResponse?.Invoice || [];
  // Credit memos changed in the same window (same lastSyncAt cut-off).
  const since = options?.lastSyncAt || integration.lastSyncAt || null;
  rawInvoices.push(...(await fetchQboCreditMemos(tenantId, since)));

  await prisma.integration.update({
    where: { id: integration.id },
    data: { lastSyncAt: new Date() },
  });

  return rawInvoices;
}

/**
 * Fetches one page of QBO invoices using STARTPOSITION / MAXRESULTS.
 * Cursor is the next STARTPOSITION, or null on the last page. Does not touch
 * Integration.lastSyncAt — the shared sync pipeline marks a completed run.
 */
export async function fetchQboInvoicePage(
  tenantId: string,
  cursor: number | null,
  options?: { maxResults?: number },
): Promise<{ records: any[]; nextCursor: number | null }> {
  // Two phases share one numeric cursor: positive = Invoice STARTPOSITION,
  // negative = CreditMemo STARTPOSITION (negated). Invoices first, then credit memos.
  const maxResults = options?.maxResults ?? 1000;
  if (cursor !== null && cursor < 0) {
    const start = -cursor;
    const records = await qboQueryPage(tenantId, "CreditMemo", start, maxResults);
    return { records, nextCursor: records.length < maxResults ? null : -(start + maxResults) };
  }
  const startPosition = cursor ?? 1;
  const records = await qboQueryPage(tenantId, "Invoice", startPosition, maxResults);
  return { records, nextCursor: records.length < maxResults ? -1 : startPosition + maxResults };
}

/**
 * Fetches all historical invoices from QBO using the shared page function.
 */
export async function fetchAllQboInvoicesPaginated(
  tenantId: string,
): Promise<any[]> {
  const integration = await prisma.integration.findFirst({
    where: { tenantId, sourceSystem: "QUICKBOOKS_ONLINE" },
  });
  if (!integration) {
    throw new Error(`Integration details not found for tenant ${tenantId}`);
  }

  const allInvoices: any[] = [];
  let cursor: number | null = null;

  while (true) {
    const page = await fetchQboInvoicePage(tenantId, cursor);
    allInvoices.push(...page.records);
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }

  await prisma.integration.update({
    where: { id: integration.id },
    data: { lastSyncAt: new Date() },
  });

  return allInvoices;
}

/**
 * The buyer's live details from QuickBooks, for CittaEFS's inline customer
 * (a B2B buyer that is not registered in CittaEFS). The invoice's own billing
 * email/address win over the customer record's, since that is what was billed.
 * customerCode is the hub's "CUST<QBO customer Id>".
 */
export async function fetchQboCustomerDetails(
  tenantId: string,
  customerCode: string,
  qboInvoiceId?: string | null,
  entity: QboTxnEntity = "Invoice",
): Promise<import("../lib/inlineCustomer").CustomerDetails> {
  const customerId = String(customerCode).replace(/^CUST/i, "");
  if (!/^\d+$/.test(customerId)) throw new Error(`Not a QuickBooks customer reference: ${customerCode}`);
  const accessToken = await getValidQboAccessToken(tenantId);
  const integration = await prisma.integration.findFirst({ where: { tenantId, sourceSystem: "QUICKBOOKS_ONLINE" } });
  if (!integration) throw new Error(`Integration details not found for tenant ${tenantId}`);
  const baseUrl = await getQboBaseUrl(tenantId);
  const res = await qboFetchWithRetry(`${baseUrl}/v3/company/${integration.companyId}/customer/${customerId}?minorversion=65`, {
    method: "GET",
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`QBO customer ${customerId} fetch failed (${res.status}): ${await res.text()}`);
  const customer = ((await res.json()) as any).Customer || {};
  const txn = qboInvoiceId ? await fetchSingleQboInvoice(tenantId, qboInvoiceId, entity).catch(() => null) : null;
  const pickAddress = (a: any) => (a && (a.Line1 || a.City) ? a : null);
  const address = pickAddress(txn?.BillAddr) || pickAddress(customer.BillAddr) || pickAddress(customer.ShipAddr) || {};
  return {
    name: customer.CompanyName || customer.DisplayName || customer.FullyQualifiedName,
    email: txn?.BillEmail?.Address || customer.PrimaryEmailAddr?.Address,
    street: [address.Line1, address.Line2].filter(Boolean).join(", "),
    city: address.City,
    postalCode: address.PostalCode,
    country: address.Country || address.CountryCode,
  };
}

/**
 * Fetches a single invoice by its QBO internal ID.
 */
export async function fetchSingleQboInvoice(
  tenantId: string,
  qboInvoiceId: string,
  entity: QboTxnEntity = "Invoice",
): Promise<any> {
  const accessToken = await getValidQboAccessToken(tenantId);
  const integration = await prisma.integration.findFirst({ where: { tenantId, sourceSystem: "QUICKBOOKS_ONLINE" } });

  if (!integration) {
    throw new Error(`Integration details not found for tenant ${tenantId}`);
  }

  const realmId = integration.companyId;
  const baseUrl = await getQboBaseUrl(tenantId);
  const url = `${baseUrl}/v3/company/${realmId}/${entity.toLowerCase()}/${qboInvoiceId}?minorversion=65`;

  const response = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(
      `Failed to fetch QBO ${entity} ${qboInvoiceId} (${response.status}): ${errText}`,
    );
  }

  const data = (await response.json()) as any;
  return entity === "CreditMemo" ? { ...data.CreditMemo, TxnType: "CreditMemo" } : data.Invoice;
}

/**
 * Upserts Customer and Item master records from a validated QBO invoice ingestion,
 * so the Customers/Items directories stay populated from real QBO sync activity
 * instead of only the Invoices table. Existing records are left untouched.
 */
async function upsertQboMasterData(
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
 * Resolves the original invoice's IRN for a QBO credit memo.
 *
 * QBO links a credit memo to its source invoice through LinkedTxn. The source
 * invoice's CittaEFS IRN lives in the Hub, not in QBO, so the link is resolved
 * against the Hub's own Invoice row.
 */
async function resolveQboBillingReferenceIrns(
  tenantId: string,
  rawInvoice: any,
  transformed: any,
): Promise<string[] | undefined> {
  const direct = transformed.billingReferenceIrns;
  if (Array.isArray(direct) && direct.length) return direct;

  const linked = Array.isArray(rawInvoice.LinkedTxn) ? rawInvoice.LinkedTxn : [];
  const linkedInvoice = linked.find(
    (l: any) => String(l?.TxnType || "").toLowerCase() === "invoice",
  );
  const linkedId = linkedInvoice?.TxnId ? String(linkedInvoice.TxnId) : undefined;
  if (!linkedId) return undefined;

  const original = await prisma.invoice.findFirst({
    where: { tenantId, qboInvoiceId: linkedId, irn: { not: null } },
    select: { irn: true },
  });
  return original?.irn ? [original.irn] : undefined;
}

/**
 * Validates and transforms a raw QBO invoice into the row and line items the
 * hub stores and sends. Shared by first ingest and the correction recheck, so
 * a recheck compares like with like. Throws when the invoice is not sendable;
 * with recordErrors false (recheck) no new validation-error row is written, so
 * an unchanged problem is not reported again.
 */
async function prepareQboInvoice(
  tenantId: string,
  rawInvoice: any,
  opts: { clientInvoiceId: string; docNumber: string; isCreditMemo: boolean; recordErrors: boolean },
) {
  const { clientInvoiceId, docNumber, isCreditMemo } = opts;
  const recordError = (args: { data: any }) =>
    opts.recordErrors ? prisma.validationError.create(args) : Promise.resolve(null);

  // Validate the raw payload
  const validation = qboAdapter.validate(rawInvoice);
  if (!validation.valid) {
    // Save as a pre-flight validation error
    const errorMsg = validation.errors.join(" | ");
    await recordError({
      data: {
        tenantId,
        clientInvoiceNumber: clientInvoiceId,
        errorCategory: "INVALID_TIN_FORMAT",
        fieldAffected: "metadata",
        errorMessage: `QuickBooks validation failed: ${errorMsg}`,
        rawPayloadSample: JSON.stringify(rawInvoice),
        sourceErp: "qbo",
        status: "OPEN",
      },
    });
    throw new Error(
      `Validation failed for QBO ${isCreditMemo ? "Credit Memo" : "Invoice"} ${docNumber}: ${errorMsg}`,
    );
  }

  // Transform raw invoice to canonical structure
  const transformed = qboAdapter.transform(rawInvoice);
  const billingReferenceIrns = await resolveQboBillingReferenceIrns(
    tenantId,
    rawInvoice,
    transformed,
  );

  // Resolve HS/Service codes from the Item mapping; unmapped lines fail validation before enqueue
  const tenantItems = await prisma.item.findMany({ where: { tenantId } });
  const processedLineItems = transformed.lineItems.map(
    (li: any, idx: number) => {
      let mapping = tenantItems.find((m) => m.clientSku === li.clientSku);
      const rawHs = li.hsOrServiceCode ? normalizeCittaCode(li.hsOrServiceCode) : "";
      const mappingCode = mapping?.hsOrServiceCode ? normalizeCittaCode(mapping.hsOrServiceCode) : "";
      // Tax classification comes ONLY from the operator's Item mapping (wins) or a
      // code the ERP sent. No keyword guessing: unmapped lines go to the validation
      // queue and back to the ERP / client email for a human to classify.
      let hsOrServiceCode =
        mappingCode && isValidCittaCode(mappingCode)
          ? mappingCode
          : rawHs && isValidCittaCode(rawHs)
            ? rawHs
            : findRememberedCode(tenantItems, null, li.description)?.code || "UNMAPPED";
      hsOrServiceCode = normalizeCittaCode(hsOrServiceCode);
      const qty = Number(li.quantity || 1);
      const price = Number(li.unitPrice || 0);
      const discount = Number(li.discountAmount || 0);
      const taxable = qty * price - discount;
      const vatRate =
        li.vatRate !== undefined
          ? Number(li.vatRate)
          : Number(mapping?.defaultVatRate || 7.5); // Nigeria STANDARD_VAT is 7.5%, not 16%
      const vatAmount = (taxable * vatRate) / 100;
      const totalAmount = taxable + vatAmount;

      return {
        itemCode: li.clientSku || "SKU-GENERIC",
        description: li.description || "Generic Item",
        quantity: qty,
        unitPrice: price,
        taxableAmount: taxable,
        vatRate,
        vatAmount,
        totalAmount,
        hsOrServiceCode,
      };
    },
  );

  // Strict pre-queue: empty lines → Validation (handles 1013 No invoice data provided)
  if (!processedLineItems.length) {
    await recordError({
      data: {
        tenantId,
        clientInvoiceNumber: docNumber,
        errorCategory: 'MISSING_HS_CODE',
        fieldAffected: 'lineItems',
        errorMessage: `No invoice data provided — QBO invoice ${docNumber} has no SalesItemLineDetail lines`,
        rawPayloadSample: JSON.stringify(rawInvoice),
        sourceErp: 'qbo',
        status: 'OPEN',
      }
    });
    throw new Error(`No invoice data provided for QBO Invoice ${docNumber}`);
  }
  // Strict HS validation — unified general list same as Validation + Invoice edit (referenceData)
  for (const li of processedLineItems) {
    if (!isValidCittaCode(li.hsOrServiceCode)) {
      await recordError({
        data: {
          tenantId,
          clientInvoiceNumber: docNumber,
          errorCategory: 'MISSING_HS_CODE',
          fieldAffected: 'hsOrServiceCode',
          errorMessage: `Invalid Product Code - must be valid HS Code or Service Code (found ${li.hsOrServiceCode} for ${li.itemCode}) — map in Item Dictionary`,
          rawPayloadSample: JSON.stringify(rawInvoice),
          sourceErp: 'qbo',
          status: 'OPEN',
        }
      });
      throw new Error(`Invalid Product Code - must be valid HS Code or Service Code (found ${li.hsOrServiceCode})`);
    }
  }

  const subtotal = processedLineItems.reduce(
    (acc, item) => acc + item.taxableAmount,
    0,
  );
  const totalVat = processedLineItems.reduce(
    (acc, item) => acc + item.vatAmount,
    0,
  );
  const grandTotal = subtotal + totalVat;

  const rawCust = String(rawInvoice.CustomerRef?.value || "").trim();
  const customerCode = rawCust ? (/^CUST/i.test(rawCust) ? rawCust.toUpperCase() : `CUST${rawCust}`) : "CUST-QBO";

  // Keep the Customers/Items master directories in sync with real QBO data.
  // Returned rather than run: a recheck that finds nothing changed writes nothing.
  const syncMasterData = () => upsertQboMasterData(
    tenantId,
    customerCode,
    transformed.customerName,
    transformed.customerTin,
    processedLineItems,
  );

  // Resolve invoiceType/Kind from QBO payload when present, not hard-coded
  const resolvedInvoiceType = (rawInvoice.invoiceType as any) || (rawInvoice.TxnType === "CreditMemo" ? "CREDIT_NOTE" : "STANDARD");
  const resolvedInvoiceKind = (rawInvoice.invoiceKind as any) || (transformed.customerTin ? "B2B" : "B2C");

  return { transformed, billingReferenceIrns, processedLineItems, subtotal, totalVat, grandTotal, customerCode, resolvedInvoiceType, resolvedInvoiceKind, syncMasterData };
}

/**
 * Ingests a raw QBO invoice payload. Performs validation, transforms it,
 * inserts into the DB (as PENDING_NRS_STAMP), and enqueues a signing job.
 */
export async function ingestQboInvoice(
  tenantId: string,
  rawInvoice: any,
  opts?: { autoEnqueue?: boolean },
): Promise<any> {
  const qboId = String(rawInvoice.Id);
  const docNumber = String(rawInvoice.DocNumber || `QBO-${qboId}`).trim();
  const isCreditMemo = isQboCreditMemo(rawInvoice);
  // DocNumber is the business key ("CM-" prefixed for credit memos, which QBO
  // numbers separately) — qboId preserved in qboInvoiceId, DocNumber in documentNumber.
  const clientInvoiceId = qboClientInvoiceId(rawInvoice);

  // Resolve the connection's send policy once. A re-send of an invoice already
  // in the hub must follow the same decision as a first ingest.
  let shouldAutoEnqueue = opts?.autoEnqueue;
  let tenantErpId: string | undefined;
  try {
    const qboErp = await prisma.tenantErp.findFirst({
      where: { tenantId, platformType: "QuickBooks Online" },
      select: { id: true, autoEnqueueQbo: true },
    });
    tenantErpId = qboErp?.id;
    if (shouldAutoEnqueue === undefined) shouldAutoEnqueue = qboErp?.autoEnqueueQbo ?? false;
  } catch {
    if (shouldAutoEnqueue === undefined) shouldAutoEnqueue = false;
  }

  // Check if invoice already exists by DocNumber (primary) or by legacy qboId
  let existing = await prisma.invoice.findFirst({
    where: { tenantId, clientInvoiceId },
  });
  if (!existing) {
    existing = await prisma.invoice.findFirst({
      // QBO Ids are per entity, so an Invoice and a CreditMemo may share one.
      where: isCreditMemo
        ? { tenantId, qboInvoiceId: qboId, invoiceType: "CREDIT_NOTE" }
        : { tenantId, qboInvoiceId: qboId, NOT: { invoiceType: "CREDIT_NOTE" } },
    });
    if (existing) {
      // Legacy row still keyed by numeric Id — will be backfilled by migration; update in place
      console.log(`Legacy QBO invoice ${qboId} found with DocNumber ${existing.clientInvoiceId} — will update qboInvoiceId`);
    }
  }

  if (existing) {
    // If legacy row has no qboInvoiceId, patch it
    if (!existing.qboInvoiceId) {
      try { await prisma.invoice.update({ where: { id: existing.id }, data: { qboInvoiceId: qboId, documentNumber: docNumber } }); } catch {}
    }
    // Rejected / failed earlier: resubmit only if something has actually been
    // corrected since. QBO also reports the hub's own note / status writeback
    // as an Update, and that must change nothing and notify no one.
    if (isAwaitingCorrection(existing)) {
      await recheckRejectedInvoice(existing.id, {
        autoEnqueue: Boolean(shouldAutoEnqueue),
        tenantErpId,
        prepare: async () => {
          const p = await prepareQboInvoice(tenantId, rawInvoice, { clientInvoiceId, docNumber, isCreditMemo, recordErrors: false });
          return {
            row: {
              invoiceType: p.resolvedInvoiceType,
              invoiceKind: p.resolvedInvoiceKind,
              documentNumber: docNumber,
              billingReferenceIrns: p.billingReferenceIrns?.length ? p.billingReferenceIrns.join(",") : null,
              issueDate: new Date(p.transformed.issueDate),
              customerCode: p.customerCode,
              customerName: p.transformed.customerName,
              customerTin: p.transformed.customerTin || null,
              currency: "NGN",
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
    // A re-send from QBO used to be a silent no-op: the row existed in the hub
    // but no job had been submitted (typically because the connection was in
    // preview mode when it was first seen). Forward an unstamped pending row
    // when auto-send is on, replacing any stale job rather than stacking one.
    if (shouldAutoEnqueue && !existing.irn && existing.status === "PENDING_NRS_STAMP") {
      const full = await prisma.invoice.findUnique({
        where: { id: existing.id },
        include: { lineItems: true },
      });
      if (full) {
        const payload = buildQueuePayloadFromInvoice(full);
        // Stable key: QBO webhooks repeat. The queue also dedupes by
        // dbInvoiceId, so a second delivery while this job is queued cannot
        // start another submission to CittaEFS.
        await invoiceQueue.add(
          "signInvoice",
          { ...payload, dbInvoiceId: full.id, tenantErpId: full.tenantErpId || tenantErpId },
          { idempotencyKey: `${tenantId}:${clientInvoiceId}:resend` },
        );
        console.log(`Re-sent QBO Invoice ${clientInvoiceId} (qboId ${qboId}) queued for CittaEFS — was pending with no stamp.`);
      }
    } else {
      console.log(`Invoice ${clientInvoiceId} (qboId ${qboId}) already exists for tenant ${tenantId}. Skipping.`);
    }
    return existing;
  }

  const { transformed, billingReferenceIrns, processedLineItems, subtotal, totalVat, grandTotal, customerCode, resolvedInvoiceType, resolvedInvoiceKind, syncMasterData } =
    await prepareQboInvoice(tenantId, rawInvoice, { clientInvoiceId, docNumber, isCreditMemo, recordErrors: true });
  await syncMasterData();

  // Insert into local invoices DB in PENDING_NRS_STAMP state
  // Build what will be sent BEFORE saving: a saved row whose payload cannot be
  // built would never be sent, and every later sync would skip it as existing.
  const validatedPayload = await buildQueuePayloadOrRecord(tenantId, clientInvoiceId, "qbo", rawInvoice, () => invoiceIngestionSchema.parse({
    tenantId,
    clientInvoiceNumber: clientInvoiceId,
    documentNumber: docNumber,
    invoiceType: resolvedInvoiceType as any,
    invoiceKind: resolvedInvoiceKind as any,
    issueDate: transformed.issueDate,
    customerCode,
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
      sourceErp: "qbo",
      tenantErpId,
      qboInvoiceId: qboId,
      clientInvoiceId,
      documentNumber: docNumber,
      invoiceType: resolvedInvoiceType,
      invoiceKind: resolvedInvoiceKind,
      billingReferenceIrns: billingReferenceIrns?.length
        ? billingReferenceIrns.join(",")
        : null,
      issueDate: new Date(transformed.issueDate),
      customerCode,
      customerName: transformed.customerName,
      customerTin: transformed.customerTin || null,
      currency: "NGN",
      subtotal,
      taxAmount: totalVat,
      totalAmount: grandTotal,
      status: "PENDING_NRS_STAMP",
      ledgerWritebackStatus: "PENDING",
      lineItems: {
        create: processedLineItems,
      },
    },
    include: { lineItems: true },
  });

  // Enqueue only if auto-enqueue enabled; otherwise stays in preview inbox for operator to approve
  if (shouldAutoEnqueue) {
    await invoiceQueue.add("signInvoice", { ...validatedPayload, dbInvoiceId: dbInvoice.id, tenantErpId }, { idempotencyKey: `${tenantId}:${clientInvoiceId}` });
    console.log(`Successfully ingested and enqueued QBO Invoice ${clientInvoiceId} (qboId ${qboId}) for tenant ${tenantId} — auto-enqueue ON`);
  } else {
    console.log(`QBO Invoice ${clientInvoiceId} (qboId ${qboId}) ingested to preview inbox for tenant ${tenantId} — awaiting operator approval (autoEnqueue OFF)`);
    await setQboInvoiceStatus(tenantId, String(qboId), isCreditMemo ? "CreditMemo" : "Invoice", QBO_STATUS.review);
  }
  return dbInvoice;
}

/**
 * Fetches and ingests a single specific QuickBooks Invoice by ID.
 */
export async function fetchAndIngestSpecificQboInvoice(
  tenantId: string,
  qboInvoiceId: string,
  entity: QboTxnEntity = "Invoice",
): Promise<any> {
  console.log(
    `Webhook Trigger: Fetching and ingesting specific QBO Invoice ${qboInvoiceId} for tenant ${tenantId}`,
  );
  const rawInvoice = await fetchSingleQboInvoice(tenantId, qboInvoiceId, entity);
  return ingestQboInvoice(tenantId, rawInvoice);
}

/**
 * Finds the company's IRN / QR / Status custom fields by name. The invoice
 * itself lists its active fields; company Preferences are read only when the
 * invoice does not name all three.
 */
async function resolveQboStampFields(
  liveInvoice: any,
  baseUrl: string,
  realmId: string,
  accessToken: string,
): Promise<QboStampFieldIds> {
  let fields = findQboStampFields(liveInvoice?.CustomField, null);
  if (fields.irn && fields.qr && fields.status) return fields;
  try {
    const prefRes = await fetch(`${baseUrl}/v3/company/${realmId}/preferences?minorversion=65`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    });
    if (prefRes.ok) {
      const prefs = ((await prefRes.json()) as any)?.Preferences;
      fields = findQboStampFields(liveInvoice?.CustomField, prefs);
    }
  } catch (e: any) {
    console.warn(`QBO preferences read skipped: ${e?.message}`);
  }
  return fields;
}

function statusCustomField(fields: QboStampFieldIds, text: string): any[] {
  return fields.status
    ? [{ DefinitionId: fields.status, Type: "StringType", StringValue: text.slice(0, QBO_CUSTOM_FIELD_MAX) }]
    : [];
}

/**
 * Shows where an invoice is in the hub (e.g. "Pending - sending to NRS") in
 * the company's custom field named "Status" or "Info". Best-effort: never
 * throws, and does nothing when the company has no such field.
 */
export async function setQboInvoiceStatus(
  tenantId: string,
  qboInvoiceId: string,
  entity: QboTxnEntity,
  text: string,
  /** Fuller wording for companies without a Status field (no 30-char limit). */
  noteText: string = text,
): Promise<boolean> {
  try {
    const accessToken = await getValidQboAccessToken(tenantId);
    const integration = await prisma.integration.findFirst({ where: { tenantId, sourceSystem: "QUICKBOOKS_ONLINE" } });
    if (!integration) return false;
    const realmId = integration.companyId;
    const baseUrl = await getQboBaseUrl(tenantId);
    const live = await fetchSingleQboInvoice(tenantId, qboInvoiceId, entity);
    const fields = await resolveQboStampFields(live, baseUrl, realmId, accessToken);
    const customField = statusCustomField(fields, text);
    const current = customField.length
      ? (live.CustomField || []).find((f: any) => String(f.DefinitionId) === fields.status)?.StringValue
      : undefined;
    if (customField.length && current === customField[0].StringValue) return true;

    // Companies with no Status field used to get no status writeback at all.
    // Keep one hub-owned line in PrivateNote and replace it on each transition
    // so retries never append another status line.
    const note = customField.length
      ? live.PrivateNote
      : withHubStatusNote(live.PrivateNote, noteText);
    if (!customField.length && note === (live.PrivateNote || "")) return true;

    // No delivery-ledger claim here: a status is state, not a message. The
    // "already shows this" checks above make the write idempotent, and a
    // once-per-text claim would stop an invoice returning to an earlier
    // status (error -> "Pending - sending to NRS" on a resubmit).
    const res = await fetch(`${baseUrl}/v3/company/${realmId}/${entity.toLowerCase()}?minorversion=65`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        Id: qboInvoiceId,
        SyncToken: live.SyncToken || "0",
        sparse: true,
        ...(customField.length ? { CustomField: customField } : { PrivateNote: note }),
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.warn(`QBO status not updated for ${entity} ${qboInvoiceId} (${res.status}): ${body.slice(0, 300)}`);
      return false;
    }
    return true;
  } catch (e: any) {
    console.warn(`QBO status field not updated for ${entity} ${qboInvoiceId}: ${e?.message}`);
    return false;
  }
}

/**
 * Performs Ledger Writeback (sparse update) to QBO to record the IRN and QR Code URL on the invoice.
 */
export async function writebackToQbo(
  tenantId: string,
  clientInvoiceId: string,
  irn: string,
  qrCodeUrl: string,
): Promise<any> {
  console.log(
    `Ledger Writeback: Writing back IRN & QR to QBO invoice ${clientInvoiceId} for tenant ${tenantId}`,
  );

  const accessToken = await getValidQboAccessToken(tenantId);
  const integration = await prisma.integration.findFirst({ where: { tenantId, sourceSystem: "QUICKBOOKS_ONLINE" } });

  if (!integration) {
    throw new Error(`Integration details not found for tenant ${tenantId}`);
  }

  const realmId = integration.companyId;
  const baseUrl = await getQboBaseUrl(tenantId);

  // The hub's business key is the QBO DocNumber, but QBO's API addresses
  // invoices by their immutable internal Id. Writing with the DocNumber would
  // update a different invoice (or fail), so resolve the stored QBO Id first.
  // Exact hub number first: a DocNumber like "45" can equal another record's
  // QBO Id (Invoice and CreditMemo Ids are separate sequences).
  const hubSelect = { id: true, clientInvoiceId: true, qboInvoiceId: true, invoiceType: true } as const;
  const hubInvoice =
    (await prisma.invoice.findFirst({ where: { tenantId, clientInvoiceId }, select: hubSelect })) ||
    (await prisma.invoice.findFirst({ where: { tenantId, qboInvoiceId: clientInvoiceId }, select: hubSelect }));
  const entity = qboEntityForInvoiceType(hubInvoice?.invoiceType);
  if (hubInvoice && !hubInvoice.qboInvoiceId) {
    throw new Error(`No QBO invoice Id on file for ${clientInvoiceId} (tenant ${tenantId}) - cannot write back safely`);
  }
  const qboId = hubInvoice?.qboInvoiceId || clientInvoiceId;
  const hubClientInvoiceId = hubInvoice?.clientInvoiceId || clientInvoiceId;

  // Fail loudly if the live invoice can't be read: a guessed SyncToken would be
  // rejected by QBO as a stale update anyway.
  const liveInvoice = await fetchSingleQboInvoice(tenantId, qboId, entity);
  const syncToken: string = liveInvoice.SyncToken || "0";

  // The same stamp can be delivered by a webhook and by archive reconciliation.
  // Claim the outlet before any outbound call so only one of them writes.
  const deliveryKey = `${entity}:${qboId}:${irn}:${qrCodeUrl}`;
  if (!(await claimWriteback(tenantId, qboId, "QBO_IRN", deliveryKey))) {
    console.log(`QBO writeback skipped for ${clientInvoiceId}: this stamp was already delivered.`);
    // A claim is released whenever the write fails, so a held one means it landed.
    await prisma.invoice.updateMany({
      where: { tenantId, clientInvoiceId: hubClientInvoiceId },
      data: { ledgerWritebackStatus: "SYNCED" },
    }).catch(() => {});
    return { skipped: true };
  }

  // 2. Primary writeback: PrivateNote. This field exists on every QBO plan and
  // needs no custom-field setup, so the IRN is always visible on the invoice
  // inside QuickBooks. Existing note text is preserved and the stamp is
  // appended once (re-runs do not duplicate it).
  const url = `${baseUrl}/v3/company/${realmId}/${entity.toLowerCase()}?minorversion=65`;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };

  // A base64 data URI would blow past PrivateNote's size limit and is
  // unreadable to a human, so the note carries a link: the hub's QR page
  // (open, print, download; no CittaEFS login), else CittaEFS's own link.
  // An IRN can be issued before CittaEFS sends the QR: say so rather than
  // point at an attachment that does not exist. The QR, when it arrives later,
  // is a new delivery (the key includes it) and replaces that line.
  const hasQr = Boolean(qrCodeUrl);
  const qrPage = qrLinkFor(hubInvoice?.id);
  const qrLine = !hasQr
    ? QBO_QR_PENDING_LINE
    : qrPage
      ? `QR code: ${qrPage}`
      : !qrCodeUrl.startsWith("data:")
        ? `Verify: ${qrCodeUrl}`
        : "QR code: attached to this invoice";
  const note = withQboStampNote(liveInvoice.PrivateNote, irn, qrLine);

  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ Id: qboId, SyncToken: syncToken, sparse: true, PrivateNote: note }),
  });

  if (!response.ok) {
    await releaseWriteback(tenantId, qboId, "QBO_IRN", deliveryKey);
    const errText = await response.text();
    throw new Error(
      `QBO Ledger Writeback sparse update failed (${response.status}): ${errText}`,
    );
  }

  const data = (await response.json()) as any;
  console.log(
    `QBO Ledger Writeback completed successfully for invoice ${clientInvoiceId}`,
  );

  // Update invoice writeback status locally
  await prisma.invoice.updateMany({
    where: { tenantId, clientInvoiceId: hubClientInvoiceId },
    data: { ledgerWritebackStatus: "SYNCED" },
  });

  // 3a. Best-effort: attach the QR image to the invoice (QBO Attachable API),
  // so it appears in the invoice's attachments panel. CittaEFS sends the QR as
  // a base64 PNG. Never fails the writeback.
  if (qrCodeUrl && qrCodeUrl.startsWith("data:image/")) {
    try {
      const png = Buffer.from(qrCodeUrl.slice(qrCodeUrl.indexOf(",") + 1), "base64");
      const form = new FormData();
      form.append(
        "file_metadata_0",
        new Blob([JSON.stringify({
          // IncludeOnSend: the QR goes out with the invoice when it is emailed from QuickBooks.
          AttachableRef: [{ EntityRef: { type: entity, value: String(qboId) }, IncludeOnSend: true }],
          FileName: `CittaEFS-QR-${irn.replace(/[^A-Za-z0-9_-]/g, "")}.png`,
          ContentType: "image/png",
        })], { type: "application/json" }),
        "metadata.json",
      );
      form.append("file_content_0", new Blob([png], { type: "image/png" }), "qr.png");
      const upRes = await fetch(`${baseUrl}/v3/company/${realmId}/upload?minorversion=65`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
        body: form,
      });
      const upText = await upRes.text().catch(() => "");
      // Intuit can answer 200 with a Fault inside the body (e.g. bad part names).
      if (!upRes.ok || /"Fault"|<Fault/i.test(upText)) {
        console.warn(`QBO QR attachment skipped for ${clientInvoiceId} (${upRes.status}): ${upText.slice(0, 300)}`);
      }
    } catch (e: any) {
      console.warn(`QBO QR attachment skipped for ${clientInvoiceId}: ${e?.message}`);
    }
  }

  // 3. Best-effort: also fill the company's IRN / QR custom fields, found by
  // their names (e.g. "IRN", "QR Code") so the order they were created in does
  // not matter. Failure here never fails the writeback (the note above already
  // carries the IRN).
  try {
    const fields = await resolveQboStampFields(liveInvoice, baseUrl, realmId, accessToken);
    const customFields: any[] = [];
    if (fields.irn) {
      customFields.push({ DefinitionId: fields.irn, Type: "StringType", StringValue: irn.slice(0, QBO_CUSTOM_FIELD_MAX) });
    }
    if (fields.qr) {
      customFields.push({ DefinitionId: fields.qr, Type: "StringType", StringValue: qrFieldValue(hasQr ? qrPage || qrCodeUrl : "").slice(0, QBO_CUSTOM_FIELD_MAX) });
    }
    customFields.push(...statusCustomField(fields, QBO_STATUS.stamped));
    if (!customFields.length) {
      console.warn(`QBO custom fields not written for ${clientInvoiceId}: no sales custom field named "IRN", "QR" or "Status" - IRN is in PrivateNote.`);
    } else {
      const newSyncToken = data?.[entity]?.SyncToken || syncToken; // attachments do not change the invoice SyncToken
      const cfRes = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ Id: qboId, SyncToken: newSyncToken, sparse: true, CustomField: customFields }),
      });
      if (!cfRes.ok) {
        const cfText = await cfRes.text().catch(() => "");
        console.warn(`QBO custom field writeback skipped for ${clientInvoiceId} (${cfRes.status}): ${cfText.slice(0, 300)} - IRN is in PrivateNote.`);
      } else {
        console.log(`QBO custom fields written for ${clientInvoiceId}: IRN -> field ${fields.irn ?? "none"}, QR -> field ${fields.qr ?? "none"}, Status -> field ${fields.status ?? "none"}`);
      }
    }
  } catch (e: any) {
    console.warn(`QBO custom field writeback skipped for ${clientInvoiceId}: ${e?.message}`);
  }

  // Reflect the stamped status on the source invoice even when the company has
  // no Status custom field (setQboInvoiceStatus falls back to PrivateNote).
  await setQboInvoiceStatus(tenantId, qboId, entity, QBO_STATUS.stamped);

  return data;
}

/**
 * Writes a validation / ingest problem back to QBO on the source invoice.
 *
 * QBO has no general-purpose chatter note API, so the invoice's PrivateNote is
 * used instead. The current note is fetched and appended to, and the update is
 * sparse so the invoice's business fields and SyncToken are preserved.
 */
export async function writebackProblemToQbo(
  tenantId: string,
  qboInvoiceId: string,
  problem: string,
  entity: QboTxnEntity = "Invoice",
): Promise<void> {
  const accessToken = await getValidQboAccessToken(tenantId);
  const integration = await prisma.integration.findFirst({
    where: { tenantId, sourceSystem: "QUICKBOOKS_ONLINE" },
  });
  if (!integration) {
    throw new Error(`Integration details not found for tenant ${tenantId}`);
  }

  const realmId = integration.companyId;
  const baseUrl = await getQboBaseUrl(tenantId);

  let syncToken = "0";
  let existingNote = "";
  let statusField: any[] = [];
  try {
    const rawInvoice = await fetchSingleQboInvoice(tenantId, qboInvoiceId, entity);
    syncToken = rawInvoice.SyncToken || "0";
    existingNote = rawInvoice.PrivateNote || "";
    const fields = await resolveQboStampFields(rawInvoice, baseUrl, realmId, accessToken);
    statusField = statusCustomField(fields, qboErrorStatus(problem));
  } catch (e: any) {
    console.warn(
      `Could not fetch latest QBO invoice ${qboInvoiceId} before problem writeback:`,
      e.message,
    );
  }

  const withProblem = [
    existingNote,
    problem,
  ]
    .filter(Boolean)
    .join("\n");
  // Without a Status field the hub's one status line lives in the note; keep
  // it in step so it never still says "Resubmitted" under a new rejection.
  const note = statusField.length ? withProblem : withHubStatusNote(withProblem, qboErrorStatus(problem));

  // A failing job retries several times. Post the reason once, not once per
  // attempt: the note and the status field must stay readable.
  const deliveryKey = `${entity}:${qboInvoiceId}:${problem}`;
  if (existingNote.includes(problem) ||
      !(await claimWriteback(tenantId, qboInvoiceId, "QBO_PROBLEM", deliveryKey))) {
    // Same reason as before (e.g. a resubmit failed the same way): the note is
    // not repeated, but the status must go back to the error from
    // "Resubmitted - stamp by ...". A no-op when it already shows it.
    await setQboInvoiceStatus(tenantId, qboInvoiceId, entity, qboErrorStatus(problem));
    return;
  }

  const url = `${baseUrl}/v3/company/${realmId}/${entity.toLowerCase()}?minorversion=65`;
  const where = { tenantId, OR: [{ qboInvoiceId }, { clientInvoiceId: qboInvoiceId }] };
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      Id: qboInvoiceId,
      SyncToken: syncToken,
      sparse: true,
      PrivateNote: note,
      ...(statusField.length ? { CustomField: statusField } : {}),
    }),
  });

  if (!response.ok) {
    await releaseWriteback(tenantId, qboInvoiceId, "QBO_PROBLEM", deliveryKey);
    const errText = await response.text();
    await prisma.invoice
      .updateMany({ where, data: { ledgerWritebackStatus: "FAILED" } })
      .catch(() => {});
    throw new Error(
      `QBO problem writeback failed (${response.status}): ${errText}`,
    );
  }

  // The note reached the client's ERP, so the writeback itself is done even
  // though the invoice is rejected in the Hub.
  await prisma.invoice
    .updateMany({ where, data: { ledgerWritebackStatus: "SYNCED" } })
    .catch(() => {});
}
