import { requireAdminConfirmed } from "@/lib/auth";
import { getSql, isDbConfigured, first, type Row, type Sql } from "@/lib/db";
import { getSaasAdminStats } from "@/lib/saas";
import { ok, handleError } from "@/lib/http";
export const dynamic = "force-dynamic";

// GET /api/admin/system-health — guarded operational probes. Every probe
// degrades on its own (false / null / zeros) instead of failing the whole
// response: this endpoint must never 500 just because the DB is down or
// migration 019 has not been applied yet. Auth failures still surface as
// 401/403. Env vars are reported as presence booleans only, never values.

async function probe<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try { return await fn(); } catch { return fallback; }
}

async function countRows(sql: Sql, table: "users" | "orders" | "payment_accounts"): Promise<number | null> {
  // Fixed table names only (no user input) — one probe per core table.
  const queries = {
    users: () => sql`SELECT COUNT(*) AS n FROM users`,
    orders: () => sql`SELECT COUNT(*) AS n FROM orders`,
    payment_accounts: () => sql`SELECT COUNT(*) AS n FROM payment_accounts`,
  } as const;
  return probe(async () => Number(first<Row>(await queries[table]())?.n ?? 0), null);
}

export async function GET() {
  try {
    await requireAdminConfirmed();

    const databaseConfigured = isDbConfigured();
    let databaseReachable = false;
    let saasInstalled = false;
    let saasStats: Awaited<ReturnType<typeof getSaasAdminStats>> | null = null;
    let counts: { users: number | null; merchants: number | null; orders: number | null; payment_accounts: number | null } =
      { users: null, merchants: null, orders: null, payment_accounts: null };

    if (databaseConfigured) {
      const sql = await probe(async () => getSql(), null);
      if (sql) {
        databaseReachable = await probe(async () => { await sql`SELECT 1 AS ok`; return true; }, false);
        if (databaseReachable) {
          // getSaasAdminStats is fail-soft in the lib (installed:false +
          // zeros pre-019); probe-guard anyway so a lib surprise degrades
          // to null stats instead of a 500.
          saasStats = await probe(() => getSaasAdminStats(sql), null);
          saasInstalled = saasStats?.installed === true;
          if (!saasInstalled) {
            // Cross-check the table directly in case stats shape changes.
            saasInstalled = await probe(async () => {
              const row = first<Row>(await sql`SELECT to_regclass('public.plans') AS reg`);
              return row?.reg != null;
            }, false);
          }
          counts = {
            users: await countRows(sql, "users"),
            merchants: await probe(async () =>
              Number(first<Row>(await sql`SELECT COUNT(*) AS n FROM users WHERE role = 'merchant'`)?.n ?? 0), null),
            orders: await countRows(sql, "orders"),
            payment_accounts: await countRows(sql, "payment_accounts"),
          };
        }
      }
    }

    const degraded = !databaseConfigured || !databaseReachable || !saasInstalled;
    return ok({
      status: degraded ? "degraded" : "ok",
      checked_at: new Date().toISOString(),
      database_configured: databaseConfigured,
      database_reachable: databaseReachable,
      saas_installed: saasInstalled,
      saas: saasStats ?? {
        installed: false, plans: 0, subscriptionsByStatus: {},
        pendingPayments: 0, unpaidInvoices: 0, contactMessages: 0,
      },
      counts,
      env: {
        DATABASE_URL: databaseConfigured,
        SESSION_SECRET: Boolean(process.env.SESSION_SECRET),
        // Presence only: automatic-provider billing checkout needs it to
        // decrypt stored credentials; manual billing works without it.
        ENCRYPTION_KEY: Boolean(process.env.ENCRYPTION_KEY),
        NODE_ENV: process.env.NODE_ENV ?? null,
      },
      runtime: "nextjs",
      application: "upi-gateway",
    });
  } catch (e) { return handleError(e); }
}
