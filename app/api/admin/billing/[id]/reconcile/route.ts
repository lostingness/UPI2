import { z } from "zod";
import { requireAdminConfirmed } from "@/lib/auth";
import { auditLog } from "@/lib/audit";
import { parseBody } from "@/lib/validate";
import { getSql } from "@/lib/db";
import { reconcileInvoice } from "@/lib/saas";
import { ok, handleError, readJson } from "@/lib/http";
import { getClientIp } from "@/lib/rate-limit";
import { parseIdParam, positiveInt } from "../../../../_saas-helpers";
export const dynamic = "force-dynamic";

const schema = z
  .object({
    result: z.string().trim().min(1).max(32),
    note: z.string().trim().min(1).max(2000),
    payment_id: positiveInt.nullable().optional(),
    paymentId: positiveInt.nullable().optional(),
  })
  .transform((d) => ({
    result: d.result, note: d.note,
    payment_id: d.payment_id ?? d.paymentId ?? undefined,
  }));

// POST /api/admin/billing/[id]/reconcile {result, note, payment_id?} —
// record a reconciliation outcome for an invoice (optionally tied to one
// payment submission). Reconciliation records evidence; it never marks an
// invoice paid by itself.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requireAdminConfirmed();
    const { id } = await params;
    const invoiceId = parseIdParam(id);
    const data = parseBody(schema, await readJson(req));
    const sql = getSql();
    const record = await reconcileInvoice(
      sql, admin.id, invoiceId, data.result, data.note, data.payment_id,
    );
    await auditLog(sql, admin.id, "saas_invoice_reconciled", "invoice", invoiceId,
      { result: data.result, payment_id: data.payment_id ?? null }, getClientIp(req));
    return ok({ reconciled: true, record: record ?? null });
  } catch (e) { return handleError(e); }
}
