import Link from "next/link";
import { notFound } from "next/navigation";
import QRCode from "qrcode";
import { AppShell } from "@/components/layout";
import { CopyButton } from "@/components/forms";
import { DbNotConfigured, StatusPill, fmtDate, fmtDateTime } from "@/components/ui";
import {
  BillingPaymentSubmitForm, CancelBillingPaymentButton, CheckoutInvoiceButton,
} from "@/components/saas-forms";
import { SaasNotInstalled, isSaasMissing, minorInr, parseManualPayee, statusLabel } from "@/components/saas-ui";
import { dbConfigured, getSessionSafe, requireUser } from "@/components/server-data";
import { getSql } from "@/lib/db";
import { upiIntentUrl } from "@/lib/orders/intent";
import { getMerchantInvoice, type BillingPaymentRow, type InvoiceRow } from "@/lib/saas";

export const dynamic = "force-dynamic";

const PAYABLE = ["unpaid", "overdue"];
const CANCELLABLE_PAYMENT = ["pending", "pending_verification", "submitted"];

export default async function BillingInvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const invoiceId = Number(id);
  const session = await getSessionSafe();
  const user = requireUser(session, `/billing/${id}`);
  if (!dbConfigured()) {
    return (
      <AppShell user={user} active="/billing" title="Invoice" subtitle="Subscription invoice.">
        <DbNotConfigured context="This invoice needs the database." />
      </AppShell>
    );
  }
  if (!Number.isInteger(invoiceId) || invoiceId <= 0) notFound();

  let detail: { invoice: InvoiceRow; payments: BillingPaymentRow[] } | null = null;
  let notInstalled = false;
  try {
    detail = await getMerchantInvoice(getSql(), user.id, invoiceId);
  } catch (e) {
    if (isSaasMissing(e)) notInstalled = true;
    else throw e;
  }
  if (notInstalled) {
    return (
      <AppShell user={user} active="/billing" title="Invoice" subtitle="Subscription invoice.">
        <SaasNotInstalled context="Invoices need the SaaS tables." />
      </AppShell>
    );
  }
  // Another merchant's invoice is the same 404 as a nonexistent one.
  if (!detail) notFound();
  const { invoice, payments } = detail;
  const payable = PAYABLE.includes(invoice.status);
  const payee = payable ? parseManualPayee(invoice.manual_upi_payee) : null;

  // Manual UPI QR: exact invoice total to the configured payee, built with
  // the same intent helper as order QRs (manual provider omits `tr`).
  let qrDataUrl: string | null = null;
  let intent: string | null = null;
  if (payee) {
    intent = upiIntentUrl(
      {
        order_no: invoice.number ?? `invoice-${invoice.id}`,
        amount: (Number(invoice.total_minor) / 100).toFixed(2),
        note: invoice.number ?? `Invoice ${invoice.id}`,
        payable_amount: null,
      },
      { provider: "manual", upi_id: payee.upiId, payee_name: payee.payeeName || null },
    );
    qrDataUrl = await QRCode.toDataURL(intent, { width: 320, margin: 1, errorCorrectionLevel: "M" });
  }
  const taxRows = Object.entries(invoice.tax_breakdown ?? {})
    .filter(([, v]) => typeof v === "number" || typeof v === "string");

  return (
    <AppShell
      user={user} active="/billing"
      title={invoice.number ?? `Invoice #${invoice.id}`}
      subtitle={`${invoice.plan_name ?? "Subscription"} · ${statusLabel(invoice.billing_interval)}`}
      actions={<Link href="/billing" className="btn btn-secondary">← All invoices</Link>}
    >
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="card p-5 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <h2 className="card-title">Invoice details</h2>
            <StatusPill status={invoice.status} label={statusLabel(invoice.status)} />
          </div>
          <dl className="mt-4 space-y-2.5 text-sm">
            <div className="flex justify-between gap-3"><dt className="text-[var(--muted)]">Subtotal</dt><dd className="tabular-nums">{minorInr(invoice.subtotal_minor)}</dd></div>
            {taxRows.map(([k, v]) => (
              <div key={k} className="flex justify-between gap-3">
                <dt className="text-[var(--muted)]">{statusLabel(k)}</dt>
                <dd className="tabular-nums">{minorInr(v as number)}</dd>
              </div>
            ))}
            {taxRows.length === 0 && Number(invoice.tax_minor) > 0 && (
              <div className="flex justify-between gap-3"><dt className="text-[var(--muted)]">Tax</dt><dd className="tabular-nums">{minorInr(invoice.tax_minor)}</dd></div>
            )}
            <div className="flex justify-between gap-3 border-t border-[var(--border)] pt-2.5 font-medium text-[var(--text)]">
              <dt>Total</dt><dd className="tabular-nums">{minorInr(invoice.total_minor)}</dd>
            </div>
            <div className="flex justify-between gap-3"><dt className="text-[var(--muted)]">Issued</dt><dd>{fmtDate(invoice.issued_at)}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-[var(--muted)]">Due</dt><dd>{fmtDate(invoice.due_at)}</dd></div>
            {invoice.paid_at && (
              <div className="flex justify-between gap-3"><dt className="text-[var(--muted)]">Paid</dt><dd>{fmtDateTime(invoice.paid_at)}</dd></div>
            )}
          </dl>

          {invoice.status === "paid" && (
            <p className="mt-5 rounded-lg bg-emerald-500/10 px-4 py-3 text-sm text-emerald-700 dark:text-emerald-300 ring-1 ring-emerald-500/30">
              This invoice is paid. Your subscription is active — see{" "}
              <Link href="/subscription" className="font-medium underline underline-offset-4">your subscription</Link>.
            </p>
          )}
          {invoice.status === "pending_verification" && (
            <p className="mt-5 rounded-lg bg-sky-500/10 px-4 py-3 text-sm text-sky-700 dark:text-sky-300 ring-1 ring-sky-500/30">
              Your payment reference is being verified against the bank record. The subscription
              activates once an admin approves it — a submitted reference alone never marks it paid.
            </p>
          )}
          {payable && !payee && (
            <div className="mt-5">
              <p className="mb-3 text-sm text-[var(--muted)]">
                Start checkout to pay this invoice. If manual UPI is configured, the QR code and
                reference form will appear here.
              </p>
              <CheckoutInvoiceButton invoiceId={invoice.id} />
            </div>
          )}
        </div>

        {payable && payee && qrDataUrl && intent && (
          <div className="card p-5 sm:p-6">
            <h2 className="card-title">Pay by UPI</h2>
            <p className="mt-2 text-sm text-[var(--muted)]">
              Scan with any UPI app and pay exactly{" "}
              <span className="font-medium text-[var(--text)]">{minorInr(invoice.total_minor)}</span>
              {payee.payeeName ? <> to <span className="font-medium text-[var(--text)]">{payee.payeeName}</span></> : null}.
              Then submit the UPI reference below.
            </p>
            <div className="mt-4 flex flex-col items-center gap-3">
              {/* QR PNG data URL generated server-side from the intent. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={qrDataUrl} alt={`UPI QR code to pay ${minorInr(invoice.total_minor)}`} width={240} height={240} className="rounded-xl bg-white p-2 ring-1 ring-[var(--border)]" />
              <div className="flex w-full items-center gap-2">
                <code className="kbd min-w-0 flex-1 truncate">{payee.upiId}</code>
                <CopyButton text={payee.upiId} label="Copy UPI ID" />
              </div>
              <a href={intent} className="btn btn-secondary w-full sm:hidden">Open in UPI app</a>
            </div>
            <div className="mt-6 border-t border-[var(--border)] pt-5">
              <h3 className="mb-3 text-sm font-medium text-[var(--text)]">Already paid? Submit the reference</h3>
              <BillingPaymentSubmitForm invoiceId={invoice.id} />
            </div>
          </div>
        )}
      </div>

      {payments.length > 0 && (
        <div className="card mt-4 overflow-x-auto">
          <h2 className="card-title px-5 pt-5">Payment submissions</h2>
          <table className="mt-3 w-full min-w-[640px] border-collapse">
            <thead>
              <tr className="border-b border-[var(--border)]">
                <th className="th">Reference</th><th className="th">Reported paid</th>
                <th className="th">Status</th><th className="th">Note</th><th className="th"> </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)]">
              {payments.map((p) => (
                <tr key={p.id} className="hover:bg-[var(--surface-2)]">
                  <td className="td font-mono text-[13px]">{p.reference}</td>
                  <td className="td whitespace-nowrap text-[var(--muted)]">{fmtDateTime(p.reported_paid_at)}</td>
                  <td className="td"><StatusPill status={p.status} label={statusLabel(p.status)} /></td>
                  <td className="td text-[var(--muted)]">{p.rejection_reason ?? "—"}</td>
                  <td className="td text-right">
                    {CANCELLABLE_PAYMENT.includes(p.status) && <CancelBillingPaymentButton paymentId={Number(p.id)} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </AppShell>
  );
}
