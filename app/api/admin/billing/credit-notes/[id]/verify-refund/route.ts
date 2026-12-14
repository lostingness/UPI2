import { z } from "zod";
import { requireAdminConfirmed } from "@/lib/auth";
import { auditLog } from "@/lib/audit";
import { parseBody } from "@/lib/validate";
import { getSql } from "@/lib/db";
import { verifyCreditNoteRefund } from "@/lib/saas";
import { ok, handleError, readJson } from "@/lib/http";
import { getClientIp } from "@/lib/rate-limit";
import { parseIdParam } from "../../../../../_saas-helpers";
export const dynamic = "force-dynamic";

const schema = z.object({
  refund_status: z.string().trim().min(1).max(24),
  refund_record_date: z.string().trim().min(1).max(64),
  refund_evidence_source: z.string().trim().min(1).max(40),
  refund_record_locator: z.string().trim().min(1).max(255),
  reason: z.string().trim().min(1).max(1000),
});

// POST /api/admin/billing/credit-notes/[id]/verify-refund — record that
// the external refund behind a credit note was checked against its
// evidence (bank record date/source/locator). Verification only; the
// refund itself happens outside the gateway.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requireAdminConfirmed();
    const { id } = await params;
    const creditNoteId = parseIdParam(id);
    const evidence = parseBody(schema, await readJson(req));
    const sql = getSql();
    const result = await verifyCreditNoteRefund(sql, admin.id, creditNoteId, evidence);
    await auditLog(sql, admin.id, "saas_credit_note_refund_verified", "credit_note", creditNoteId,
      { refund_status: evidence.refund_status }, getClientIp(req));
    return ok({ verified: true, credit_note: result ?? null });
  } catch (e) { return handleError(e); }
}
