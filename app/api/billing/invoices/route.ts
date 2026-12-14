import { z } from "zod";
import { requireMerchant } from "@/lib/auth";
import { parseBody } from "@/lib/validate";
import { getSql } from "@/lib/db";
import { requestInvoice, startInvoiceCheckout } from "@/lib/saas";
import { ok, handleError, readJson } from "@/lib/http";
import { merchantArg, positiveInt } from "../../_saas-helpers";
export const dynamic = "force-dynamic";

const schema = z
  .object({ plan_price_id: positiveInt.optional(), planPriceId: positiveInt.optional() })
  .refine((d) => d.plan_price_id != null || d.planPriceId != null, {
    message: "plan_price_id is required", path: ["plan_price_id"],
  })
  .transform((d) => ({ plan_price_id: (d.plan_price_id ?? d.planPriceId) as number }));

// POST /api/billing/invoices {plan_price_id} — request an invoice for a
// plan price and start checkout (manual UPI instructions or gateway order,
// per the admin's default payment account). The lib dedupes an open
// invoice for the same price, so a retry after a checkout-start failure
// returns the same invoice instead of creating a second one. Nothing is
// marked paid here: settlement needs admin bank-evidence approval or a
// provider-verified gateway payment.
export async function POST(req: Request) {
  try {
    const user = await requireMerchant();
    const data = parseBody(schema, await readJson(req));
    const sql = getSql();
    const merchant = merchantArg(user);
    const invoice = await requestInvoice(sql, merchant, data.plan_price_id);
    const checkout = await startInvoiceCheckout(sql, merchant, Number(invoice.id));
    return ok({ invoice, checkout }, 201);
  } catch (e) { return handleError(e); }
}
