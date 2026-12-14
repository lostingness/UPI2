import { z } from "zod";
import { requireAdminConfirmed } from "@/lib/auth";
import { auditLog } from "@/lib/audit";
import { parseBody } from "@/lib/validate";
import { getSql } from "@/lib/db";
import { approveBillingPayment } from "@/lib/saas";
import { ok, handleError, readJson } from "@/lib/http";
import { getClientIp } from "@/lib/rate-limit";
import { parseIdParam, positiveInt } from "../../../../../_saas-helpers";
export const dynamic = "force-dynamic";

// Full upstream bank-evidence checklist. Booleans default false so a form
// that omits a check fails the lib's evidence gate instead of silently
// passing it.
const schema = z.object({
  bank_reference: z.string().trim().min(1).max(255),
  amount_minor: positiveInt,
  paid_at: z.string().trim().min(1).max(64),
  receiving_account: z.string().trim().min(1).max(120),
  bank_record_locator: z.string().trim().min(1).max(255),
  reason: z.string().trim().min(1).max(1000),
  evidence_source: z.string().trim().min(1).max(40),
  bank_record_checked: z.boolean().optional().default(false),
  reference_checked: z.boolean().optional().default(false),
  amount_checked: z.boolean().optional().default(false),
  date_checked: z.boolean().optional().default(false),
  receiving_account_checked: z.boolean().optional().default(false),
});

// POST /api/admin/billing/payments/[id]/approve — verify a merchant's
// manual payment submission against bank evidence and settle: the lib
// requires the amount to equal the invoice total and the reference to
// match, then activates/extends the subscription. Idempotent when the
// payment is already verified and the invoice paid. This (or a
// provider-verified gateway settlement) is the only path that marks a
// billing invoice paid — never the merchant's reference alone.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requireAdminConfirmed();
    const { id } = await params;
    const paymentId = parseIdParam(id);
    const evidence = parseBody(schema, await readJson(req));
    const sql = getSql();
    const subscription = await approveBillingPayment(sql, admin.id, paymentId, evidence);
    // Audit the decision + amount, not the bank evidence itself
    // (reference/locator/receiving account stay in the verification row).
    await auditLog(sql, admin.id, "saas_billing_payment_approved", "billing_payment", paymentId,
      { amount_minor: evidence.amount_minor, subscription_id: Number(subscription.id),
        merchant_id: Number(subscription.merchant_user_id), status: subscription.status },
      getClientIp(req));
    return ok({ subscription });
  } catch (e) { return handleError(e); }
}
