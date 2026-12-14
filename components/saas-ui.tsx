// Shared server-safe SaaS UI helpers (migration 019 port).
// Every SaaS page degrades honestly while migration 019 is not applied:
// entitlement reads fail open (legacy_grandfathered) in lib/saas.ts, and
// catalogue/invoice reads throw a 503 "saas-not-installed" ApiError, which
// pages render as the SaasNotInstalled card below — never fake data.
import { isMissingSaasSchema } from "@/lib/saas";
import { inr } from "./ui";

/** True when an error means the SaaS tables (migration 019) are absent. */
export function isSaasMissing(e: unknown): boolean {
  try {
    if (isMissingSaasSchema(e)) return true;
  } catch { /* fall through to the shape checks */ }
  const err = e as { status?: unknown; code?: unknown; message?: unknown } | null;
  if (!err || typeof err !== "object") return false;
  if (err.status === 503) return true;
  const msg = typeof err.message === "string" ? err.message : "";
  return /migration 019|saas.*not (available|installed)/i.test(msg);
}

/** Honest not-installed state, DbNotConfigured-style card with SaaS wording. */
export function SaasNotInstalled({ context }: { context?: string }) {
  return (
    <div className="card border-amber-500/30 p-6">
      <h2 className="text-base font-medium text-amber-700 dark:text-amber-300">
        SaaS billing is not installed yet
      </h2>
      <p className="mt-2 text-sm text-[var(--muted)]">
        {context ?? "This page needs the SaaS tables."} Migration{" "}
        <code className="kbd">019_create_saas.sql</code> has not been applied to this
        database, so plans, subscriptions and invoices cannot be shown or changed yet.
        Existing merchants keep full access in the meantime (legacy grandfathered) —
        nothing here is faked, and no payment is ever marked paid from a submitted
        reference alone.
      </p>
      <p className="mt-3 text-sm text-[var(--muted)]">
        Once the migration is approved and applied (<code className="kbd">npm run migrate</code>),
        this page will show live plan and billing data.
      </p>
    </div>
  );
}

const STATUS_LABELS: Record<string, string> = {
  legacy_grandfathered: "Full access (legacy)",
  awaiting_payment: "Awaiting payment",
  pending_verification: "Pending verification",
  past_due: "Past due",
  trialing: "Trialing",
  grace: "Grace period",
  requires_review: "Requires review",
};

export function statusLabel(status: string | null | undefined): string {
  const s = String(status ?? "");
  if (!s) return "—";
  return STATUS_LABELS[s] ?? s.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

/** Minor units (paise, possibly a Neon string) → "₹1,234.00". */
export function minorInr(minor: number | string | null | undefined): string {
  const n = Number(minor ?? 0);
  return inr(Number.isFinite(n) ? n / 100 : 0);
}

const LIMIT_LABELS: Record<string, string> = {
  monthly_orders: "Orders per month",
  active_accounts: "Active payment accounts",
  monthlyOrders: "Orders per month",
  activeAccounts: "Active payment accounts",
};

export function limitLabel(key: string): string {
  return LIMIT_LABELS[key] ?? key.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

export function limitValue(v: unknown): string {
  if (v === null || v === undefined || v === "") return "Unlimited";
  if (typeof v === "boolean") return v ? "Included" : "Not included";
  if (typeof v === "number" && v < 0) return "Unlimited";
  return String(v);
}

/** Entitlements/limits record → display rows (skips nested objects). */
export function entitlementRows(rec: Record<string, unknown> | null | undefined): { label: string; value: string }[] {
  if (!rec || typeof rec !== "object") return [];
  return Object.entries(rec)
    .filter(([, v]) => v === null || ["string", "number", "boolean"].includes(typeof v))
    .map(([k, v]) => ({ label: limitLabel(k), value: limitValue(v) }));
}

export interface ManualPayee { upiId: string; payeeName: string }

/**
 * Invoice.manual_upi_payee is set by the checkout-start path; accept the
 * shapes it may take (plain UPI id string, JSON string, or an object with
 * upi_id/payee_name-style fields) and return null when there is no usable
 * manual payee — the page then shows no QR rather than a wrong one.
 */
export function parseManualPayee(raw: unknown): ManualPayee | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s) return null;
    if (s.startsWith("{")) {
      try { return parseManualPayee(JSON.parse(s)); } catch { return null; }
    }
    return s.includes("@") ? { upiId: s, payeeName: "" } : null;
  }
  if (typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    const upiId = [o.upi_id, o.upiId, o.pa, o.vpa, o.id].find((v) => typeof v === "string" && v.includes("@")) as string | undefined;
    if (!upiId) return null;
    const payeeName = [o.payee_name, o.payeeName, o.pn, o.name].find((v) => typeof v === "string") as string | undefined;
    return { upiId, payeeName: payeeName ?? "" };
  }
  return null;
}

/** Defensive string read from an untyped row (contact messages, events…). */
export function rowStr(row: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const v = row[k];
    if (v !== null && v !== undefined && String(v) !== "") return String(v);
  }
  return "";
}
