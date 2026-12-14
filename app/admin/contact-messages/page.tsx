import { AdminShell } from "@/components/admin-shell";
import { EmptyState, fmtDateTime } from "@/components/ui";
import { SaasNotInstalled, isSaasMissing } from "@/components/saas-ui";
import { getSql } from "@/lib/db";
import { listContactMessages, type ContactMessageRow } from "@/lib/saas";

export const dynamic = "force-dynamic";

export default async function AdminContactMessagesPage() {
  return (
    <AdminShell active="/admin/contact-messages" title="Contact messages" subtitle="Messages sent from the public contact form." next="/admin/contact-messages">
      {() => <MessagesBody />}
    </AdminShell>
  );
}

async function MessagesBody() {
  let messages: ContactMessageRow[] | null = null;
  try {
    messages = await listContactMessages(getSql());
  } catch (e) {
    if (!isSaasMissing(e)) throw e;
  }
  if (messages === null) return <SaasNotInstalled context="Contact messages need the SaaS tables." />;
  if (messages.length === 0) {
    return (
      <div className="card">
        <EmptyState title="No contact messages yet" hint="Messages from the public /contact form will appear here." />
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {messages.map((m) => (
        <article key={m.id} className="card p-5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="text-sm font-medium text-[var(--text)]">{m.subject}</h2>
              <p className="mt-0.5 text-xs text-[var(--muted)]">
                {m.name} · <a href={`mailto:${m.email}`} className="font-medium text-[var(--accent-text)] hover:opacity-80">{m.email}</a>
              </p>
            </div>
            <time className="text-xs text-[var(--muted)]">{fmtDateTime(m.created_at)}</time>
          </div>
          <p className="mt-3 whitespace-pre-wrap text-sm leading-relaxed text-[var(--text)]">{m.message}</p>
        </article>
      ))}
    </div>
  );
}
