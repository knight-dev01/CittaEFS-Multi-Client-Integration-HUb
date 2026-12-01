-- The Prisma schema and the Azure table snapshot both declare auto-enqueue ON,
-- but the original migration added this column with DEFAULT false. QBO
-- connections created before that divergence held every invoice in the preview
-- inbox, so the hub stored it but never submitted it to CittaEFS. Align the
-- database default and bring existing QBO connections with it. Odoo rows keep
-- their stored choice: this migration must not quietly bypass a preview gate.
ALTER TABLE "tenant_erps" ALTER COLUMN "auto_enqueue_qbo" SET DEFAULT true;
UPDATE "tenant_erps"
SET "auto_enqueue_qbo" = true
WHERE "auto_enqueue_qbo" = false AND "platform_type" = 'QuickBooks Online';

-- Idempotent delivery ledger shared by every outbound writeback outlet. A row
-- is claimed before the call and removed if the call fails, so a retry cannot
-- post the same note/message/callback/email twice.
CREATE TABLE IF NOT EXISTS "writeback_deliveries" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "scope_key" TEXT NOT NULL,
    "outlet" TEXT NOT NULL,
    "payload_key" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "writeback_deliveries_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "writeback_deliveries_tenant_scope_outlet_payload_key"
    ON "writeback_deliveries" ("tenant_id", "scope_key", "outlet", "payload_key");
CREATE INDEX IF NOT EXISTS "writeback_deliveries_tenant_created_idx"
    ON "writeback_deliveries" ("tenant_id", "created_at");
DO $writeback_deliveries_fk$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'writeback_deliveries_tenant_fkey'
    ) THEN
        ALTER TABLE "writeback_deliveries"
            ADD CONSTRAINT "writeback_deliveries_tenant_fkey"
            FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END
$writeback_deliveries_fk$;
