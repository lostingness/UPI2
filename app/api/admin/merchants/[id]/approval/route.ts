import { z } from "zod";
import { requireAdminConfirmed } from "@/lib/auth";
import { auditLog } from "@/lib/audit";
import { parseBody } from "@/lib/validate";
import { getSql } from "@/lib/db";
import { setMerchantApproval } from "@/lib/saas";
import { ok, handleError, readJson } from "@/lib/http";
import { getClientIp } from "@/lib/rate-limit";
import { parseIdParam } from "../../../../_saas-helpers";
export const dynamic = "force-dynamic";

const schema = z.object({ decision: z.enum(["approved", "rejected", "pending"]) });

// POST /api/admin/merchants/[id]/approval {decision} — set a merchant's
// approval status (sibling of the existing merchants/[id]/toggle route,
// which still owns enable/disable). On approve the lib starts a 14-day
// trial for a new merchant when a trial-eligible plan exists; grandfathered
// merchants with existing orders are never forced into awaiting_payment.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requireAdminConfirmed();
    const { id } = await params;
    const merchantId = parseIdParam(id);
    const data = parseBody(schema, await readJson(req));
    const sql = getSql();
    await setMerchantApproval(sql, admin.id, merchantId, data.decision);
    await auditLog(sql, admin.id, "saas_merchant_approval", "user", merchantId,
      { decision: data.decision }, getClientIp(req));
    return ok({ id: merchantId, approval_status: data.decision });
  } catch (e) { return handleError(e); }
}
