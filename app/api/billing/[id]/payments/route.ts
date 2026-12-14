import { z } from "zod";
import { requireMerchant } from "@/lib/auth";
import { parseBody } from "@/lib/validate";
import { getSql } from "@/lib/db";
import { submitBillingPayment } from "@/lib/saas";
import { ok, handleError, readJson } from "@/lib/http";
import { parseIdParam } from "../../../_saas-helpers";
export const dynamic = "force-dynamic";

const schema = z
  .object({
    reference: z.string().trim().min(6).max(80).regex(/^[A-Za-z0-9-]+$/, "Reference must be letters, numbers and hyphens"),
    reported_paid_at: z.string().trim().min(1).max(64).optional(),
    reportedPaidAt: z.string().trim().min(1).max(64).optional(),
  })
  .refine((d) => d.reported_paid_at != null || d.reportedPaidAt != null, {
    message: "reported_paid_at is required", path: ["reported_paid_at"],
  })
  .transform((d) => ({
    reference: d.reference,
    reported_paid_at: (d.reported_paid_at ?? d.reportedPaidAt) as string,
  }));

// POST /api/billing/[id]/payments {reference, reported_paid_at} — the
// merchant reports a manual payment. This only creates a
// pending_verification submission; the invoice is NOT paid and the
// subscription does NOT activate until an admin approves it against bank
// evidence (or a provider-verified gateway settlement lands).
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireMerchant();
    const { id } = await params;
    const data = parseBody(schema, await readJson(req));
    const sql = getSql();
    const payment = await submitBillingPayment(
      sql, user.id, parseIdParam(id), data.reference, data.reported_paid_at,
    );
    return ok({ payment }, 201);
  } catch (e) { return handleError(e); }
}
