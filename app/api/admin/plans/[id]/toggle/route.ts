import { requireAdminConfirmed } from "@/lib/auth";
import { auditLog } from "@/lib/audit";
import { getSql } from "@/lib/db";
import { togglePlan } from "@/lib/saas";
import { ok, handleError } from "@/lib/http";
import { getClientIp } from "@/lib/rate-limit";
import { parseIdParam } from "../../../../_saas-helpers";
export const dynamic = "force-dynamic";

// POST /api/admin/plans/[id]/toggle — flip a plan's is_active flag.
// Inactive plans disappear from the merchant catalogue; existing
// subscriptions are untouched.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requireAdminConfirmed();
    const { id } = await params;
    const planId = parseIdParam(id);
    const sql = getSql();
    await togglePlan(sql, planId);
    await auditLog(sql, admin.id, "saas_plan_toggled", "plan", planId, {}, getClientIp(req));
    return ok({ toggled: true });
  } catch (e) { return handleError(e); }
}
