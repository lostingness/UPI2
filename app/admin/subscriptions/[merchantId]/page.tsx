import Link from "next/link";
import { notFound } from "next/navigation";
import { AdminShell } from "@/components/admin-shell";
import { Avatar, EmptyState, StatusPill, fmtDate, fmtDateTime } from "@/components/ui";
import { ApprovalButtons, SubscriptionTransitionForm } from "@/components/saas-forms";
import { SaasNotInstalled, entitlementRows, isSaasMissing, rowStr, statusLabel } from "@/components/saas-ui";
import { getSql } from "@/lib/db";
import { getMerchantSubscriptionDetail, getPlanCatalogue } from "@/lib/saas";

export const dynamic = "force-dynamic";

export default async function AdminSubscriptionDetailPage({ params }: { params: Promise<{ merchantId: string }> }) {
  const { merchantId } = await params;
  return (
    <AdminShell
      active="/admin/subscriptions" title="Merchant subscription"
      subtitle="Entitlement, approval, transitions and event history."
      next={`/admin/subscriptions/${merchantId}`}
    >
      {() => <DetailBody merchantId={merchantId} />}
    </AdminShell>
  );
}

async function DetailBody({ merchantId }: { merchantId: string }) {
  const id = Number(merchantId);
  if (!Number.isInteger(id) || id <= 0) notFound();
  const sql = getSql();
  let detail: Awaited<ReturnType<typeof getMerchantSubscriptionDetail>> = null;
  try {
    detail = await getMerchantSubscriptionDetail(sql, id);
  } catch (e) {
    if (isSaasMissing(e)) return <SaasNotInstalled context="Subscriptions need the SaaS tables." />;
    throw e;
  }
  if (!detail) notFound();
  const { merchant, entitlement, events } = detail;
  if (!entitlement.installed) return <SaasNotInstalled context="Subscriptions need the SaaS tables." />;

  let plans: { id: number; name: string }[] = [];
  try {
    plans = (await getPlanCatalogue(sql, { includeInactive: true })).map((p) => ({ id: Number(p.id), name: p.name }));
  } catch (e) {
    if (!isSaasMissing(e)) throw e;
  }
  const sub = entitlement.subscription;
  const approval = rowStr(merchant, "approval_status", "approvalStatus") || "approved";
  const name = rowStr(merchant, "business_name", "businessName", "name") || "Merchant";
  const limits = entitlementRows(entitlement.limits);

  return (
    <div className="space-y-4">
      <div className="card p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <Avatar name={name} />
            <div>
              <h2 className="text-base font-medium text-[var(--text)]">{name}</h2>
              <p className="text-sm text-[var(--muted)]">{rowStr(merchant, "email")}</p>
            </div>
          </div>
          <span className="flex flex-wrap gap-2">
            <StatusPill status={approval} label={`Approval: ${statusLabel(approval)}`} />
            <StatusPill status={entitlement.status} label={statusLabel(entitlement.status)} />
          </span>
        </div>
        <dl className="mt-5 grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
          <div><dt className="text-[var(--faint)]">Plan</dt><dd className="mt-1 font-medium text-[var(--text)]">{entitlement.planName}</dd></div>
          <div><dt className="text-[var(--faint)]">Interval</dt><dd className="mt-1 font-medium text-[var(--text)]">{sub?.billing_interval ? statusLabel(sub.billing_interval) : "—"}</dd></div>
          <div>
            <dt className="text-[var(--faint)]">{entitlement.status === "trialing" ? "Trial ends" : "Ends"}</dt>
            <dd className="mt-1 font-medium text-[var(--text)]">{fmtDate(entitlement.status === "trialing" ? sub?.trial_ends_at : sub?.ends_at)}</dd>
          </div>
          <div>
            <dt className="text-[var(--faint)]">Usage</dt>
            <dd className="mt-1 font-medium text-[var(--text)] tabular-nums">
              {entitlement.usage.monthlyOrders} orders this month · {entitlement.usage.activeAccounts} active accounts
            </dd>
          </div>
        </dl>
        {limits.length > 0 && (
          <ul className="mt-4 grid gap-2 border-t border-[var(--border)] pt-4 text-sm sm:grid-cols-2">
            {limits.map((l) => (
              <li key={l.label} className="flex items-center justify-between gap-3">
                <span className="text-[var(--muted)]">{l.label}</span>
                <span className="font-medium text-[var(--text)]">{l.value}</span>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-5 border-t border-[var(--border)] pt-4">
          <h3 className="mb-2 text-sm font-medium text-[var(--text)]">Merchant approval</h3>
          <p className="mb-3 text-xs leading-relaxed text-[var(--muted)]">
            Approving a new merchant starts a 14-day trial when a trial-eligible plan exists.
            Grandfathered merchants with existing orders are never forced into awaiting payment.
          </p>
          <ApprovalButtons merchantId={id} current={approval} />
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="card p-5 sm:p-6">
          <h2 className="card-title">Subscription transition</h2>
          <p className="mb-4 mt-1 text-xs leading-relaxed text-[var(--muted)]">
            Activate, extend, change plan, mark past due, suspend or cancel. Every transition
            writes an event row and is audit-logged.
          </p>
          <SubscriptionTransitionForm merchantId={id} plans={plans} />
        </div>
        <div className="card p-5 sm:p-6">
          <h2 className="card-title">Event history</h2>
          {events.length === 0 ? (
            <EmptyState title="No subscription events yet" hint="Transitions, trials and invoice settlements will be recorded here." />
          ) : (
            <ul className="mt-3 divide-y divide-[var(--border)]">
              {events.map((ev) => (
                <li key={ev.id} className="py-3 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-[var(--text)]">{statusLabel(ev.event_type)}</span>
                    <span className="text-xs text-[var(--muted)]">{fmtDateTime(ev.created_at)}</span>
                  </div>
                  <p className="mt-1 text-[var(--muted)]">
                    {ev.from_status ? `${statusLabel(ev.from_status)} → ` : ""}{statusLabel(ev.to_status)}
                    {ev.reason ? ` · ${ev.reason}` : ""}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <p className="text-sm">
        <Link href="/admin/subscriptions" className="font-medium text-[var(--accent-text)] hover:opacity-80">← All subscriptions</Link>
      </p>
    </div>
  );
}
