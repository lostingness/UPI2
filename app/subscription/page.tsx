import Link from "next/link";
import { AppShell } from "@/components/layout";
import { DbNotConfigured, EmptyState, StatusPill, fmtDate } from "@/components/ui";
import { ChoosePlanButton } from "@/components/saas-forms";
import { SaasNotInstalled, entitlementRows, isSaasMissing, minorInr, statusLabel } from "@/components/saas-ui";
import { dbConfigured, getSessionSafe, requireUser } from "@/components/server-data";
import { getSql } from "@/lib/db";
import { getMerchantEntitlement, getPlanCatalogue, type PlanWithPrices } from "@/lib/saas";

export const dynamic = "force-dynamic";

export default async function SubscriptionPage() {
  const session = await getSessionSafe();
  const user = requireUser(session, "/subscription");
  if (!dbConfigured()) {
    return (
      <AppShell user={user} active="/subscription" title="Subscription" subtitle="Your plan, limits and usage.">
        <DbNotConfigured context="The subscription page needs the database." />
      </AppShell>
    );
  }
  const sql = getSql();
  // Entitlement reads fail open pre-019 (installed:false, full access).
  const entitlement = await getMerchantEntitlement(sql, { id: user.id, role: user.role, is_active: user.isActive });
  if (!entitlement.installed) {
    return (
      <AppShell user={user} active="/subscription" title="Subscription" subtitle="Your plan, limits and usage.">
        <SaasNotInstalled context="Plans and subscriptions need the SaaS tables." />
        <p className="mt-4 text-sm text-[var(--muted)]">
          You currently have <span className="font-medium text-[var(--text)]">full access</span> — order
          creation and payment accounts are not limited while SaaS billing is not installed.
        </p>
      </AppShell>
    );
  }

  let plans: PlanWithPrices[] = [];
  try {
    plans = await getPlanCatalogue(sql);
  } catch (e) {
    if (!isSaasMissing(e)) throw e;
  }
  const sub = entitlement.subscription;
  const limits = entitlementRows(entitlement.limits);
  const blocked = ["expired", "suspended", "cancelled", "awaiting_payment", "pending", "rejected"].includes(entitlement.status);

  return (
    <AppShell user={user} active="/subscription" title="Subscription" subtitle="Your plan, limits and usage.">
      {blocked && (
        <div className="card mb-4 border-amber-500/30 p-4 text-sm text-amber-700 dark:text-amber-300">
          Your subscription is <span className="font-medium">{statusLabel(entitlement.status).toLowerCase()}</span> —
          new orders cannot be created until it is active again. Choose a plan below or check{" "}
          <Link href="/billing" className="font-medium underline underline-offset-4">your invoices</Link>.
        </div>
      )}

      <div className="card p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="card-title">Current plan</h2>
            <p className="mt-2 text-2xl font-medium text-[var(--text)]">{entitlement.planName}</p>
          </div>
          <StatusPill status={entitlement.status} label={statusLabel(entitlement.status)} />
        </div>
        <dl className="mt-5 grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <dt className="text-[var(--faint)]">Billing interval</dt>
            <dd className="mt-1 font-medium text-[var(--text)]">{sub?.billing_interval ? statusLabel(sub.billing_interval) : "—"}</dd>
          </div>
          <div>
            <dt className="text-[var(--faint)]">{entitlement.status === "trialing" ? "Trial ends" : "Current period ends"}</dt>
            <dd className="mt-1 font-medium text-[var(--text)]">
              {fmtDate(entitlement.status === "trialing" ? sub?.trial_ends_at : sub?.ends_at)}
            </dd>
          </div>
          <div>
            <dt className="text-[var(--faint)]">Orders this month</dt>
            <dd className="mt-1 font-medium text-[var(--text)] tabular-nums">{entitlement.usage.monthlyOrders}</dd>
          </div>
          <div>
            <dt className="text-[var(--faint)]">Active payment accounts</dt>
            <dd className="mt-1 font-medium text-[var(--text)] tabular-nums">{entitlement.usage.activeAccounts}</dd>
          </div>
        </dl>
        {limits.length > 0 && (
          <div className="mt-5 border-t border-[var(--border)] pt-4">
            <h3 className="text-sm font-medium text-[var(--text)]">Plan limits</h3>
            <ul className="mt-2 grid gap-2 text-sm sm:grid-cols-2">
              {limits.map((l) => (
                <li key={l.label} className="flex items-center justify-between gap-3">
                  <span className="text-[var(--muted)]">{l.label}</span>
                  <span className="font-medium text-[var(--text)]">{l.value}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        <p className="mt-5 text-sm">
          <Link href="/billing" className="font-medium text-[var(--accent-text)] hover:opacity-80">View invoices →</Link>
        </p>
      </div>

      <h2 className="mb-3 mt-8 text-base font-medium text-[var(--text)]">Available plans</h2>
      {plans.length === 0 ? (
        <div className="card">
          <EmptyState title="No plans available yet" hint="The admin has not published any plan. Your current access is unchanged." />
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {plans.map((plan) => {
            const prices = plan.prices.filter((p) => p.is_current && Number(p.amount_minor) >= 1);
            const rows = entitlementRows(plan.entitlements);
            const isCurrent = sub?.plan_id === plan.id;
            return (
              <div key={plan.id} className="card flex flex-col p-5">
                <div className="flex items-start justify-between gap-2">
                  <h3 className="text-base font-medium text-[var(--text)]">{plan.name}</h3>
                  {isCurrent && <StatusPill status="active" label="Current" />}
                  {!isCurrent && plan.trial_eligible && <StatusPill status="trialing" label="Trial eligible" />}
                </div>
                {plan.description && <p className="mt-1.5 text-sm leading-relaxed text-[var(--muted)]">{plan.description}</p>}
                {rows.length > 0 && (
                  <ul className="mt-4 space-y-1.5 text-sm">
                    {rows.map((r) => (
                      <li key={r.label} className="flex items-center justify-between gap-3">
                        <span className="text-[var(--muted)]">{r.label}</span>
                        <span className="font-medium text-[var(--text)]">{r.value}</span>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="mt-auto space-y-2 pt-5">
                  {prices.length === 0 ? (
                    <p className="text-sm text-[var(--muted)]">No purchasable price right now.</p>
                  ) : prices.map((price) => (
                    <ChoosePlanButton
                      key={price.id}
                      planPriceId={Number(price.id)}
                      label={`${isCurrent ? "Renew" : "Choose"} ${plan.name} — ${minorInr(price.amount_minor)}/${price.interval === "yearly" ? "year" : "month"}`}
                    />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
      <p className="mt-4 text-xs leading-relaxed text-[var(--muted)]">
        Choosing a plan creates an invoice. Your subscription activates only after the invoice
        payment is verified — a submitted UPI reference alone never marks it paid.
      </p>
    </AppShell>
  );
}
