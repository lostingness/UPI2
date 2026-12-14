import { z } from "zod";
import { requireAdminConfirmed } from "@/lib/auth";
import { auditLog } from "@/lib/audit";
import { parseBody } from "@/lib/validate";
import { getSql } from "@/lib/db";
import { rejectBillingPayment } from "@/lib/saas";
import { ok, handleError, readJson } from "@/lib/http";
import { getClientIp } from "@/lib/rate-limit";
import { parseIdParam } from "../../../../../_saas-helpers";
export const dynamic = "force-dynamic";

const schema = z.object({ reason: z.string().trim().min(1).max(1000) });

// POST /api/admin/billing/payments/[id]/reject {reason} — reject a manual
// payment submission (e.g. reference not found in the bank record). The
// invoice returns to unpaid/overdue per the lib; nothing is activated.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requireAdminConfirmed();
    const { id } = await params;
    const paymentId = parseIdParam(id);
    const data = parseBody(schema, await readJson(req));
    const sql = getSql();
    await rejectBillingPayment(sql, admin.id, paymentId, data.reason);
    await auditLog(sql, admin.id, "saas_billing_payment_rejected", "billing_payment", paymentId,
      { reason: data.reason }, getClientIp(req));
    return ok({ rejected: true });
  } catch (e) { return handleError(e); }
}
