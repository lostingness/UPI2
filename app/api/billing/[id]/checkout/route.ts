import { requireMerchant } from "@/lib/auth";
import { getSql } from "@/lib/db";
import { startInvoiceCheckout } from "@/lib/saas";
import { ok, handleError } from "@/lib/http";
import { merchantArg, parseIdParam } from "../../../_saas-helpers";
export const dynamic = "force-dynamic";

// POST /api/billing/[id]/checkout — (re)start checkout for an existing
// invoice: manual UPI payee details, or a gateway order + pay URL when the
// admin's default account is an automatic provider. Ownership failure is
// the lib's 404.
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireMerchant();
    const { id } = await params;
    const sql = getSql();
    const checkout = await startInvoiceCheckout(sql, merchantArg(user), parseIdParam(id));
    return ok({ checkout });
  } catch (e) { return handleError(e); }
}
