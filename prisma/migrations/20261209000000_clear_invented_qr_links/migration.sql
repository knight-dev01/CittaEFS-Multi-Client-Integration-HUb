-- Before Dec 2026 the hub stored an invented "https://nrs.portal.gov/verify?..."
-- link as an invoice's QR code whenever CittaEFS had not sent a real one. That
-- link was never issued by CittaEFS or NRS. Clear it so the invoice honestly
-- shows "QR not yet received" until CittaEFS supplies the real QR. IRNs are
-- not touched: they only ever come from CittaEFS.
UPDATE "invoices"
SET "qr_code_url" = NULL
WHERE "qr_code_url" LIKE 'https://nrs.portal.gov/verify%';
