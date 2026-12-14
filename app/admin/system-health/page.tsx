import Link from "next/link";
import { AdminShell } from "@/components/admin-shell";
import { StatCard, StatusPill } from "@/components/ui";
import { SaasNotInstalled, statusLabel } from "@/components/saas-ui";
import { dbConfigured, getInstallState } from "@/components/server-data";
import { getSql } from "@/lib/db";
import { getSaasAdminStats } from "@/lib/saas";

export const dynamic = "force-dynamic";

export default async function AdminSystemHealthPage() {
  return (
    <AdminShell active="/admin/system-health" title="System health" subtitle="Database, SaaS installation and billing queues." next="/admin/system-health">
      {() => <HealthBody />}
    </AdminShell>
  );
}

async function HealthBody() {
  const install = await getInstallState();
  // Fail-soft stats: installed:false + zeros while migration 019 is absent.
  let stats: Awaited<ReturnType<typeof getSaasAdminStats>> | null = null;
  if (dbConfigured()) {
    try {
      stats = await getSaasAdminStats(getSql());
    } catch {
      stats = null;
    }
  }
  const saasInstalled = stats?.installed === true;
  const byStatus = Object.entries(stats?.subscriptionsByStatus ?? {});

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <StatCard label="Database" value={dbConfigured() ? (install.dbUnreachable ? "Unreachable" : "Configured") : "Not configured"} hint="DATABASE_URL presence and reachability" />
        <StatCard label="Gateway installed" value={install.installed ? "Yes" : "No"} hint="Core tables and admin account" />
        <StatCard label="SaaS (migration 019)" value={saasInstalled ? "Installed" : "Not applied"} hint="Plans, subscriptions, invoices" />
        <StatCard label="Encryption key" value={process.env.ENCRYPTION_KEY ? "Set" : "Not set"} hint="Needed to decrypt stored provider credentials for automatic billing checkout; manual billing works without it" />
      </div>

      {!saasInstalled && <SaasNotInstalled context="SaaS billing tables are not present yet." />}

      {saasInstalled && stats && (
        <>
          <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
            <StatCard label="Plans" value={String(stats.plans)} hint="All plans, including inactive" />
            <StatCard label="Pending payments" value={String(stats.pendingPayments)} hint="Merchant references awaiting bank-evidence review" />
            <StatCard label="Unpaid invoices" value={String(stats.unpaidInvoices)} hint="Open invoices not yet paid" />
            <StatCard label="Contact messages" value={String(stats.contactMessages)} hint="From the public contact form" />
          </div>
          <div className="card p-5 sm:p-6">
            <h2 className="card-title">Subscriptions by status</h2>
            {byStatus.length === 0 ? (
              <p className="mt-2 text-sm text-[var(--muted)]">No subscription rows yet — merchants without one keep legacy full access.</p>
            ) : (
              <ul className="mt-3 flex flex-wrap gap-2">
                {byStatus.map(([status, count]) => (
                  <li key={status} className="inline-flex items-center gap-2">
                    <StatusPill status={status} label={statusLabel(status)} />
                    <span className="text-sm font-medium tabular-nums text-[var(--text)]">{count}</span>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-4 flex flex-wrap gap-x-4 gap-y-1 text-sm">
              <Link href="/admin/billing?status=pending_verification" className="font-medium text-[var(--accent-text)] hover:opacity-80">Review pending payments →</Link>
              <Link href="/admin/contact-messages" className="font-medium text-[var(--accent-text)] hover:opacity-80">Contact messages →</Link>
              <Link href="/api/health" className="font-medium text-[var(--accent-text)] hover:opacity-80">/api/health</Link>
            </p>
          </div>
        </>
      )}
    </div>
  );
}
