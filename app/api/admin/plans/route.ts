import { requireAdminConfirmed } from "@/lib/auth";
import { auditLog } from "@/lib/audit";
import { parseBody } from "@/lib/validate";
import { getSql } from "@/lib/db";
import { getPlanCatalogue, savePlan } from "@/lib/saas";
import { ok, handleError, readJson } from "@/lib/http";
import { getClientIp } from "@/lib/rate-limit";
import { planSchema } from "../../_saas-helpers";
export const dynamic = "force-dynamic";

// GET /api/admin/plans — full catalogue including inactive plans.
// Missing SaaS schema surfaces as the lib's 503.
export async function GET() {
  try {
    await requireAdminConfirmed();
    const sql = getSql();
    const plans = await getPlanCatalogue(sql, { includeInactive: true });
    return ok({ plans });
  } catch (e) { return handleError(e); }
}

// POST /api/admin/plans — create a plan (monthly/yearly prices in minor
// units, entitlements as a feature map). Slug clash is the lib's 409.
export async function POST(req: Request) {
  try {
    const admin = await requireAdminConfirmed();
    const data = parseBody(planSchema, await readJson(req));
    const sql = getSql();
    const plan = await savePlan(sql, data);
    await auditLog(sql, admin.id, "saas_plan_created", "plan", Number(plan.id),
      { name: plan.name, slug: plan.slug }, getClientIp(req));
    return ok({ plan }, 201);
  } catch (e) { return handleError(e); }
}
