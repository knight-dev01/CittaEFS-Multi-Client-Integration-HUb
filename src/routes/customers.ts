import { Router } from "express";
import { prisma } from "../lib/prisma";
import {
  formatCustomer,
  getScopedTenantWhere,
  parsePagination,
} from "../lib/serverHelpers";

const router = Router();

// ==========================================
// 5. CUSTOMERS API (DB Backed)
// ==========================================
router.get("/api/customers", async (req: any, res) => {
  try {
    const queryTenantId = req.query.tenantId as string | undefined;
    const { skip, take, page, limit } = parsePagination(req);
    const where: any = { ...getScopedTenantWhere(req, queryTenantId) };
    // Free-text search is server-side on purpose: filtering only the current
    // page in the browser would silently miss rows on every other page.
    const search = String(req.query.q || "").trim();
    if (search) {
      where.OR = [
        { companyName: { contains: search, mode: "insensitive" } },
        { clientSystemCustId: { contains: search, mode: "insensitive" } },
        { taxId: { contains: search, mode: "insensitive" } },
        { email: { contains: search, mode: "insensitive" } },
        { cittaCustomerId: { contains: search, mode: "insensitive" } },
      ];
    }
    const [total, rawCustomers] = await Promise.all([
      prisma.customer.count({ where }),
      prisma.customer.findMany({ where, skip, take, orderBy: { createdAt: "desc" } }),
    ]);
    const customers = rawCustomers.map(formatCustomer);
    if (req.query.page !== undefined || req.query.limit !== undefined) {
      res.json({ data: customers, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
    } else {
      res.setHeader("X-Total-Count", String(total));
      res.json(customers);
    }
  } catch (e: any) {
    console.error("[API Error] GET /api/customers failed:", e);
    res.status(500).json({ success: false, error: "Internal server error" });
  }
});

router.post("/api/customers", async (req, res) => {
  // Immutable hub: customers are ERP-sourced (QBO/Odoo) — edit in ERP; hub listens via webhook/sync (read-only buffer)
  return res.status(403).json({ success: false, error: "Customers are ERP-sourced and immutable in hub — create/edit in ERP (QBO/Odoo) and sync will re-ingest" });
});

router.put("/api/customers/:id", async (req: any, res) => {
  return res.status(403).json({ success: false, error: "Customers are ERP-sourced and immutable in hub — edit in ERP (QBO/Odoo)" });
});

router.delete("/api/customers/:id", async (req: any, res) => {
  return res.status(403).json({ success: false, error: "Customers are ERP-sourced and immutable in hub — delete in ERP" });
});

export default router;
