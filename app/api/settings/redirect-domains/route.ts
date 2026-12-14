import { requireMerchant } from "@/lib/auth";
import { redirectDomainsSchema, parseBody, parseRedirectDomains } from "@/lib/validate";
import { getSql } from "@/lib/db";
import { ok, handleError, readJson } from "@/lib/http";
export const dynamic = "force-dynamic";
export async function POST(req: Request) {
  try {
    const user = await requireMerchant();
    const body = await readJson(req);
    const data = parseBody(redirectDomainsSchema, body);
    // Strict hostname validation (upstream 243225c/1c221cf): an invalid
    // entry rejects the whole save and leaves the stored list unchanged.
    const hosts = parseRedirectDomains(data.redirect_domains);
    const sql = getSql();
    await sql`UPDATE users SET redirect_domains = ${JSON.stringify(hosts)}::jsonb, updated_at = NOW() WHERE id = ${user.id}`;
    return ok({ updated: true, redirect_domains: hosts });
  } catch (e) { return handleError(e); }
}
