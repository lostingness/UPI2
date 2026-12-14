import { requireMerchant } from "@/lib/auth";
import { getSql } from "@/lib/db";
import { listMerchantInvoices } from "@/lib/saas";
import { ok, handleError } from "@/lib/http";
export const dynamic = "force-dynamic";

// GET /api/billing — the merchant's own invoices, newest first (lib order).
// Missing SaaS schema surfaces as the lib's 503.
export async function GET() {
  try {
    const user = await requireMerchant();
    const sql = getSql();
    const invoices = await listMerchantInvoices(sql, user.id);
    return ok({ invoices });
  } catch (e) { return handleError(e); }
}
