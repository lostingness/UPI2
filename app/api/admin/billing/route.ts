import { requireAdminConfirmed } from "@/lib/auth";
import { getSql } from "@/lib/db";
import { ApiError } from "@/lib/errors";
import { listAdminInvoices } from "@/lib/saas";
import { ok, handleError } from "@/lib/http";
export const dynamic = "force-dynamic";

// GET /api/admin/billing[?status=...] — all invoices, optionally filtered
// by status. Missing SaaS schema surfaces as the lib's 503.
export async function GET(req: Request) {
  try {
    await requireAdminConfirmed();
    const status = new URL(req.url).searchParams.get("status") ?? undefined;
    if (status !== undefined && !/^[a-z_]{1,32}$/.test(status)) {
      throw new ApiError(422, "The given data was invalid.", { status: ["Invalid status"] });
    }
    const sql = getSql();
    const invoices = await listAdminInvoices(sql, status);
    return ok({ invoices });
  } catch (e) { return handleError(e); }
}
