import { requireAdminConfirmed } from "@/lib/auth";
import { auditLog } from "@/lib/audit";
import { parseBody } from "@/lib/validate";
import { getSql } from "@/lib/db";
import { getBillingSettings, saveBillingSettings } from "@/lib/saas";
import { ok, handleError, readJson } from "@/lib/http";
import { getClientIp } from "@/lib/rate-limit";
import { billingSettingsSchema } from "../../../_saas-helpers";
export const dynamic = "force-dynamic";

// GET /api/admin/billing/settings — seller/tax/contact settings shown on
// invoices (defaults when no row saved yet; 503 when migration 019 absent).
export async function GET() {
  try {
    await requireAdminConfirmed();
    const sql = getSql();
    const settings = await getBillingSettings(sql);
    return ok({ settings });
  } catch (e) { return handleError(e); }
}

// POST /api/admin/billing/settings — save billing settings. Invoice
// requests are gated on these being complete (lib), so saving partial
// settings is allowed here but blocks new invoices until finished.
export async function POST(req: Request) {
  try {
    const admin = await requireAdminConfirmed();
    const data = parseBody(billingSettingsSchema, await readJson(req));
    const sql = getSql();
    const settings = await saveBillingSettings(sql, data);
    // Audit only the tax mode — legal address/GSTIN/contact details stay
    // out of the audit meta.
    await auditLog(sql, admin.id, "saas_billing_settings_saved", "billing_settings", null,
      { tax_mode: settings.tax_mode }, getClientIp(req));
    return ok({ settings });
  } catch (e) { return handleError(e); }
}
