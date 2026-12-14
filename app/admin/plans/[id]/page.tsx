import Link from "next/link";
import { notFound } from "next/navigation";
import { AdminShell } from "@/components/admin-shell";
import { PlanForm } from "@/components/saas-forms";
import { SaasNotInstalled, isSaasMissing } from "@/components/saas-ui";
import { getSql } from "@/lib/db";
import { getPlanCatalogue, type PlanWithPrices } from "@/lib/saas";

export const dynamic = "force-dynamic";

export default async function AdminPlanEditPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <AdminShell active="/admin/plans" title="Edit plan" subtitle="Prices, limits and visibility." next={`/admin/plans/${id}`}>
      {() => <EditPlanBody id={id} />}
    </AdminShell>
  );
}

async function EditPlanBody({ id }: { id: string }) {
  const planId = Number(id);
  if (!Number.isInteger(planId) || planId <= 0) notFound();
  let plans: PlanWithPrices[] | null = null;
  try {
    plans = await getPlanCatalogue(getSql(), { includeInactive: true });
  } catch (e) {
    if (!isSaasMissing(e)) throw e;
  }
  if (plans === null) return <SaasNotInstalled context="Plans need the SaaS tables." />;
  const plan = plans.find((p) => Number(p.id) === planId);
  if (!plan) notFound();
  return (
    <div className="card max-w-3xl p-5 sm:p-6">
      <PlanForm plan={plan} />
      <p className="mt-4 text-sm">
        <Link href="/admin/plans" className="font-medium text-[var(--accent-text)] hover:opacity-80">← Back to plans</Link>
      </p>
    </div>
  );
}
