import { z } from "zod";
import { requireAdminConfirmed } from "@/lib/auth";
import { auditLog } from "@/lib/audit";
import { parseBody } from "@/lib/validate";
import { getSql } from "@/lib/db";
import { cancelInvoice } from "@/lib/saas";
import { ok, handleError, readJson } from "@/lib/http";
import { getClientIp } from "@/lib/rate-limit";
import { parseIdParam } from "../../../../_saas-helpers";
export const dynamic = "force-dynamic";

const schema = z.object({ reason: z.string().trim().min(1).max(1000).optional() });

// POST /api/admin/billing/[id]/cancel {reason?} — cancel an unpaid invoice.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requireAdminConfirmed();
    const { id } = await params;
    const invoiceId = parseIdParam(id);
    const data = parseBody(schema, await readJson(req));
    const reason = data.reason ?? "Cancelled by admin";
    const sql = getSql();
    await cancelInvoice(sql, admin.id, invoiceId, reason);
    await auditLog(sql, admin.id, "saas_invoice_cancelled", "invoice", invoiceId,
      { reason }, getClientIp(req));
    return ok({ cancelled: true });
  } catch (e) { return handleError(e); }
}
