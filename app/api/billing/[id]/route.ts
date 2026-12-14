import { requireMerchant } from "@/lib/auth";
import { getSql } from "@/lib/db";
import { ApiError } from "@/lib/errors";
import { getMerchantInvoice } from "@/lib/saas";
import { ok, handleError } from "@/lib/http";
import { parseIdParam } from "../../_saas-helpers";
export const dynamic = "force-dynamic";

// GET /api/billing/[id] — one of the merchant's invoices with its payment
// submissions. Not-owner and not-found are both 404.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireMerchant();
    const { id } = await params;
    const sql = getSql();
    const detail = await getMerchantInvoice(sql, user.id, parseIdParam(id));
    if (!detail) throw new ApiError(404, "Not found");
    return ok(detail);
  } catch (e) { return handleError(e); }
}
