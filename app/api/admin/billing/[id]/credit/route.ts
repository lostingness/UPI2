import { z } from "zod";
import { requireAdminConfirmed } from "@/lib/auth";
import { auditLog } from "@/lib/audit";
import { parseBody } from "@/lib/validate";
import { getSql } from "@/lib/db";
import { issueCreditNote } from "@/lib/saas";
import { ok, handleError, readJson } from "@/lib/http";
import { getClientIp } from "@/lib/rate-limit";
import { parseIdParam, positiveInt } from "../../../../_saas-helpers";
export const dynamic = "force-dynamic";

const schema = z
  .object({
    amount_minor: positiveInt.optional(),
    amountMinor: positiveInt.optional(),
    external_refund_reference: z.string().trim().min(1).max(255).nullable().optional(),
    externalRefundReference: z.string().trim().min(1).max(255).nullable().optional(),
    reason: z.string().trim().min(1).max(1000),
  })
  .refine((d) => d.amount_minor != null || d.amountMinor != null, {
    message: "amount_minor is required", path: ["amount_minor"],
  })
  .transform((d) => ({
    amount_minor: (d.amount_minor ?? d.amountMinor) as number,
    external_refund_reference: d.external_refund_reference ?? d.externalRefundReference ?? null,
    reason: d.reason,
  }));

// POST /api/admin/billing/[id]/credit {amount_minor,
// external_refund_reference?, reason} — issue a credit note against a paid
// invoice. The lib enforces paid-only and cumulative credit <= invoice
// total. Issuing a note does not itself move money; the external refund
// is verified separately via credit-notes/[id]/verify-refund.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requireAdminConfirmed();
    const { id } = await params;
    const invoiceId = parseIdParam(id);
    const data = parseBody(schema, await readJson(req));
    const sql = getSql();
    const creditNote = await issueCreditNote(
      sql, admin.id, invoiceId, data.amount_minor, data.external_refund_reference, data.reason,
    );
    await auditLog(sql, admin.id, "saas_credit_note_issued", "credit_note",
      Number(creditNote.id),
      { invoice_id: invoiceId, amount_minor: data.amount_minor, reason: data.reason },
      getClientIp(req));
    return ok({ credit_note: creditNote, creditNote }, 201);
  } catch (e) { return handleError(e); }
}
