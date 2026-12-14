import Link from "next/link";
import { AdminShell } from "@/components/admin-shell";
import { EmptyState, StatusPill } from "@/components/ui";
import { PlanToggleButton } from "@/components/saas-forms";
import { SaasNotInstalled, entitlementRows, isSaasMissing, minorInr } from "@/components/saas-ui";
import { getSql } from "@/lib/db";
import { getPlanCatalogue, type PlanWithPrices } from "@/lib/saas";

export const dynamic = "force-dynamic";

export default async function AdminPlansPage() {
  return (
    <AdminShell active="/admin/plans" title="Plans" subtitle="Subscription plans merchants can buy." next="/admin/plans">
      {() => <PlansBody />}
    </AdminShell>
  );
}

// Fetched inside AdminShell's callback — only after the admin +
// password-confirm gate has passed.
async function PlansBody() {
  let plans: PlanWithPrices[] | null = null;
  try {
    plans = await getPlanCatalogue(getSql(), { includeInactive: true });
  } catch (e) {
    if (!isSaasMissing(e)) throw e;
  }
  if (plans === null) return <SaasNotInstalled context="Plans need the SaaS tables." />;

  const price = (plan: PlanWithPrices, interval: string) => {
    const p = plan.prices.find((x) => x.interval === interval && x.is_current);
    return p ? minorInr(p.amount_minor) : "—";
  };

  return (
    <>
      <div className="mb-4 flex justify-end">
        <Link href="/admin/plans/new" className="btn btn-primary">+ New plan</Link>
      </div>
      {plans.length === 0 ? (
        <div className="card">
          <EmptyState title="No plans yet" hint="Create the first plan — it will appear on the landing pricing section and the merchant subscription page.">
            <Link href="/admin/plans/new" className="btn btn-primary">Create plan</Link>
          </EmptyState>
        </div>
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full min-w-[820px] border-collapse">
            <thead>
              <tr className="border-b border-[var(--border)]">
                <th className="th">Plan</th><th className="th">Monthly</th><th className="th">Yearly</th>
                <th className="th">Limits</th><th className="th">Trial</th><th className="th">Status</th><th className="th"> </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)]">
              {plans.map((plan) => (
                <tr key={plan.id} className="hover:bg-[var(--surface-2)]">
                  <td className="td">
                    <div className="font-medium text-[var(--text)]">{plan.name}</div>
                    <div className="font-mono text-xs text-[var(--muted)]">{plan.slug}</div>
                  </td>
                  <td className="td tabular-nums">{price(plan, "monthly")}</td>
                  <td className="td tabular-nums">{price(plan, "yearly")}</td>
                  <td className="td text-[var(--muted)]">
                    {entitlementRows(plan.entitlements).map((r) => `${r.label}: ${r.value}`).join(" · ") || "Unlimited"}
                  </td>
                  <td className="td">{plan.trial_eligible ? "Eligible" : "—"}</td>
                  <td className="td">
                    <StatusPill status={plan.is_active ? "active" : "inactive"} label={plan.is_active ? "Active" : "Inactive"} />
                  </td>
                  <td className="td">
                    <span className="flex items-start justify-end gap-2">
                      <Link href={`/admin/plans/${plan.id}`} className="btn btn-secondary btn-sm">Edit</Link>
                      <PlanToggleButton planId={Number(plan.id)} isActive={Boolean(plan.is_active)} name={plan.name} />
                    </span>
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
