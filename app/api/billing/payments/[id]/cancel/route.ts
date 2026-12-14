import { requireMerchant } from "@/lib/auth";
import { getSql } from "@/lib/db";
import { cancelBillingPayment } from "@/lib/saas";
import { ok, handleError } from "@/lib/http";
import { parseIdParam } from "../../../../_saas-helpers";
export const dynamic = "force-dynamic";

// POST /api/billing/payments/[id]/cancel — withdraw the merchant's own
// pending payment submission. Ownership failure is the lib's 404.
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireMerchant();
    const { id } = await params;
    const sql = getSql();
    await cancelBillingPayment(sql, user.id, parseIdParam(id));
    return ok({ cancelled: true });
  } catch (e) { return handleError(e); }
}
