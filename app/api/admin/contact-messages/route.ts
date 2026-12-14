import { requireAdminConfirmed } from "@/lib/auth";
import { getSql } from "@/lib/db";
import { listContactMessages } from "@/lib/saas";
import { ok, handleError } from "@/lib/http";
export const dynamic = "force-dynamic";

// GET /api/admin/contact-messages — public contact-form submissions,
// newest first (lib order). Missing SaaS schema surfaces as the lib's 503.
export async function GET() {
  try {
    await requireAdminConfirmed();
    const sql = getSql();
    const messages = await listContactMessages(sql);
    return ok({ messages });
  } catch (e) { return handleError(e); }
}
