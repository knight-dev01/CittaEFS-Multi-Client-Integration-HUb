import { Router } from "express";
import { prisma } from "../lib/prisma";
import {
  getScopedTenantWhere,
  parsePagination,
} from "../lib/serverHelpers";
import { isValidCittaCode, getCittaCodeType } from "../data/referenceData";

// Real CittaEFS/NRS codes — bare numeric, no "HS-"/"SRV-" prefix.
function inferCittaCode(sku: string, desc: string): string {
  const text = `${sku} ${desc}`.toLowerCase();
  if (/gardening|garden|sod|rocks|rock|fountain|pump|sprinkler|landscap|trimming|trim|pest|control|lawn|concrete|design|lumber/.test(text)) return "8130"; // Landscape care and maintenance service activities
  if ((sku || "").toUpperCase().startsWith("SRV")) return "6209"; // Other information technology and computer service activities
  if (/laptop|notebook|macbook|computer|desktop|router|switch|\bserver\b/.test(text)) return "8471.30"; // Automatic data processing machines; portable
  return "UNMAPPED";
}

const router = Router();

router.get("/api/items/mappings", async (req: any, res) => {
  try {
    const queryTenantId = req.query.tenantId as string | undefined;
    const { skip, take, page, limit } = parsePagination(req);
    const where: any = { ...getScopedTenantWhere(req, queryTenantId) };
    // Same reason as /api/customers: search every row, not only the page on screen.
    const search = String(req.query.q || "").trim();
    if (search) {
      where.OR = [
        { clientSku: { contains: search, mode: "insensitive" } },
        { description: { contains: search, mode: "insensitive" } },
        { name: { contains: search, mode: "insensitive" } },
        { hsOrServiceCode: { contains: search, mode: "insensitive" } },
        { productCategory: { contains: search, mode: "insensitive" } },
      ];
    }
    const [total, rawItems] = await Promise.all([
      prisma.item.count({ where }),
      prisma.item.findMany({ where, skip, take, orderBy: { createdAt: "desc" } }),
    ]);
    // Item has no DB "status" column — the frontend expects MAPPED/UNMAPPED,
    // so compute it here from whether hsOrServiceCode is a real, currently-valid
    // code. Also fall back "name" to description/clientSku — auto-ingestion
    // (QBO/Odoo sync) has always only populated description, leaving name null.
    const items = rawItems.map((it: any) => ({
      ...it,
      name: it.name || it.description || it.clientSku,
      status: isValidCittaCode(it.hsOrServiceCode) ? "MAPPED" : "UNMAPPED",
    }));
    if (req.query.page !== undefined || req.query.limit !== undefined) {
      res.json({ data: items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
    } else {
      res.setHeader("X-Total-Count", String(total));
      res.json(items);
    }
  } catch (e: any) {
    console.error("[API Error] GET /api/items/mappings failed:", e);
    res.status(500).json({ success: false, error: "Internal server error" });
  }
});

router.post("/api/items/mappings", async (req, res) => {
  return res.status(403).json({ success: false, error: "Items are ERP-sourced and immutable in hub — edit in ERP (QBO/Odoo) and sync will re-ingest (only ValidationError resolve may patch hsOrServiceCode)" });
});

router.post("/api/items/mappings/auto-map", async (req, res) => {
  return res.status(403).json({ success: false, error: "Items are ERP-sourced and immutable — fix in ERP or via ValidationError resolve" });
});

router.put("/api/items/mappings/:id", async (req: any, res) => {
  return res.status(403).json({ success: false, error: "Items are ERP-sourced and immutable in hub — edit in ERP (QBO/Odoo)" });
});

router.delete("/api/items/mappings/:id", async (req: any, res) => {
  return res.status(403).json({ success: false, error: "Items are ERP-sourced and immutable in hub — delete in ERP" });
});

export default router;
