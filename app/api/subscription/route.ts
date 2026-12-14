import { requireMerchant } from "@/lib/auth";
import { getSql } from "@/lib/db";
import { ApiError } from "@/lib/errors";
import { getMerchantEntitlement, getPlanCatalogue, isMissingSaasSchema, type PlanWithPrices } from "@/lib/saas";
import { ok, handleError } from "@/lib/http";
import { entitlementArg } from "../_saas-helpers";
export const dynamic = "force-dynamic";

// GET /api/subscription — the merchant's entitlement plus the plan
// catalogue. Entitlement reads fail open (legacy_grandfathered) when
// migration 019 is not applied, so a missing catalogue degrades to an
// empty plan list with installed:false instead of a 503 page.
export async function GET() {
  try {
    const user = await requireMerchant();
    const sql = getSql();
    const entitlement = await getMerchantEntitlement(sql, entitlementArg(user));
    let plans: PlanWithPrices[] = [];
    try {
      plans = await getPlanCatalogue(sql);
    } catch (e) {
      if (!isMissingSaasSchema(e) && !(e instanceof ApiError && e.status === 503)) throw e;
    }
    return ok({ installed: entitlement.installed, entitlement, plans });
  } catch (e) { return handleError(e); }
}
