import Link from "next/link";
import { AdminShell } from "@/components/admin-shell";
import { Avatar, EmptyState, StatusPill, fmtDate } from "@/components/ui";
import { SaasNotInstalled, isSaasMissing, statusLabel } from "@/components/saas-ui";
import { getSql } from "@/lib/db";
import { listSubscriptions } from "@/lib/saas";

export const dynamic = "force-dynamic";

type SubscriptionListRow = Awaited<ReturnType<typeof listSubscriptions>>[number];

export default async function AdminSubscriptionsPage() {
  return (
    <AdminShell active="/admin/subscriptions" title="Subscriptions" subtitle="Every merchant subscription and its derived status." next="/admin/subscriptions">
      {() => <SubscriptionsBody />}
    </AdminShell>
  );
}

async function SubscriptionsBody() {
  let subscriptions: SubscriptionListRow[] | null = null;
  try {
    subscriptions = await listSubscriptions(getSql());
  } catch (e) {
    if (!isSaasMissing(e)) throw e;
  }
  if (subscriptions === null) return <SaasNotInstalled context="Subscriptions need the SaaS tables." />;

  if (subscriptions.length === 0) {
    return (
      <div className="card">
        <EmptyState
          title="No subscriptions yet"
          hint="Merchants without a subscription row keep legacy full access. Subscriptions appear here after a trial starts, an invoice is paid, or you transition a merchant from their detail page."
        />
      </div>
    );
  }
  return (
    <div className="card overflow-x-auto">
      <table className="w-full min-w-[820px] border-collapse">
        <thead>
          <tr className="border-b border-[var(--border)]">
            <th className="th">Merchant</th><th className="th">Plan</th><th className="th">Interval</th>
            <th className="th">Ends</th><th className="th">Status</th><th className="th"> </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--border)]">
          {subscriptions.map((s) => (
            <tr key={s.id} className="hover:bg-[var(--surface-2)]">
              <td className="td">
                <div className="flex items-center gap-3">
                  <Avatar name={s.merchant_name} className="h-9 w-9 text-xs" />
                  <div className="min-w-0">
                    <div className="truncate font-medium text-[var(--text)]">{s.merchant_name}</div>
                    <div className="truncate text-xs text-[var(--muted)]">{s.merchant_email}</div>
                  </div>
                </div>
              </td>
              <td className="td">{s.plan_name ?? "—"}</td>
              <td className="td text-[var(--muted)]">{s.billing_interval ? statusLabel(s.billing_interval) : "—"}</td>
              <td className="td whitespace-nowrap text-[var(--muted)]">
                {fmtDate(s.derived_status === "trialing" ? s.trial_ends_at : s.ends_at)}
              </td>
              <td className="td"><StatusPill status={s.derived_status} label={statusLabel(s.derived_status)} /></td>
              <td className="td text-right">
                <Link href={`/admin/subscriptions/${s.merchant_user_id}`} className="btn btn-secondary btn-sm">Manage</Link>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
