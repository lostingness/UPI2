import { z } from "zod";
import { requireAdminConfirmed } from "@/lib/auth";
import { auditLog } from "@/lib/audit";
import { parseBody } from "@/lib/validate";
import { getSql } from "@/lib/db";
import { ApiError } from "@/lib/errors";
import { getMerchantSubscriptionDetail, transitionSubscription } from "@/lib/saas";
import { ok, handleError, readJson } from "@/lib/http";
import { getClientIp } from "@/lib/rate-limit";
import { parseIdParam, positiveInt } from "../../../_saas-helpers";
export const dynamic = "force-dynamic";

// GET /api/admin/subscriptions/[merchantId] — merchant, entitlement and
// subscription event history. Unknown merchant is 404.
export async function GET(_req: Request, { params }: { params: Promise<{ merchantId: string }> }) {
  try {
    await requireAdminConfirmed();
    const { merchantId } = await params;
    const sql = getSql();
    const detail = await getMerchantSubscriptionDetail(sql, parseIdParam(merchantId));
    if (!detail) throw new ApiError(404, "Not found");
    return ok(detail);
  } catch (e) { return handleError(e); }
}

const transitionSchema = z
  .object({
    action: z.enum(["activate", "suspend", "cancel", "extend", "plan", "past_due"]),
    reason: z.string().trim().min(1).max(1000).optional(),
    plan_id: positiveInt.optional(),
    planId: positiveInt.optional(),
    ends_at: z.string().trim().min(1).max(64).optional(),
    endsAt: z.string().trim().min(1).max(64).optional(),
  })
  .transform((d) => ({
    action: d.action,
    reason: d.reason ?? `Admin ${d.action}`,
    planId: d.plan_id ?? d.planId,
    endsAt: d.ends_at ?? d.endsAt,
  }));

// POST /api/admin/subscriptions/[merchantId] {action, reason, plan_id?,
// ends_at?} — activate|suspend|cancel|extend|plan|past_due. The lib writes
// the subscription event row and mirrors users.subscription_ends_at on
// activate/extend; targeting an admin account is the lib's 403.
export async function POST(req: Request, { params }: { params: Promise<{ merchantId: string }> }) {
  try {
    const admin = await requireAdminConfirmed();
    const { merchantId } = await params;
    const merchant = parseIdParam(merchantId);
    const data = parseBody(transitionSchema, await readJson(req));
    const sql = getSql();
    const subscription = await transitionSubscription(
      sql, admin.id, merchant, data.action, data.reason,
      { planId: data.planId, endsAt: data.endsAt },
    );
    await auditLog(sql, admin.id, "saas_subscription_transition", "subscription",
      Number(subscription.id),
      { merchant_id: merchant, action: data.action, reason: data.reason, status: subscription.status },
      getClientIp(req));
    return ok({ subscription });
  } catch (e) { return handleError(e); }
}
