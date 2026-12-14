import { requireAdminConfirmed } from "@/lib/auth";
import { auditLog } from "@/lib/audit";
import { parseBody } from "@/lib/validate";
import { getSql } from "@/lib/db";
import { savePlan } from "@/lib/saas";
import { ok, handleError, readJson } from "@/lib/http";
import { getClientIp } from "@/lib/rate-limit";
import { parseIdParam, planSchema } from "../../../_saas-helpers";
export const dynamic = "force-dynamic";

// POST /api/admin/plans/[id] — save an existing plan. A price change
// retires the old current price row and inserts a new one (lib), so
// existing subscriptions/invoices keep the price they signed up at.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requireAdminConfirmed();
    const { id } = await params;
    const planId = parseIdParam(id);
    const data = parseBody(planSchema, await readJson(req));
    const sql = getSql();
    const plan = await savePlan(sql, { ...data, id: planId });
    await auditLog(sql, admin.id, "saas_plan_saved", "plan", planId,
      { name: plan.name, slug: plan.slug, is_active: plan.is_active }, getClientIp(req));
    return ok({ plan });
  } catch (e) { return handleError(e); }
}
