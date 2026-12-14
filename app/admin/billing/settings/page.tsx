import Link from "next/link";
import { AdminShell } from "@/components/admin-shell";
import { BillingSettingsForm } from "@/components/saas-forms";
import { SaasNotInstalled, isSaasMissing } from "@/components/saas-ui";
import { getSql } from "@/lib/db";
import { getBillingSettings, type BillingSettings } from "@/lib/saas";

export const dynamic = "force-dynamic";

export default async function AdminBillingSettingsPage() {
  return (
    <AdminShell
      active="/admin/billing" title="Billing settings"
      subtitle="Seller, tax and payment details shown on invoices."
      next="/admin/billing/settings"
    >
      {() => <SettingsBody />}
    </AdminShell>
  );
}

async function SettingsBody() {
  let settings: BillingSettings | null = null;
  try {
    settings = await getBillingSettings(getSql());
  } catch (e) {
    if (!isSaasMissing(e)) throw e;
  }
  if (settings === null) return <SaasNotInstalled context="Billing settings need the SaaS tables." />;
  return (
    <div className="card max-w-3xl p-5 sm:p-6">
      <p className="mb-4 text-sm leading-relaxed text-[var(--muted)]">
        Invoice requests are blocked until the seller details and payment instructions are
        complete, so merchants never receive an invoice they cannot pay or identify.
      </p>
      <BillingSettingsForm initial={settings} />
      <p className="mt-4 text-sm">
        <Link href="/admin/billing" className="font-medium text-[var(--accent-text)] hover:opacity-80">← Back to billing</Link>
      </p>
    </div>
  );
}
