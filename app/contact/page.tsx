import { PublicNav, SiteFooter } from "@/components/layout";
import { ContactForm } from "@/components/saas-forms";
import { SaasNotInstalled } from "@/components/saas-ui";
import { dbConfigured, getSessionSafe } from "@/components/server-data";
import { getSql } from "@/lib/db";
import { getSaasAdminStats } from "@/lib/saas";

export const dynamic = "force-dynamic";

export default async function ContactPage() {
  const user = await getSessionSafe();
  // Contact messages live in the SaaS tables (migration 019). Until they
  // exist, say so honestly instead of accepting a message we cannot store.
  let installed = false;
  if (dbConfigured()) {
    try {
      installed = (await getSaasAdminStats(getSql())).installed;
    } catch {
      installed = false;
    }
  }
  return (
    <div className="flex min-h-screen flex-col">
      <PublicNav user={user} />
      <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-10 sm:px-6">
        <div className="animate-rise">
          <h1 className="text-xl font-medium text-[var(--text)] sm:text-2xl">Contact us</h1>
          <p className="mt-1 text-sm text-[var(--muted)]">
            Questions about plans, billing or the gateway — send a message and we will reply by email.
          </p>
          <div className="mt-6">
            {installed ? (
              <div className="card p-6 sm:p-8"><ContactForm /></div>
            ) : (
              <SaasNotInstalled context="The contact form stores messages in the SaaS tables." />
            )}
          </div>
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}
