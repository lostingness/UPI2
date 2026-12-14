// SaaS client forms (migration 019 port) — plan form, subscription
// transition, billing submit/approve/reject, settings form, contact form,
// approval buttons. Built on the forms.tsx patterns (useApiForm, FieldError,
// FormMessage); every mutation goes through worker B's API routes, which
// audit admin actions server-side. A merchant-submitted reference only ever
// creates pending_verification — approval needs the bank-evidence checklist.
"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { FieldError, FormMessage, useApiForm } from "@/components/forms";
import { postApi } from "@/components/api";
import { inr } from "@/components/ui";
import type { BillingSettings, PlanWithPrices } from "@/lib/saas";

/** Checkout-start responses may be {kind, invoice} / {kind, payUrl} or a bare
 * invoice row — route the merchant to the gateway pay page or the invoice. */
function followCheckout(router: ReturnType<typeof useRouter>, data: unknown): boolean {
  const d = (data ?? {}) as Record<string, unknown>;
  const checkout = (d.checkout ?? {}) as Record<string, unknown>;
  const payUrl = (checkout.payUrl ?? checkout.pay_url ?? d.payUrl ?? d.pay_url) as string | undefined;
  if (payUrl) { window.location.href = payUrl; return true; }
  const invoice = (d.invoice ?? checkout.invoice ?? d) as Record<string, unknown>;
  const id = invoice?.id;
  if (id !== null && id !== undefined && String(id) !== "") {
    router.push(`/billing/${String(id)}`);
    router.refresh();
    return true;
  }
  return false;
}

export function ChoosePlanButton({ planPriceId, label }: { planPriceId: number; label: string }) {
  const router = useRouter();
  const form = useApiForm();
  return (
    <span className="inline-flex flex-col items-stretch gap-1">
      <button
        type="button" className="btn btn-primary w-full" disabled={form.pending}
        onClick={async () => {
          const res = await form.submit("/api/billing/invoices", { plan_price_id: planPriceId });
          if (res.ok && !followCheckout(router, res.data)) router.refresh();
        }}
      >
        {form.pending ? "Creating invoice…" : label}
      </button>
      {form.message && <span className="text-xs text-red-700 dark:text-red-400">{form.message}</span>}
    </span>
  );
}

export function CheckoutInvoiceButton({ invoiceId }: { invoiceId: number }) {
  const router = useRouter();
  const form = useApiForm();
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <button
        type="button" className="btn btn-primary" disabled={form.pending}
        onClick={async () => {
          const res = await form.submit(`/api/billing/${invoiceId}/checkout`, {});
          if (res.ok && !followCheckout(router, res.data)) router.refresh();
        }}
      >
        {form.pending ? "Starting checkout…" : "Pay this invoice"}
      </button>
      {form.message && <span className="text-xs text-red-700 dark:text-red-400">{form.message}</span>}
    </span>
  );
}

export function BillingPaymentSubmitForm({ invoiceId }: { invoiceId: number }) {
  const router = useRouter();
  const form = useApiForm();
  const [reference, setReference] = useState("");
  const [reportedPaidAt, setReportedPaidAt] = useState(() => {
    const d = new Date();
    d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
    return d.toISOString().slice(0, 16);
  });
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        const res = await form.submit(`/api/billing/${invoiceId}/payments`, {
          reference: reference.trim().toUpperCase(),
          reported_paid_at: reportedPaidAt ? new Date(reportedPaidAt).toISOString() : undefined,
        });
        if (res.ok) { setReference(""); router.refresh(); }
      }}
    >
      <FormMessage message={form.message} ok={form.ok} />
      {form.ok && (
        <p className="text-sm text-emerald-700 dark:text-emerald-300">
          Reference submitted. Your subscription activates only after an admin verifies the
          payment against the bank record — submitting a reference alone never marks it paid.
        </p>
      )}
      <div>
        <label htmlFor="bp-reference" className="label">UPI reference / UTR</label>
        <input
          id="bp-reference" required minLength={6} maxLength={80} pattern="[A-Za-z0-9-]{6,80}"
          placeholder="e.g. 402312345678" className="input font-mono text-[13px]"
          value={reference} onChange={(e) => setReference(e.target.value)}
        />
        <p className="help">6–80 characters, letters, digits and hyphens — exactly as shown in your UPI app.</p>
        <FieldError errors={form.errors} name="reference" />
      </div>
      <div>
        <label htmlFor="bp-paid-at" className="label">When did you pay?</label>
        <input
          id="bp-paid-at" type="datetime-local" required className="input"
          value={reportedPaidAt} onChange={(e) => setReportedPaidAt(e.target.value)}
        />
        <FieldError errors={form.errors} name="reported_paid_at" />
      </div>
      <button className="btn btn-primary w-full" disabled={form.pending}>
        {form.pending ? "Submitting…" : "Submit payment reference"}
      </button>
    </form>
  );
}

export function CancelBillingPaymentButton({ paymentId }: { paymentId: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="inline-flex flex-col items-end gap-1">
      <button
        type="button" className="btn btn-secondary btn-sm" disabled={busy}
        onClick={async () => {
          if (!window.confirm("Cancel this submitted payment reference?")) return;
          setBusy(true); setError(null);
          const res = await postApi(`/api/billing/payments/${paymentId}/cancel`, {});
          setBusy(false);
          if (res.ok) router.refresh();
          else setError(res.message ?? "Request failed");
        }}
      >
        {busy ? "…" : "Cancel submission"}
      </button>
      {error && <span className="text-xs text-red-700 dark:text-red-400">{error}</span>}
    </span>
  );
}

// ------------------------------------------------------------------ admin
export function PlanToggleButton({ planId, isActive, name }: { planId: number; isActive: boolean; name: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="inline-flex flex-col items-end gap-1">
      <button
        type="button" className="btn btn-secondary btn-sm" disabled={busy}
        onClick={async () => {
          if (!window.confirm(`${isActive ? "Deactivate" : "Activate"} plan "${name}"? This is audit-logged.`)) return;
          setBusy(true); setError(null);
          const res = await postApi(`/api/admin/plans/${planId}/toggle`, {});
          setBusy(false);
          if (res.ok) router.refresh();
          else setError(res.message ?? "Request failed");
        }}
      >
        {busy ? "…" : isActive ? "Deactivate" : "Activate"}
      </button>
      {error && <span className="text-xs text-red-700 dark:text-red-400">{error}</span>}
    </span>
  );
}

const rupees = (minor: number | string | null | undefined) =>
  minor === null || minor === undefined ? "" : String(Number(minor) / 100);
const toMinor = (v: string) => Math.round(Number(v || 0) * 100);

export function PlanForm({ plan }: { plan?: PlanWithPrices }) {
  const router = useRouter();
  const form = useApiForm();
  const current = (interval: string) =>
    plan?.prices.find((p) => p.interval === interval && p.is_current) ??
    plan?.prices.find((p) => p.interval === interval);
  const ent = (plan?.entitlements ?? {}) as Record<string, unknown>;
  const { monthly_orders, active_accounts, ...otherEnt } = ent;
  const [v, setV] = useState({
    name: plan?.name ?? "",
    slug: plan?.slug ?? "",
    description: plan?.description ?? "",
    trial_eligible: Boolean(plan?.trial_eligible),
    is_active: plan ? Boolean(plan.is_active) : true,
    sort_order: String(plan?.sort_order ?? 0),
    monthly: rupees(current("monthly")?.amount_minor),
    yearly: rupees(current("yearly")?.amount_minor),
    monthly_orders: monthly_orders === undefined || monthly_orders === null ? "" : String(monthly_orders),
    active_accounts: active_accounts === undefined || active_accounts === null ? "" : String(active_accounts),
    other_entitlements: Object.keys(otherEnt).length ? JSON.stringify(otherEnt, null, 2) : "",
  });
  const [jsonError, setJsonError] = useState<string | null>(null);
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setV((s) => ({ ...s, [k]: e.target.type === "checkbox" ? (e.target as HTMLInputElement).checked : e.target.value }));

  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        let other: Record<string, unknown> = {};
        if (v.other_entitlements.trim()) {
          try {
            other = JSON.parse(v.other_entitlements) as Record<string, unknown>;
            if (!other || typeof other !== "object" || Array.isArray(other)) throw new Error("not an object");
          } catch {
            setJsonError("Other entitlements must be a JSON object, e.g. {\"webhooks\": true}.");
            return;
          }
        }
        setJsonError(null);
        const entitlements: Record<string, unknown> = { ...other };
        if (v.monthly_orders.trim() !== "") entitlements.monthly_orders = Number(v.monthly_orders);
        if (v.active_accounts.trim() !== "") entitlements.active_accounts = Number(v.active_accounts);
        const body = {
          name: v.name.trim(),
          slug: v.slug.trim(),
          description: v.description.trim(),
          trial_eligible: v.trial_eligible,
          is_active: v.is_active,
          sort_order: Number(v.sort_order || 0),
          monthly_amount_minor: toMinor(v.monthly),
          yearly_amount_minor: toMinor(v.yearly),
          entitlements,
        };
        const res = await form.submit(plan ? `/api/admin/plans/${plan.id}` : "/api/admin/plans", body);
        if (res.ok) { router.push("/admin/plans"); router.refresh(); }
      }}
    >
      <FormMessage message={form.message} ok={form.ok} />
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="plan-name" className="label">Plan name</label>
          <input id="plan-name" required maxLength={120} className="input" value={v.name} onChange={set("name")} placeholder="e.g. Growth" />
          <FieldError errors={form.errors} name="name" />
        </div>
        <div>
          <label htmlFor="plan-slug" className="label">Slug</label>
          <input id="plan-slug" required maxLength={120} className="input font-mono text-[13px]" value={v.slug} onChange={set("slug")} placeholder="growth" />
          <p className="help">Unique, lowercase — used in URLs and records.</p>
          <FieldError errors={form.errors} name="slug" />
        </div>
      </div>
      <div>
        <label htmlFor="plan-desc" className="label">Description</label>
        <textarea id="plan-desc" rows={2} maxLength={1000} className="input" value={v.description} onChange={set("description")} placeholder="Shown on the pricing section and subscription page." />
        <FieldError errors={form.errors} name="description" />
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <div>
          <label htmlFor="plan-monthly" className="label">Monthly price (₹)</label>
          <input id="plan-monthly" type="number" min="0" step="0.01" className="input" value={v.monthly} onChange={set("monthly")} placeholder="499.00" />
          <FieldError errors={form.errors} name="monthly_amount_minor" />
        </div>
        <div>
          <label htmlFor="plan-yearly" className="label">Yearly price (₹)</label>
          <input id="plan-yearly" type="number" min="0" step="0.01" className="input" value={v.yearly} onChange={set("yearly")} placeholder="4990.00" />
          <FieldError errors={form.errors} name="yearly_amount_minor" />
        </div>
        <div>
          <label htmlFor="plan-sort" className="label">Sort order</label>
          <input id="plan-sort" type="number" className="input" value={v.sort_order} onChange={set("sort_order")} />
          <FieldError errors={form.errors} name="sort_order" />
        </div>
      </div>
      <p className="help">Changing a price retires the old price row and starts a new one — existing invoices keep the price they were issued at.</p>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="plan-mo" className="label">Orders per month limit</label>
          <input id="plan-mo" type="number" min="0" className="input" value={v.monthly_orders} onChange={set("monthly_orders")} placeholder="Blank = unlimited" />
          <FieldError errors={form.errors} name="entitlements" />
        </div>
        <div>
          <label htmlFor="plan-aa" className="label">Active payment accounts limit</label>
          <input id="plan-aa" type="number" min="0" className="input" value={v.active_accounts} onChange={set("active_accounts")} placeholder="Blank = unlimited" />
        </div>
      </div>
      <div>
        <label htmlFor="plan-other-ent" className="label">Other entitlements (JSON, optional)</label>
        <textarea id="plan-other-ent" rows={3} className="input font-mono text-[13px]" value={v.other_entitlements} onChange={set("other_entitlements")} placeholder='{"webhooks": true}' />
        {jsonError && <p className="mt-1.5 text-xs text-red-700 dark:text-red-400">{jsonError}</p>}
      </div>
      <div className="flex flex-wrap gap-6">
        <label className="flex items-center gap-2 text-sm text-[var(--text)]">
          <input type="checkbox" checked={v.trial_eligible} onChange={set("trial_eligible")} className="h-4 w-4" />
          Trial eligible (14-day trial on approval)
        </label>
        <label className="flex items-center gap-2 text-sm text-[var(--text)]">
          <input type="checkbox" checked={v.is_active} onChange={set("is_active")} className="h-4 w-4" />
          Active (visible for purchase)
        </label>
      </div>
      <button className="btn btn-primary" disabled={form.pending}>
        {form.pending ? "Saving…" : plan ? "Save plan" : "Create plan"}
      </button>
    </form>
  );
}

const TRANSITIONS: { value: string; label: string }[] = [
  { value: "activate", label: "Activate" },
  { value: "extend", label: "Extend" },
  { value: "plan", label: "Change plan" },
  { value: "past_due", label: "Mark past due" },
  { value: "suspend", label: "Suspend" },
  { value: "cancel", label: "Cancel" },
];

export function SubscriptionTransitionForm({ merchantId, plans }: {
  merchantId: number; plans: { id: number; name: string }[];
}) {
  const router = useRouter();
  const form = useApiForm();
  const [action, setAction] = useState("activate");
  const [reason, setReason] = useState("");
  const [planId, setPlanId] = useState("");
  const [endsAt, setEndsAt] = useState("");
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        const res = await form.submit(`/api/admin/subscriptions/${merchantId}`, {
          action,
          reason: reason.trim(),
          plan_id: action === "plan" && planId ? Number(planId) : undefined,
          ends_at: endsAt ? new Date(endsAt).toISOString() : undefined,
        });
        if (res.ok) { setReason(""); router.refresh(); }
      }}
    >
      <FormMessage message={form.message} ok={form.ok} />
      {form.ok && <p className="text-sm text-emerald-700 dark:text-emerald-300">Subscription updated and recorded in the event log.</p>}
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="st-action" className="label">Action</label>
          <select id="st-action" className="input" value={action} onChange={(e) => setAction(e.target.value)}>
            {TRANSITIONS.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
          </select>
          <FieldError errors={form.errors} name="action" />
        </div>
        {action === "plan" && (
          <div>
            <label htmlFor="st-plan" className="label">New plan</label>
            <select id="st-plan" required className="input" value={planId} onChange={(e) => setPlanId(e.target.value)}>
              <option value="">Choose a plan…</option>
              {plans.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <FieldError errors={form.errors} name="plan_id" />
          </div>
        )}
        {(action === "activate" || action === "extend") && (
          <div>
            <label htmlFor="st-ends" className="label">Ends at (optional)</label>
            <input id="st-ends" type="datetime-local" className="input" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
            <FieldError errors={form.errors} name="ends_at" />
          </div>
        )}
      </div>
      <div>
        <label htmlFor="st-reason" className="label">Reason</label>
        <textarea id="st-reason" required rows={2} maxLength={500} className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why is this change being made? Recorded in the subscription event log." />
        <FieldError errors={form.errors} name="reason" />
      </div>
      <button className="btn btn-primary" disabled={form.pending}>
        {form.pending ? "Applying…" : "Apply transition"}
      </button>
    </form>
  );
}

export function ApprovalButtons({ merchantId, current }: { merchantId: number; current?: string | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (decision: "approved" | "rejected" | "pending") => {
    if (!window.confirm(`Mark this merchant as ${decision}? This is audit-logged.`)) return;
    setBusy(decision); setError(null);
    const res = await postApi(`/api/admin/merchants/${merchantId}/approval`, { decision });
    setBusy(null);
    if (res.ok) router.refresh();
    else setError(res.message ?? "Request failed");
  };
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <span className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-success btn-sm" disabled={!!busy || current === "approved"} onClick={() => run("approved")}>
          {busy === "approved" ? "…" : "Approve"}
        </button>
        <button type="button" className="btn btn-danger btn-sm" disabled={!!busy || current === "rejected"} onClick={() => run("rejected")}>
          {busy === "rejected" ? "…" : "Reject"}
        </button>
        <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy || current === "pending"} onClick={() => run("pending")}>
          {busy === "pending" ? "…" : "Back to pending"}
        </button>
      </span>
      {error && <span className="text-xs text-red-700 dark:text-red-400">{error}</span>}
    </span>
  );
}

export function BillingSettingsForm({ initial }: { initial: BillingSettings }) {
  const router = useRouter();
  const form = useApiForm();
  const [v, setV] = useState({
    payment_instructions: initial.payment_instructions ?? "",
    legal_name: initial.legal_name ?? "",
    legal_address: initial.legal_address ?? "",
    gstin: initial.gstin ?? "",
    tax_mode: initial.tax_mode ?? "none",
    cgst_bps: String(initial.cgst_bps ?? 0),
    sgst_bps: String(initial.sgst_bps ?? 0),
    igst_bps: String(initial.igst_bps ?? 0),
    contact_email: initial.contact_email ?? "",
    contact_phone: initial.contact_phone ?? "",
  });
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
    setV((s) => ({ ...s, [k]: e.target.value }));
  const taxModes = ["none", "inclusive", "exclusive"];
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        const res = await form.submit("/api/admin/billing/settings", {
          payment_instructions: v.payment_instructions.trim(),
          legal_name: v.legal_name.trim(),
          legal_address: v.legal_address.trim(),
          gstin: v.gstin.trim(),
          tax_mode: v.tax_mode,
          cgst_bps: Number(v.cgst_bps || 0),
          sgst_bps: Number(v.sgst_bps || 0),
          igst_bps: Number(v.igst_bps || 0),
          contact_email: v.contact_email.trim(),
          contact_phone: v.contact_phone.trim(),
        });
        if (res.ok) router.refresh();
      }}
    >
      <FormMessage message={form.message} ok={form.ok} />
      {form.ok && <p className="text-sm text-emerald-700 dark:text-emerald-300">Billing settings saved.</p>}
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="bs-legal-name" className="label">Legal / seller name</label>
          <input id="bs-legal-name" className="input" value={v.legal_name} onChange={set("legal_name")} placeholder="Shown on invoices" />
          <FieldError errors={form.errors} name="legal_name" />
        </div>
        <div>
          <label htmlFor="bs-gstin" className="label">GSTIN (optional)</label>
          <input id="bs-gstin" className="input font-mono text-[13px]" value={v.gstin} onChange={set("gstin")} />
          <FieldError errors={form.errors} name="gstin" />
        </div>
      </div>
      <div>
        <label htmlFor="bs-legal-address" className="label">Legal address</label>
        <textarea id="bs-legal-address" rows={2} className="input" value={v.legal_address} onChange={set("legal_address")} />
        <FieldError errors={form.errors} name="legal_address" />
      </div>
      <div>
        <label htmlFor="bs-instructions" className="label">Payment instructions</label>
        <textarea id="bs-instructions" rows={3} className="input" value={v.payment_instructions} onChange={set("payment_instructions")} placeholder="How merchants should pay an invoice (e.g. pay the QR on the invoice page, then submit the UPI reference)." />
        <FieldError errors={form.errors} name="payment_instructions" />
      </div>
      <div className="grid gap-4 sm:grid-cols-4">
        <div>
          <label htmlFor="bs-tax-mode" className="label">Tax mode</label>
          <select id="bs-tax-mode" className="input" value={v.tax_mode} onChange={set("tax_mode")}>
            {[...new Set([v.tax_mode, ...taxModes])].filter(Boolean).map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
          <FieldError errors={form.errors} name="tax_mode" />
        </div>
        {([["cgst_bps", "CGST (bps)"], ["sgst_bps", "SGST (bps)"], ["igst_bps", "IGST (bps)"]] as const).map(([k, label]) => (
          <div key={k}>
            <label htmlFor={`bs-${k}`} className="label">{label}</label>
            <input id={`bs-${k}`} type="number" min="0" max="10000" className="input" value={v[k]} onChange={set(k)} />
            <p className="help">900 bps = 9%</p>
            <FieldError errors={form.errors} name={k} />
          </div>
        ))}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="bs-email" className="label">Contact email</label>
          <input id="bs-email" type="email" className="input" value={v.contact_email} onChange={set("contact_email")} />
          <FieldError errors={form.errors} name="contact_email" />
        </div>
        <div>
          <label htmlFor="bs-phone" className="label">Contact phone</label>
          <input id="bs-phone" className="input" value={v.contact_phone} onChange={set("contact_phone")} />
          <FieldError errors={form.errors} name="contact_phone" />
        </div>
      </div>
      <button className="btn btn-primary" disabled={form.pending}>
        {form.pending ? "Saving…" : "Save billing settings"}
      </button>
    </form>
  );
}

const EVIDENCE_CHECKS: { key: string; label: string }[] = [
  { key: "bank_record_checked", label: "Bank record checked" },
  { key: "reference_checked", label: "Reference matches the bank record" },
  { key: "amount_checked", label: "Amount matches the invoice total" },
  { key: "date_checked", label: "Payment date checked" },
  { key: "receiving_account_checked", label: "Receiving account checked" },
];

export function ApproveBillingPaymentForm({ paymentId, invoiceTotalMinor, reference }: {
  paymentId: number; invoiceTotalMinor: number; reference: string;
}) {
  const router = useRouter();
  const form = useApiForm();
  const [v, setV] = useState({
    bank_reference: reference,
    amount: String(invoiceTotalMinor / 100),
    paid_at: "",
    receiving_account: "",
    bank_record_locator: "",
    evidence_source: "",
    reason: "",
  });
  const [checks, setChecks] = useState<Record<string, boolean>>({});
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setV((s) => ({ ...s, [k]: e.target.value }));
  const allChecked = EVIDENCE_CHECKS.every((c) => checks[c.key]);
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        const res = await form.submit(`/api/admin/billing/payments/${paymentId}/approve`, {
          bank_reference: v.bank_reference.trim().toUpperCase(),
          amount_minor: toMinor(v.amount),
          paid_at: v.paid_at ? new Date(v.paid_at).toISOString() : undefined,
          receiving_account: v.receiving_account.trim(),
          bank_record_locator: v.bank_record_locator.trim(),
          evidence_source: v.evidence_source.trim(),
          reason: v.reason.trim(),
          ...Object.fromEntries(EVIDENCE_CHECKS.map((c) => [c.key, Boolean(checks[c.key])])),
        });
        if (res.ok) router.refresh();
      }}
    >
      <FormMessage message={form.message} ok={form.ok} />
      {form.ok && <p className="text-sm text-emerald-700 dark:text-emerald-300">Payment approved — the subscription is now active/extended.</p>}
      <div className="rounded-lg bg-amber-500/10 px-3 py-2.5 text-xs leading-relaxed text-amber-700 dark:text-amber-300 ring-1 ring-amber-500/30">
        Approve only against independent bank evidence. The amount must equal the invoice
        total ({inr(invoiceTotalMinor / 100)}) and the bank reference must match the
        merchant-submitted reference. This action is audit-logged with your identity.
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor={`ap-bank-ref-${paymentId}`} className="label">Bank reference</label>
          <input id={`ap-bank-ref-${paymentId}`} required minLength={6} maxLength={80} className="input font-mono text-[13px]" value={v.bank_reference} onChange={set("bank_reference")} />
          <FieldError errors={form.errors} name="bank_reference" />
        </div>
        <div>
          <label htmlFor={`ap-amount-${paymentId}`} className="label">Amount received (₹)</label>
          <input id={`ap-amount-${paymentId}`} type="number" min="0.01" step="0.01" required className="input" value={v.amount} onChange={set("amount")} />
          <FieldError errors={form.errors} name="amount_minor" />
        </div>
        <div>
          <label htmlFor={`ap-paid-at-${paymentId}`} className="label">Paid at</label>
          <input id={`ap-paid-at-${paymentId}`} type="datetime-local" required className="input" value={v.paid_at} onChange={set("paid_at")} />
          <FieldError errors={form.errors} name="paid_at" />
        </div>
        <div>
          <label htmlFor={`ap-account-${paymentId}`} className="label">Receiving account</label>
          <input id={`ap-account-${paymentId}`} required className="input" value={v.receiving_account} onChange={set("receiving_account")} placeholder="Account / UPI ID that received it" />
          <FieldError errors={form.errors} name="receiving_account" />
        </div>
        <div>
          <label htmlFor={`ap-locator-${paymentId}`} className="label">Bank record locator</label>
          <input id={`ap-locator-${paymentId}`} required className="input" value={v.bank_record_locator} onChange={set("bank_record_locator")} placeholder="e.g. statement date + line, or screenshot ref" />
          <FieldError errors={form.errors} name="bank_record_locator" />
        </div>
        <div>
          <label htmlFor={`ap-source-${paymentId}`} className="label">Evidence source</label>
          <input id={`ap-source-${paymentId}`} required maxLength={40} className="input" value={v.evidence_source} onChange={set("evidence_source")} placeholder="e.g. bank statement" />
          <FieldError errors={form.errors} name="evidence_source" />
        </div>
      </div>
      <fieldset className="space-y-2">
        <legend className="label">Evidence checklist — all required</legend>
        {EVIDENCE_CHECKS.map((c) => (
          <label key={c.key} className="flex items-center gap-2 text-sm text-[var(--text)]">
            <input
              type="checkbox" className="h-4 w-4" checked={Boolean(checks[c.key])}
              onChange={(e) => setChecks((s) => ({ ...s, [c.key]: e.target.checked }))}
            />
            {c.label}
          </label>
        ))}
      </fieldset>
      <div>
        <label htmlFor={`ap-reason-${paymentId}`} className="label">Reason</label>
        <textarea id={`ap-reason-${paymentId}`} required rows={2} maxLength={500} className="input" value={v.reason} onChange={set("reason")} placeholder="What evidence did you check?" />
        <FieldError errors={form.errors} name="reason" />
      </div>
      <button className="btn btn-success w-full" disabled={form.pending || !allChecked}>
        {form.pending ? "Approving…" : allChecked ? "Approve payment & activate subscription" : "Complete the evidence checklist to approve"}
      </button>
    </form>
  );
}

function ReasonActionForm({ path, label, placeholder, confirmText, className = "btn btn-danger", successText }: {
  path: string; label: string; placeholder: string; confirmText?: string; className?: string; successText: string;
}) {
  const router = useRouter();
  const form = useApiForm();
  const [reason, setReason] = useState("");
  const id = `reason-${path.replace(/[^a-z0-9]+/gi, "-")}`;
  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        if (confirmText && !window.confirm(confirmText)) return;
        const res = await form.submit(path, { reason: reason.trim() });
        if (res.ok) { setReason(""); router.refresh(); }
      }}
    >
      <FormMessage message={form.message} ok={form.ok} />
      {form.ok && <p className="text-sm text-emerald-700 dark:text-emerald-300">{successText}</p>}
      <div>
        <label htmlFor={id} className="label">Reason</label>
        <textarea id={id} required rows={2} maxLength={500} className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder={placeholder} />
        <FieldError errors={form.errors} name="reason" />
      </div>
      <button className={className} disabled={form.pending}>{form.pending ? "Working…" : label}</button>
    </form>
  );
}

export function RejectBillingPaymentForm({ paymentId }: { paymentId: number }) {
  return (
    <ReasonActionForm
      path={`/api/admin/billing/payments/${paymentId}/reject`}
      label="Reject payment"
      placeholder="Why is this reference being rejected? The merchant will see this reason."
      confirmText="Reject this submitted payment? This is audit-logged."
      successText="Payment rejected."
    />
  );
}

export function CancelInvoiceForm({ invoiceId }: { invoiceId: number }) {
  return (
    <ReasonActionForm
      path={`/api/admin/billing/${invoiceId}/cancel`}
      label="Cancel invoice"
      placeholder="Why is this invoice being cancelled?"
      confirmText="Cancel this invoice? This is audit-logged."
      successText="Invoice cancelled."
    />
  );
}

export function CreditNoteForm({ invoiceId, invoiceTotalMinor }: { invoiceId: number; invoiceTotalMinor: number }) {
  const router = useRouter();
  const form = useApiForm();
  const [v, setV] = useState({ amount: "", external_refund_reference: "", reason: "" });
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setV((s) => ({ ...s, [k]: e.target.value }));
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        const res = await form.submit(`/api/admin/billing/${invoiceId}/credit`, {
          amount_minor: toMinor(v.amount),
          external_refund_reference: v.external_refund_reference.trim(),
          reason: v.reason.trim(),
        });
        if (res.ok) { setV({ amount: "", external_refund_reference: "", reason: "" }); router.refresh(); }
      }}
    >
      <FormMessage message={form.message} ok={form.ok} />
      {form.ok && <p className="text-sm text-emerald-700 dark:text-emerald-300">Credit note issued.</p>}
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="cn-amount" className="label">Credit amount (₹)</label>
          <input id="cn-amount" type="number" min="0.01" step="0.01" max={invoiceTotalMinor / 100} required className="input" value={v.amount} onChange={set("amount")} />
          <p className="help">Paid invoices only; total credits cannot exceed {inr(invoiceTotalMinor / 100)}.</p>
          <FieldError errors={form.errors} name="amount_minor" />
        </div>
        <div>
          <label htmlFor="cn-ref" className="label">External refund reference</label>
          <input id="cn-ref" required className="input font-mono text-[13px]" value={v.external_refund_reference} onChange={set("external_refund_reference")} placeholder="Bank/provider refund reference" />
          <FieldError errors={form.errors} name="external_refund_reference" />
        </div>
      </div>
      <div>
        <label htmlFor="cn-reason" className="label">Reason</label>
        <textarea id="cn-reason" required rows={2} maxLength={500} className="input" value={v.reason} onChange={set("reason")} />
        <FieldError errors={form.errors} name="reason" />
      </div>
      <button className="btn btn-secondary" disabled={form.pending}>
        {form.pending ? "Issuing…" : "Issue credit note"}
      </button>
    </form>
  );
}

export function VerifyCreditNoteRefundForm({ creditNoteId }: { creditNoteId: number }) {
  const router = useRouter();
  const form = useApiForm();
  const [v, setV] = useState({
    refund_status: "refunded", refund_record_date: "",
    refund_evidence_source: "", refund_record_locator: "", reason: "",
  });
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
    setV((s) => ({ ...s, [k]: e.target.value }));
  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        const res = await form.submit(`/api/admin/billing/credit-notes/${creditNoteId}/verify-refund`, {
          refund_status: v.refund_status,
          refund_record_date: v.refund_record_date || undefined,
          refund_evidence_source: v.refund_evidence_source.trim(),
          refund_record_locator: v.refund_record_locator.trim(),
          reason: v.reason.trim(),
        });
        if (res.ok) router.refresh();
      }}
    >
      <FormMessage message={form.message} ok={form.ok} />
      {form.ok && <p className="text-sm text-emerald-700 dark:text-emerald-300">Refund verification recorded.</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor={`vc-status-${creditNoteId}`} className="label">Refund status</label>
          <select id={`vc-status-${creditNoteId}`} className="input" value={v.refund_status} onChange={set("refund_status")}>
            <option value="refunded">Refunded</option>
            <option value="failed">Failed</option>
            <option value="pending">Pending</option>
          </select>
          <FieldError errors={form.errors} name="refund_status" />
        </div>
        <div>
          <label htmlFor={`vc-date-${creditNoteId}`} className="label">Refund record date</label>
          <input id={`vc-date-${creditNoteId}`} type="date" required className="input" value={v.refund_record_date} onChange={set("refund_record_date")} />
          <FieldError errors={form.errors} name="refund_record_date" />
        </div>
        <div>
          <label htmlFor={`vc-source-${creditNoteId}`} className="label">Evidence source</label>
          <input id={`vc-source-${creditNoteId}`} required maxLength={40} className="input" value={v.refund_evidence_source} onChange={set("refund_evidence_source")} placeholder="e.g. bank statement" />
          <FieldError errors={form.errors} name="refund_evidence_source" />
        </div>
        <div>
          <label htmlFor={`vc-locator-${creditNoteId}`} className="label">Record locator</label>
          <input id={`vc-locator-${creditNoteId}`} required className="input" value={v.refund_record_locator} onChange={set("refund_record_locator")} />
          <FieldError errors={form.errors} name="refund_record_locator" />
        </div>
      </div>
      <div>
        <label htmlFor={`vc-reason-${creditNoteId}`} className="label">Reason</label>
        <textarea id={`vc-reason-${creditNoteId}`} required rows={2} maxLength={500} className="input" value={v.reason} onChange={set("reason")} />
        <FieldError errors={form.errors} name="reason" />
      </div>
      <button className="btn btn-secondary btn-sm" disabled={form.pending}>
        {form.pending ? "Recording…" : "Verify refund"}
      </button>
    </form>
  );
}

export function ReconcileInvoiceForm({ invoiceId, payments }: {
  invoiceId: number; payments: { id: number; reference: string; status: string }[];
}) {
  const router = useRouter();
  const form = useApiForm();
  const [result, setResult] = useState("");
  const [note, setNote] = useState("");
  const [paymentId, setPaymentId] = useState("");
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        const res = await form.submit(`/api/admin/billing/${invoiceId}/reconcile`, {
          result: result.trim(),
          note: note.trim(),
          payment_id: paymentId ? Number(paymentId) : undefined,
        });
        if (res.ok) { setResult(""); setNote(""); router.refresh(); }
      }}
    >
      <FormMessage message={form.message} ok={form.ok} />
      {form.ok && <p className="text-sm text-emerald-700 dark:text-emerald-300">Reconciliation recorded.</p>}
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="rc-result" className="label">Result</label>
          <input id="rc-result" required className="input" list="rc-results" value={result} onChange={(e) => setResult(e.target.value)} placeholder="matched / unmatched / requires_review" />
          <datalist id="rc-results">
            <option value="matched" /><option value="unmatched" /><option value="requires_review" />
          </datalist>
          <FieldError errors={form.errors} name="result" />
        </div>
        {payments.length > 0 && (
          <div>
            <label htmlFor="rc-payment" className="label">Payment (optional)</label>
            <select id="rc-payment" className="input" value={paymentId} onChange={(e) => setPaymentId(e.target.value)}>
              <option value="">No specific payment</option>
              {payments.map((p) => <option key={p.id} value={p.id}>#{p.id} · {p.reference} · {p.status}</option>)}
            </select>
            <FieldError errors={form.errors} name="payment_id" />
          </div>
        )}
      </div>
      <div>
        <label htmlFor="rc-note" className="label">Note</label>
        <textarea id="rc-note" required rows={2} maxLength={1000} className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="What was compared, and what was found?" />
        <FieldError errors={form.errors} name="note" />
      </div>
      <button className="btn btn-secondary" disabled={form.pending}>
        {form.pending ? "Recording…" : "Record reconciliation"}
      </button>
    </form>
  );
}

// ----------------------------------------------------------------- public
export function ContactForm() {
  const form = useApiForm();
  const [v, setV] = useState({ name: "", email: "", subject: "", message: "" });
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setV((s) => ({ ...s, [k]: e.target.value }));
  if (form.ok) {
    return (
      <div className="rounded-lg bg-emerald-500/10 px-4 py-3 text-sm text-emerald-700 dark:text-emerald-300 ring-1 ring-emerald-500/30">
        Message sent — thank you. We will get back to you at {v.email}.
      </div>
    );
  }
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        await form.submit("/api/contact", {
          name: v.name.trim(), email: v.email.trim(),
          subject: v.subject.trim(), message: v.message.trim(),
        });
      }}
    >
      <FormMessage message={form.message} ok={form.ok} />
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="ct-name" className="label">Your name</label>
          <input id="ct-name" required maxLength={100} className="input" value={v.name} onChange={set("name")} autoComplete="name" />
          <FieldError errors={form.errors} name="name" />
        </div>
        <div>
          <label htmlFor="ct-email" className="label">Email</label>
          <input id="ct-email" type="email" required maxLength={254} className="input" value={v.email} onChange={set("email")} autoComplete="email" />
          <FieldError errors={form.errors} name="email" />
        </div>
      </div>
      <div>
        <label htmlFor="ct-subject" className="label">Subject</label>
        <input id="ct-subject" required maxLength={160} className="input" value={v.subject} onChange={set("subject")} />
        <FieldError errors={form.errors} name="subject" />
      </div>
      <div>
        <label htmlFor="ct-message" className="label">Message</label>
        <textarea id="ct-message" required rows={5} maxLength={5000} className="input" value={v.message} onChange={set("message")} />
        <FieldError errors={form.errors} name="message" />
      </div>
      <button className="btn btn-primary w-full" disabled={form.pending}>
        {form.pending ? "Sending…" : "Send message"}
      </button>
    </form>
  );
}
