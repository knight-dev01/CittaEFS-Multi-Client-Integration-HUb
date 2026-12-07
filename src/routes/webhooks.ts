import { Router } from "express";
import crypto from "crypto";
import { prisma } from "../lib/prisma";
import { generateSha256, safeAuditLogCreate } from "../lib/serverHelpers";
import { logger } from "../lib/logger";
import { broadcastEvent } from "../lib/eventBus";
import { fetchAndIngestSpecificQboInvoice } from "../services/qboService";
import { cittaEfsClient } from "../services/cittaEfsClient";
import { writeProblemBackToSourceErp } from "../lib/erpProblemWriteback";
import { dispatchMerchantWebhook } from "../services/merchantWebhook";
import { toEfsInvoiceNumber } from "../lib/efsInvoiceNumber";
import { pickWebhookInvoice, realQrCode } from "../lib/efsArchive";
import { hubInvoiceIdFrom } from "../lib/sourceErpTag";

const router = Router();

async function handleCittaEfsWebhook(req: any, res: any) {
  try {
    const signature = (req.headers["x-webhook-signature"] as string) || (req.headers["X-Webhook-Signature"] as string);
    const webhookId = (req.headers["x-webhook-id"] as string) || (req.headers["X-Webhook-Id"] as string);
    const webhookEvent = (req.headers["x-webhook-event"] as string) || (req.headers["X-Webhook-Event"] as string);
    const webhookSecret = (process.env.CITTAEFS_WEBHOOK_SECRET || process.env.CITTA_WEBHOOK_SECRET || "").trim();
    if (!webhookSecret) {
      logger.error(`[Webhook] CITTAEFS_WEBHOOK_SECRET is not configured — rejecting delivery`, {}, { requestId: (req as any).requestId });
      return res.status(503).json({ success: false, error: "Webhook receiver not configured" });
    }
    const raw = (req as any).rawBody ? (req as any).rawBody.toString("utf8") : JSON.stringify(req.body);
    const payloadString = raw;
    const hmacHex = crypto.createHmac("sha256", webhookSecret).update(payloadString).digest("hex");

    if (!signature) {
      return res.status(401).json({ success: false, error: "Webhook signature missing" });
    }
    const sigBuf = Buffer.from(String(signature).trim().toLowerCase());
    const expBuf = Buffer.from(hmacHex);
    const isValid = sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
    if (!isValid) {
      logger.warn(`[Webhook] Invalid signature`, { received: signature?.slice(0, 12) }, { requestId: (req as any).requestId });
      return res.status(401).json({ success: false, error: "Invalid webhook signature" });
    }

    // CittaEFS's X-Webhook-Id identifies the webhook subscription in its
    // payload (webhookMetadata.webhookId sits beside companyId and attempt), so
    // it can repeat across events. Deduplicate on the delivery itself instead:
    // subscription + event + invoice + IRN + status. The key is stored only
    // after the event is processed, so a delivery that failed here is retried.
    const body = req.body || {};
    const bodyData = body.data || body;
    const deliveryKey = generateSha256([
      webhookId || body.webhookMetadata?.webhookId || "",
      webhookEvent || body.event || body.eventType || bodyData.eventType || "",
      bodyData.invoiceNumber || body.invoiceNumber || "",
      bodyData.irn || body.irn || "",
      bodyData.status || body.status || "",
      bodyData.errorMessage || "",
      bodyData.paymentStatus || "",
    ].join("|"));
    const seen = await prisma.webhookDelivery.findUnique({ where: { webhookId: deliveryKey } }).catch(() => null);
    if (seen) {
      logger.info(`[Webhook] Duplicate delivery ignored`, { webhookId, event: webhookEvent }, { requestId: (req as any).requestId });
      return res.json({ status: "ACCEPTED", eventProcessed: false, duplicate: true });
    }

    logger.info(`[Webhook] CittaEFS event received`, { event: req.body?.event || req.body?.eventType, invoiceNumber: req.body?.data?.invoiceNumber || req.body?.invoiceNumber, irn: req.body?.data?.irn || req.body?.irn }, { requestId: (req as any).requestId });

    const event = req.body?.event || req.body?.eventType || req.body?.data?.eventType;
    const data = req.body?.data || req.body;
    const invoiceNumber = data?.invoiceNumber || req.body?.invoiceNumber || req.body?.clientInvoiceNumber;
    const irn = data?.irn || req.body?.irn;
    const status = data?.status || req.body?.status;
    const qrCode = data?.qrCode || data?.qr_code;
    const paymentStatus = data?.paymentStatus || data?.payment_status;
    const paymentReference = data?.paymentReference || data?.payment_reference;
    const errorMessage = data?.errorMessage || req.body?.errorMessage;

    // Never query with an empty OR: an empty clause matches every invoice.
    const lookupClauses: any[] = [];
    if (irn) lookupClauses.push({ irn });
    if (invoiceNumber) lookupClauses.push({ clientInvoiceId: invoiceNumber });
    // EFS echoes the ERP's original number as sourceNbr / documentNumber.
    const sourceNbr = data?.sourceNbr || data?.documentNumber;
    if (sourceNbr) lookupClauses.push({ clientInvoiceId: String(sourceNbr) });
    // The worker tags every submission with the hub's invoice id (metadata).
    const hubInvoiceId = hubInvoiceIdFrom(data);
    if (hubInvoiceId) lookupClauses.push({ id: hubInvoiceId });
    const candidates: any[] = lookupClauses.length
      ? await prisma.invoice.findMany({ where: { OR: lookupClauses }, orderBy: { createdAt: "desc" }, take: 20 })
      : [];
    // EFS's invoiceNumber is the A-Z/0-9 form of the ERP number ("INV-1001" was
    // sent as "INV1001"), so match on the same normalisation (expression-indexed).
    if (invoiceNumber) {
      const rows = await prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM invoices
        WHERE UPPER(regexp_replace(client_invoice_id, '[^A-Za-z0-9]', '', 'g')) = ${toEfsInvoiceNumber(invoiceNumber)}
        ORDER BY created_at DESC LIMIT 20`;
      const missing = rows.map(r => r.id).filter(id => !candidates.some(c => c.id === id));
      if (missing.length) candidates.push(...await prisma.invoice.findMany({ where: { id: { in: missing } } }));
    }
    const inv = pickWebhookInvoice(candidates, { irn, invoiceNumber, sourceNbr, hubInvoiceId });

    if (inv) {
      const updateData: any = {};
      const efsStatus = String(status || "").toUpperCase();
      const eventName = String(event || webhookEvent || "").toLowerCase();
      const stampedEvent =
        eventName === "invoice.signed" || eventName === "invoice.transmitted" ||
        efsStatus === "SIGNED" || efsStatus === "TRANSMITTED";
      const rejected =
        !stampedEvent &&
        (eventName === "invoice.validation.failed" ||
          /REJECT|FAIL/.test(efsStatus) ||
          Boolean(errorMessage));

      if (stampedEvent) {
        updateData.status = "APPROVED";
        if (irn) updateData.irn = irn;
        if (qrCode) updateData.qrCodeUrl = String(qrCode).startsWith("data:") ? qrCode : `data:image/png;base64,${qrCode}`;
      } else if (rejected) {
        updateData.status = "REJECTED";
      } else if (eventName === "invoice.payment.updated" || paymentStatus) {
        logger.info(`[Webhook] Payment update`, { invoiceNumber, irn, paymentStatus, paymentReference }, { requestId: (req as any).requestId });
      }
      // Other EFS states (DRAFT, QUEUED, invoice.created) mean "still being
      // processed": the hub's PENDING_NRS_STAMP already says that, and copying
      // them would turn a stamped invoice back to pending if events arrive out
      // of order.
      if (irn && !updateData.irn) updateData.irn = irn;
      if (qrCode && !updateData.qrCodeUrl) updateData.qrCodeUrl = String(qrCode).startsWith("data:") ? qrCode : `data:image/png;base64,${qrCode}`;
      // A stamped invoice stays stamped; a later failure event is logged only.
      if (inv.status === "APPROVED" && updateData.status === "REJECTED") delete updateData.status;
      if (updateData.irn) {
        // An IRN is unique: release it from any other row first (an earlier
        // mismatch), since this delivery names the invoice it belongs to.
        await prisma.invoice.updateMany({
          where: { irn: updateData.irn, NOT: { id: inv.id } },
          data: { irn: null, status: "PENDING_NRS_STAMP" },
        }).catch(() => {});
      }
      if (Object.keys(updateData).length) {
        await prisma.invoice.update({ where: { id: inv.id }, data: updateData });
      }

      // Write a plain-English problem note back to the source ERP when the
      // gateway rejects the invoice. The writeback functions set
      // ledgerWritebackStatus to SYNCED/FAILED themselves; failures are logged
      // and never block the webhook response.
      if (rejected && inv.status !== "APPROVED") {
        try {
          await writeProblemBackToSourceErp(
            {
              tenantId: inv.tenantId,
              sourceErp: inv.sourceErp,
              clientInvoiceId: inv.clientInvoiceId,
              qboInvoiceId: (inv as any).qboInvoiceId,
              odooInvoiceId: (inv as any).odooInvoiceId,
            },
            errorMessage || "CittaEFS rejected this invoice during validation.",
            { invoiceType: inv.invoiceType },
          );
        } catch (e) {
          logger.warn(`[Webhook] ERP problem writeback failed (non-blocking)`, { invoiceId: inv.id, error: (e as any)?.message }, { requestId: (req as any).requestId });
        }
        dispatchMerchantWebhook(inv.tenantId, inv.id, "invoice.rejected").catch(() => {});
        // Record the rejection so it is emailed to the client (EFS feedback email).
        // Skip repeats: an invoice already REJECTED was recorded on the first event.
        if (inv.status !== "REJECTED") {
          await prisma.validationError.create({
            data: {
              tenantId: inv.tenantId,
              clientInvoiceNumber: inv.clientInvoiceId,
              errorCategory: "GATEWAY_REJECTED",
              fieldAffected: "gateway",
              errorMessage: String(errorMessage || "CittaEFS rejected this invoice during validation.").slice(0, 4000),
              rawPayloadSample: JSON.stringify(req.body).slice(0, 2000),
              sourceErp: inv.sourceErp,
              status: "OPEN",
            },
          }).catch((e: any) => logger.warn(`[Webhook] Could not record rejection for feedback email`, { invoiceId: inv.id, error: e?.message }, { requestId: (req as any).requestId }));
        }
      }

      // The current CittaEFS submit contract returns no inline IRN; the stamp
      // arrives here asynchronously. Complete the ERP writeback + merchant
      // callback on the first signed/transmitted event (the reconciliation
      // cron performs the same recovery if this webhook never arrives).
      // No QR in this event: write the IRN and say the QR is still to come.
      // Never invent a verification link in its place.
      const qr = updateData.qrCodeUrl ? String(updateData.qrCodeUrl) : "";
      const stampedNow = Boolean(irn) && stampedEvent && inv.status !== "APPROVED";
      // CittaEFS can send the QR in a later event (signed, then transmitted).
      // Attach it to the ERP invoice when the stored one was missing.
      const lateQr =
        !stampedNow && Boolean(irn) && Boolean(qr) && inv.status === "APPROVED" &&
        inv.irn === irn && !realQrCode(inv.qrCodeUrl);
      if (stampedNow || lateQr) {
        const result = await cittaEfsClient
          .executeClientLedgerWriteback(inv.tenantId, inv.clientInvoiceId, irn, qr)
          .catch(() => ({ synced: false } as const));
        if (result.synced && !inv.sourceErp) {
          await prisma.invoice
            .update({ where: { id: inv.id }, data: { ledgerWritebackStatus: "SYNCED" } })
            .catch(() => {});
        }
      }
      if (stampedNow) {
        dispatchMerchantWebhook(inv.tenantId, inv.id, "invoice.authorized").catch(
          () => {},
        );
      }

      await safeAuditLogCreate(prisma, {
        tenantId: inv.tenantId,
        action: "WEBHOOK_RECEIVED",
        entityType: "INVOICE",
        entityRef: inv.clientInvoiceId,
        details: `Webhook event [${event || "invoice.payment_updated"}] processed. IRN: ${inv.irn}.`,
        sha256PayloadHash: generateSha256(JSON.stringify(req.body)),
        performedBy: "CittaEFS Gateway Webhook Listener",
        rawJson: req.body,
      });
    }

    await prisma.webhookDelivery.create({
      data: {
        webhookId: deliveryKey,
        eventType: String(webhookEvent || event || "unknown"),
        tenantId: inv?.tenantId || "unmatched",
        invoiceNumber: invoiceNumber || null,
        irn: irn || null,
        signature,
      },
    }).catch(() => {});
    if (!inv) {
      logger.warn(`[Webhook] No hub invoice matches this CittaEFS event`, { event, invoiceNumber, sourceNbr: data?.sourceNbr, irn }, { requestId: (req as any).requestId });
    } else {
      broadcastEvent({ type: "update", method: "WEBHOOK", path: "/cittaefs/webhook" });
    }

    res.json({ status: "ACCEPTED", eventProcessed: true });
  } catch (e: any) {
    logger.error(`[Webhook] CittaEFS handler error`, { error: e.message }, { requestId: (req as any).requestId });
    res.status(500).json({ error: e.message });
  }
}

router.post("/api/webhooks/cittaefs", handleCittaEfsWebhook);
router.post("/pay2/einvoicehookweb", handleCittaEfsWebhook);

router.post("/api/webhooks/qbo", async (req, res) => {
  try {
    const signature = req.headers["intuit-signature"] as string;
    if (!signature) {
      return res
        .status(401)
        .json({ success: false, error: "intuit-signature header missing" });
    }

    const verifierToken =
      process.env.QBO_WEBHOOK_VERIFIER ||
      process.env.QBO_CLIENT_SECRET ||
      "verifier_token_test";
    const rawBody =
      (req as any).rawBody || Buffer.from(JSON.stringify(req.body));
    const computedBase64 = crypto
      .createHmac("sha256", verifierToken)
      .update(rawBody)
      .digest("base64");

    const sigBuf = Buffer.from(signature, "utf8");
    const compBuf = Buffer.from(computedBase64, "utf8");
    const isValid =
      sigBuf.length === compBuf.length &&
      crypto.timingSafeEqual(sigBuf, compBuf);

    if (!isValid) {
      console.warn(`[QBO Webhook] Invalid signature. Received: ${signature}`);
      return res
        .status(401)
        .json({ success: false, error: "Invalid intuit-signature" });
    }

    const notifications = req.body?.eventNotifications || [];
    for (const notification of notifications) {
      const realmId = notification.realmId;
      const integration = await prisma.integration.findFirst({
        where: { companyId: realmId, sourceSystem: "QUICKBOOKS_ONLINE" },
      });

      if (integration) {
        const entities = notification.dataChangeEvent?.entities || [];
        for (const entity of entities) {
          if (
            (entity.name === "Invoice" || entity.name === "CreditMemo") &&
            (entity.operation === "Create" || entity.operation === "Update")
          ) {
            try {
              await fetchAndIngestSpecificQboInvoice(
                integration.tenantId,
                entity.id,
                entity.name,
              );
            } catch (err: any) {
              console.error(
                `[QBO Webhook] Ingest error for invoice ${entity.id}:`,
                err.message,
              );
            }
          }
        }
      }
    }

    // Send what was just ingested to CittaEFS now, not on the next 5s drain
    // tick (same as the Odoo webhook). runWorkerBatch coalesces overlapping calls.
    import("../workers/invoiceWorker")
      .then(({ runWorkerBatch }) => runWorkerBatch())
      .then((r) => { if (r.length > 0) broadcastEvent({ type: "update", method: "WORKER", path: "/queue/drain" }); })
      .catch((err) => logger.error("[QBO Webhook] worker drain failed", { err: err?.message }));

    res.status(200).json({ status: "ACCEPTED" });
  } catch (e: any) {
    console.error("[QBO Webhook Error]:", e);
    res.status(500).json({ error: e.message });
  }
});

// Odoo instant sync. Called by an Odoo automation rule ("Send Webhook
// Notification") the moment an invoice is posted. The URL token proves the
// caller; the body is only used for the record id — the invoice itself is
// re-read from Odoo over the tenant's authenticated JSON-RPC connection, so a
// forged body cannot inject invoice data. The 1-second poll still runs as a
// backstop, and ingestion is idempotent, so a duplicate call is harmless.
router.post("/api/webhooks/odoo/:tenantId", async (req: any, res) => {
  const tenantId = String(req.params.tenantId || "");
  const token = String(req.query.token || req.get("x-hub-token") || "");
  try {
    const {
      verifyOdooWebhookToken, fetchOdooInvoiceById, ingestOdooInvoice, writebackProblemToOdoo,
    } = await import("../services/odooService");
    if (!(await verifyOdooWebhookToken(tenantId, token))) {
      return res.status(401).json({ error: "Invalid webhook token" });
    }
    const integration = await prisma.integration.findFirst({ where: { tenantId, sourceSystem: "ODOO" } });
    if (!integration || integration.status !== "CONNECTED") {
      return res.status(409).json({ error: "Odoo is not connected for this workspace" });
    }

    const body = req.body || {};
    if (body._model && body._model !== "account.move") {
      return res.json({ received: true, ignored: `model ${body._model}` });
    }
    const moveId = Number(body._id ?? body.id);
    if (!Number.isInteger(moveId) || moveId <= 0) {
      return res.status(400).json({ error: "Missing record id (_id)" });
    }

    const move = await fetchOdooInvoiceById(tenantId, moveId);
    if (!move) {
      return res.json({ received: true, ignored: "not a posted customer invoice or credit note" });
    }

    try {
      const invoice = await ingestOdooInvoice(tenantId, move);
      broadcastEvent({ type: "update", method: "WEBHOOK", path: "/odoo/webhook" });
      const { runWorkerBatch } = await import("../workers/invoiceWorker");
      runWorkerBatch()
        .then((r) => { if (r.length > 0) broadcastEvent({ type: "update", method: "WORKER", path: "/queue/drain" }); })
        .catch((err) => logger.error("[Odoo Webhook] worker drain failed", { err: err?.message }));
      return res.json({ received: true, invoice: invoice?.clientInvoiceId || move.name, status: invoice?.status });
    } catch (e: any) {
      writebackProblemToOdoo(tenantId, String(moveId), e.message).catch(() => {});
      return res.status(422).json({ received: true, error: e.message });
    }
  } catch (e: any) {
    logger.error("[Odoo Webhook] failed", { err: e?.message, tenantId });
    return res.status(500).json({ error: e.message });
  }
});

export default router;
