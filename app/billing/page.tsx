import Link from "next/link";
import { AppShell } from "@/components/layout";
import { DbNotConfigured, EmptyState, StatusPill, fmtDate } from "@/components/ui";
import { SaasNotInstalled, isSaasMissing, minorInr, statusLabel } from "@/components/saas-ui";
import { dbConfigured, getSessionSafe, requireUser } from "@/components/server-data";
import { getSql } from "@/lib/db";
import { getMerchantEntitlement, listMerchantInvoices, type InvoiceRow } from "@/lib/saas";

export const dynamic = "force-dynamic";

export default async function BillingPage() {
  const session = await getSessionSafe();
  const user = requireUser(session, "/billing");
  if (!dbConfigured()) {
    return (
      <AppShell user={user} active="/billing" title="Billing" subtitle="Your subscription invoices.">
        <DbNotConfigured context="The billing page needs the database." />
      </AppShell>
    );
  }
  const sql = getSql();
  const entitlement = await getMerchantEntitlement(sql, { id: user.id, role: user.role, is_active: user.isActive });
  let invoices: InvoiceRow[] | null = null;
  if (entitlement.installed) {
    try {
      invoices = await listMerchantInvoices(sql, user.id);
    } catch (e) {
      if (!isSaasMissing(e)) throw e;
    }
  }
  if (!entitlement.installed || invoices === null) {
    return (
      <AppShell user={user} active="/billing" title="Billing" subtitle="Your subscription invoices.">
        <SaasNotInstalled context="Invoices need the SaaS tables." />
      </AppShell>
    );
  }

  return (
    <AppShell
      user={user} active="/billing" title="Billing" subtitle="Your subscription invoices."
      actions={<Link href="/subscription" className="btn btn-secondary">View plans</Link>}
    >
      {invoices.length === 0 ? (
        <div className="card">
          <EmptyState title="No invoices yet" hint="When you choose a plan on the subscription page, its invoice will appear here.">
            <Link href="/subscription" className="btn btn-primary">View plans</Link>
          </EmptyState>
        </div>
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full min-w-[720px] border-collapse">
            <thead>
              <tr className="border-b border-[var(--border)]">
                <th className="th">Invoice</th><th className="th">Plan</th><th className="th">Total</th>
                <th className="th">Issued</th><th className="th">Due</th><th className="th">Status</th><th className="th"> </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)]">
              {invoices.map((inv) => (
                <tr key={inv.id} className="hover:bg-[var(--surface-2)]">
                  <td className="td font-mono text-[13px]">{inv.number ?? `#${inv.id}`}</td>
                  <td className="td">
                    {inv.plan_name ?? "—"}
                    <span className="text-[var(--muted)]"> · {statusLabel(inv.billing_interval)}</span>
                  </td>
                  <td className="td font-medium tabular-nums">{minorInr(inv.total_minor)}</td>
                  <td className="td whitespace-nowrap text-[var(--muted)]">{fmtDate(inv.issued_at)}</td>
                  <td className="td whitespace-nowrap text-[var(--muted)]">{fmtDate(inv.due_at)}</td>
                  <td className="td"><StatusPill status={inv.status} label={statusLabel(inv.status)} /></td>
                  <td className="td text-right">
                    <Link href={`/billing/${inv.id}`} className="btn btn-secondary btn-sm">
                      {["unpaid", "overdue"].includes(inv.status) ? "Pay" : "View"}
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </AppShell>
  );
}
