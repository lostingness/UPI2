import { requireAdminConfirmed } from "@/lib/auth";
import { getSql } from "@/lib/db";
import { listSubscriptions } from "@/lib/saas";
import { ok, handleError } from "@/lib/http";
export const dynamic = "force-dynamic";

// GET /api/admin/subscriptions — every merchant subscription with merchant
// name/email and the derived status. Missing SaaS schema is the lib's 503.
export async function GET() {
  try {
    await requireAdminConfirmed();
    const sql = getSql();
    const subscriptions = await listSubscriptions(sql);
    return ok({ subscriptions });
  } catch (e) { return handleError(e); }
}
