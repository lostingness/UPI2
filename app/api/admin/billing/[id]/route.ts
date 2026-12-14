import { requireAdminConfirmed } from "@/lib/auth";
import { getSql } from "@/lib/db";
import { ApiError } from "@/lib/errors";
import { getAdminInvoice } from "@/lib/saas";
import { ok, handleError } from "@/lib/http";
import { parseIdParam } from "../../../_saas-helpers";
export const dynamic = "force-dynamic";

// GET /api/admin/billing/[id] — invoice with payment submissions and
// credit notes. Unknown invoice is 404.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireAdminConfirmed();
    const { id } = await params;
    const sql = getSql();
    const detail = await getAdminInvoice(sql, parseIdParam(id));
    if (!detail) throw new ApiError(404, "Not found");
    return ok({ ...detail, credit_notes: detail.creditNotes });
  } catch (e) { return handleError(e); }
}
