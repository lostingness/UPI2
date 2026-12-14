import Link from "next/link";
import { notFound } from "next/navigation";
import { AdminShell } from "@/components/admin-shell";
import { EmptyState, StatusPill, fmtDate, fmtDateTime } from "@/components/ui";
import {
  ApproveBillingPaymentForm, CancelInvoiceForm, CreditNoteForm,
  ReconcileInvoiceForm, RejectBillingPaymentForm, VerifyCreditNoteRefundForm,
} from "@/components/saas-forms";
import { SaasNotInstalled, isSaasMissing, minorInr, statusLabel } from "@/components/saas-ui";
import { getSql } from "@/lib/db";
import { getAdminInvoice } from "@/lib/saas";

export const dynamic = "force-dynamic";

const PENDING_PAYMENT = ["pending", "pending_verification", "submitted"];
const CANCELLABLE_INVOICE = ["unpaid", "overdue", "pending_verification"];

export default async function AdminBillingDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <AdminShell
      active="/admin/billing" title="Invoice"
      subtitle="Verify payments against bank evidence, credit notes and reconciliation."
      next={`/admin/billing/${id}`}
    >
      {() => <DetailBody id={id} />}
    </AdminShell>
  );
}

async function DetailBody({ id }: { id: string }) {
  const invoiceId = Number(id);
  if (!Number.isInteger(invoiceId) || invoiceId <= 0) notFound();
  let detail: Awaited<ReturnType<typeof getAdminInvoice>> = null;
  try {
    detail = await getAdminInvoice(getSql(), invoiceId);
  } catch (e) {
    if (isSaasMissing(e)) return <SaasNotInstalled context="Invoices need the SaaS tables." />;
    throw e;
  }
  if (!detail) notFound();
  const { invoice, payments, creditNotes } = detail;
  const taxRows = Object.entries(invoice.tax_breakdown ?? {})
    .filter(([, v]) => typeof v === "number" || typeof v === "string");

  return (
    <div className="space-y-4">
      <div className="card p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-mono text-base font-medium text-[var(--text)]">{invoice.number ?? `Invoice #${invoice.id}`}</h2>
            <p className="mt-1 text-sm text-[var(--muted)]">
              {invoice.merchant_name ?? `Merchant #${invoice.merchant_user_id}`}
              {invoice.merchant_email ? ` · ${invoice.merchant_email}` : ""}
              {invoice.plan_name ? ` · ${invoice.plan_name}` : ""} · {statusLabel(invoice.billing_interval)}
            </p>
          </div>
          <StatusPill status={invoice.status} label={statusLabel(invoice.status)} />
        </div>
        <dl className="mt-4 grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
          <div><dt className="text-[var(--faint)]">Subtotal</dt><dd className="mt-1 font-medium tabular-nums">{minorInr(invoice.subtotal_minor)}</dd></div>
          <div><dt className="text-[var(--faint)]">Tax</dt><dd className="mt-1 font-medium tabular-nums">{minorInr(invoice.tax_minor)}</dd></div>
          <div><dt className="text-[var(--faint)]">Total</dt><dd className="mt-1 font-medium tabular-nums">{minorInr(invoice.total_minor)}</dd></div>
          <div>
            <dt className="text-[var(--faint)]">Issued / due</dt>
            <dd className="mt-1 font-medium">{fmtDate(invoice.issued_at)} / {fmtDate(invoice.due_at)}</dd>
          </div>
        </dl>
        {taxRows.length > 0 && (
          <p className="mt-3 text-xs text-[var(--muted)]">
            Tax breakdown: {taxRows.map(([k, v]) => `${statusLabel(k)} ${minorInr(v as number)}`).join(" · ")}
          </p>
        )}
        {invoice.paid_at && <p className="mt-2 text-sm text-[var(--muted)]">Paid {fmtDateTime(invoice.paid_at)}</p>}
        <p className="mt-3 text-sm">
          <Link href={`/admin/subscriptions/${invoice.merchant_user_id}`} className="font-medium text-[var(--accent-text)] hover:opacity-80">
            Merchant subscription →
          </Link>
        </p>
      </div>

      <div className="card p-5 sm:p-6">
        <h2 className="card-title">Payment submissions</h2>
        {payments.length === 0 ? (
          <EmptyState title="No payment submissions" hint="Merchant-submitted references and gateway settlements will appear here. Nothing is paid until verified." />
        ) : (
          <div className="mt-4 space-y-4">
            {payments.map((p) => (
              <div key={p.id} className="rounded-xl ring-1 ring-[var(--border)]">
                <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                  <div className="text-sm">
                    <span className="font-mono text-[13px] text-[var(--text)]">{p.reference}</span>
                    <span className="text-[var(--muted)]"> · reported {fmtDateTime(p.reported_paid_at)}</span>
                    {p.gateway_order_id ? <span className="text-[var(--muted)]"> · gateway order #{p.gateway_order_id}</span> : null}
                  </div>
                  <StatusPill status={p.status} label={statusLabel(p.status)} />
                </div>
                {p.rejection_reason && <p className="px-4 pb-3 text-sm text-[var(--muted)]">Rejection reason: {p.rejection_reason}</p>}
                {p.verified_paid_at && (
                  <p className="px-4 pb-3 text-sm text-[var(--muted)]">
                    Verified {fmtDateTime(p.verified_paid_at)}
                    {p.verified_amount_minor !== null ? ` · ${minorInr(p.verified_amount_minor)}` : ""}
                  </p>
                )}
                {PENDING_PAYMENT.includes(p.status) && (
                  <div className="grid gap-6 border-t border-[var(--border)] px-4 py-4 lg:grid-cols-2">
                    <div>
                      <h3 className="mb-3 text-sm font-medium text-[var(--text)]">Approve with bank evidence</h3>
                      <ApproveBillingPaymentForm
                        paymentId={Number(p.id)}
                        invoiceTotalMinor={Number(invoice.total_minor)}
                        reference={p.reference}
                      />
                    </div>
                    <div>
                      <h3 className="mb-3 text-sm font-medium text-[var(--text)]">Reject submission</h3>
                      <RejectBillingPaymentForm paymentId={Number(p.id)} />
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        {invoice.status === "paid" && (
          <div className="card p-5 sm:p-6">
            <h2 className="card-title">Issue credit note</h2>
            <p className="mb-4 mt-1 text-xs leading-relaxed text-[var(--muted)]">
              For refunds handled outside the gateway. Cumulative credits cannot exceed the invoice total.
            </p>
            <CreditNoteForm invoiceId={invoice.id} invoiceTotalMinor={Number(invoice.total_minor)} />
          </div>
        )}
        <div className="card p-5 sm:p-6">
          <h2 className="card-title">Reconcile</h2>
          <p className="mb-4 mt-1 text-xs leading-relaxed text-[var(--muted)]">
            Record a reconciliation outcome. Reconciliation records evidence — it never marks
            the invoice paid by itself.
          </p>
          <ReconcileInvoiceForm
            invoiceId={invoice.id}
            payments={payments.map((p) => ({ id: Number(p.id), reference: p.reference, status: p.status }))}
          />
        </div>
        {CANCELLABLE_INVOICE.includes(invoice.status) && (
          <div className="card p-5 sm:p-6">
            <h2 className="card-title">Cancel invoice</h2>
            <p className="mb-4 mt-1 text-xs leading-relaxed text-[var(--muted)]">
              Cancelling stops this invoice from being payable. The merchant can choose a plan
              again to get a fresh invoice.
            </p>
            <CancelInvoiceForm invoiceId={invoice.id} />
          </div>
        )}
      </div>

      {creditNotes.length > 0 && (
        <div className="card p-5 sm:p-6">
          <h2 className="card-title">Credit notes</h2>
          <div className="mt-4 space-y-4">
            {creditNotes.map((cn) => (
              <div key={cn.id} className="rounded-xl px-4 py-3 ring-1 ring-[var(--border)]">
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span className="font-medium text-[var(--text)]">
                    {cn.number ?? `Credit note #${cn.id}`} · {minorInr(cn.amount_minor)}
                  </span>
                  <StatusPill status={cn.refund_status} label={`Refund: ${statusLabel(cn.refund_status)}`} />
                </div>
                <p className="mt-1 text-sm text-[var(--muted)]">
                  {cn.reason}
                  {cn.external_refund_reference ? ` · refund ref ${cn.external_refund_reference}` : ""}
                  {cn.refund_verified_at ? ` · verified ${fmtDateTime(cn.refund_verified_at)}` : ""}
                </p>
                {!cn.refund_verified_at && (
                  <div className="mt-3 border-t border-[var(--border)] pt-3">
                    <VerifyCreditNoteRefundForm creditNoteId={Number(cn.id)} />
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
      <p className="text-sm">
        <Link href="/admin/billing" className="font-medium text-[var(--accent-text)] hover:opacity-80">← All invoices</Link>
      </p>
    </div>
  );
}
