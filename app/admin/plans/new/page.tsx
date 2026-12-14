import Link from "next/link";
import { AdminShell } from "@/components/admin-shell";
import { PlanForm } from "@/components/saas-forms";
import { SaasNotInstalled } from "@/components/saas-ui";
import { getSql } from "@/lib/db";
import { getSaasAdminStats } from "@/lib/saas";

export const dynamic = "force-dynamic";

export default async function AdminPlanNewPage() {
  return (
    <AdminShell active="/admin/plans" title="New plan" subtitle="Create a subscription plan." next="/admin/plans/new">
      {() => <NewPlanBody />}
    </AdminShell>
  );
}

async function NewPlanBody() {
  const stats = await getSaasAdminStats(getSql());
  if (!stats.installed) return <SaasNotInstalled context="Plans need the SaaS tables." />;
  return (
    <div className="card max-w-3xl p-5 sm:p-6">
      <PlanForm />
      <p className="mt-4 text-sm">
        <Link href="/admin/plans" className="font-medium text-[var(--accent-text)] hover:opacity-80">← Back to plans</Link>
      </p>
    </div>
  );
}
