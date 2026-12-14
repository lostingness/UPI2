import Link from "next/link";
import { AdminShell } from "@/components/admin-shell";
import { EmptyState, StatusPill, fmtDate } from "@/components/ui";
import { SaasNotInstalled, isSaasMissing, minorInr, statusLabel } from "@/components/saas-ui";
import { getSql } from "@/lib/db";
import { listAdminInvoices, type InvoiceRow } from "@/lib/saas";

export const dynamic = "force-dynamic";

const STATUSES = ["", "unpaid", "overdue", "pending_verification", "paid", "cancelled"];

export default async function AdminBillingPage({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const sp = await searchParams;
  const status = STATUSES.includes(sp.status ?? "") ? (sp.status ?? "") : "";
  return (
    <AdminShell active="/admin/billing" title="Billing" subtitle="Subscription invoices across all merchants." next="/admin/billing">
      {() => <BillingBody status={status} />}
    </AdminShell>
  );
}

async function BillingBody({ status }: { status: string }) {
  let invoices: InvoiceRow[] | null = null;
  try {
    invoices = await listAdminInvoices(getSql(), status || undefined);
  } catch (e) {
    if (!isSaasMissing(e)) throw e;
  }
  if (invoices === null) return <SaasNotInstalled context="Invoices need the SaaS tables." />;

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        {STATUSES.map((s) => (
          <Link
            key={s || "all"}
            href={s ? `/admin/billing?status=${s}` : "/admin/billing"}
            className={`rounded-full px-3 py-1.5 text-xs font-medium ring-1 ${status === s ? "bg-brand-600/20 text-brand-700 dark:text-brand-300 ring-brand-500/40" : "bg-[var(--surface-2)] text-[var(--muted)] ring-[var(--border)] hover:text-[var(--text)]"}`}
          >
            {s === "" ? "All" : statusLabel(s)}
          </Link>
        ))}
        <Link href="/admin/billing/settings" className="btn btn-secondary btn-sm ml-auto">Billing settings</Link>
      </div>
      {invoices.length === 0 ? (
        <div className="card">
          <EmptyState title="No invoices" hint={status ? `No ${statusLabel(status).toLowerCase()} invoices right now.` : "Invoices appear here when merchants choose a plan."} />
        </div>
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full min-w-[860px] border-collapse">
            <thead>
              <tr className="border-b border-[var(--border)]">
                <th className="th">Invoice</th><th className="th">Merchant</th><th className="th">Plan</th>
                <th className="th">Total</th><th className="th">Issued</th><th className="th">Due</th>
                <th className="th">Status</th><th className="th"> </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)]">
              {invoices.map((inv) => (
                <tr key={inv.id} className="hover:bg-[var(--surface-2)]">
                  <td className="td font-mono text-[13px]">{inv.number ?? `#${inv.id}`}</td>
                  <td className="td">
                    <div className="font-medium text-[var(--text)]">{inv.merchant_name ?? `#${inv.merchant_user_id}`}</div>
                    {inv.merchant_email && <div className="text-xs text-[var(--muted)]">{inv.merchant_email}</div>}
                  </td>
                  <td className="td">{inv.plan_name ?? "—"}<span className="text-[var(--muted)]"> · {statusLabel(inv.billing_interval)}</span></td>
                  <td className="td font-medium tabular-nums">{minorInr(inv.total_minor)}</td>
                  <td className="td whitespace-nowrap text-[var(--muted)]">{fmtDate(inv.issued_at)}</td>
                  <td className="td whitespace-nowrap text-[var(--muted)]">{fmtDate(inv.due_at)}</td>
                  <td className="td"><StatusPill status={inv.status} label={statusLabel(inv.status)} /></td>
                  <td className="td text-right">
                    <Link href={`/admin/billing/${inv.id}`} className="btn btn-secondary btn-sm">
                      {inv.status === "pending_verification" ? "Review" : "View"}
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
