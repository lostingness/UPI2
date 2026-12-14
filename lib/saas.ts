// SaaS billing domain (port of the mynkdev-21/UPI-Gateway-saas delta:
// plans/prices/entitlements, subscriptions, manual + gateway invoice
// billing, merchant approval/trial, contact messages). Schema:
// db/migrations/019_create_saas.sql (additive; NOT auto-applied).
//
// Degradation contract (SAAS_CONTRACT.md): until migration 019 is applied
// to the shared DB, mutations throw ApiError 503 with a named reason and
// entitlement reads FAIL OPEN to legacy_grandfathered so existing
// merchants keep working exactly as before. No lazy DDL for SaaS tables.
//
// Money is always integer minor units (paise). Ids/money may arrive as
// strings from Neon BIGINT columns — serializers normalize to number.
//
// Payment safety: a merchant-submitted reference NEVER marks anything
// paid. submitBillingPayment only creates pending_verification; only
// admin bank-evidence approval (approveBillingPayment, full checklist)
// or a provider-verified gateway order (settleSubscriptionCheckout,
// wired best-effort into lib/orders/mark-paid.ts) activates a plan.
//
// Atomicity follows lib/db.ts: no multi-statement FOR UPDATE transactions
// on the Neon HTTP driver — conditional UPDATEs with status/version
// guards in the WHERE clause + affected-row checks instead.
import { first, rows, type Row, type Sql } from "./db";
import { ApiError, isUniqueViolation } from "./errors";
import { gatewayConfig } from "./config/gateway";

export const SAAS_NOT_INSTALLED_MESSAGE =
  "SaaS billing is not available until migration 019 is applied.";
const TRIAL_DAYS = 14;
const INVOICE_DUE_DAYS = 7;
const STALE_INVOICE_WINDOW_DAYS = 7;
const PAST_DUE_GRACE_DAYS = 7;
const REFERENCE_RE = /^[A-Z0-9-]{6,80}$/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// ---------------------------------------------------------------- types
export interface PlanPrice {
  id: number; interval: string; amount_minor: number; currency: string; is_current: boolean;
}
export interface PlanWithPrices {
  id: number; name: string; slug: string; description: string | null;
  trial_eligible: boolean; is_active: boolean; sort_order: number;
  prices: PlanPrice[]; entitlements: Record<string, unknown>;
}
export interface SubscriptionRow {
  id: number; merchant_user_id: number; plan_id: number; plan_price_id: number | null;
  status: string; billing_interval: string | null;
  starts_at: string | null; ends_at: string | null;
  trial_starts_at: string | null; trial_ends_at: string | null;
  grace_ends_at: string | null; cancelled_at: string | null;
  version: number; plan_name?: string;
}
export interface InvoiceRow {
  id: number; number: string | null; merchant_user_id: number;
  plan_id: number; plan_price_id: number; billing_interval: string;
  status: string; currency: string;
  subtotal_minor: number; tax_minor: number; total_minor: number;
  tax_breakdown: Record<string, unknown>;
  seller_snapshot: Record<string, unknown>; buyer_snapshot: Record<string, unknown>;
  issued_at: string | null; due_at: string | null; paid_at: string | null;
  manual_upi_payee: Record<string, unknown> | null;
  plan_name?: string; merchant_name?: string; merchant_email?: string;
}
export interface BillingPaymentRow {
  id: number; invoice_id: number; merchant_user_id: number; status: string;
  reference: string; reference_normalized: string;
  reported_paid_at: string; verified_paid_at: string | null;
  verified_amount_minor: number | null; rejection_reason: string | null;
  gateway_order_id: number | null; created_at: string;
}
export interface Entitlement {
  installed: boolean; status: string; planName: string;
  subscription: SubscriptionRow | null; limits: Record<string, unknown>;
  usage: { monthlyOrders: number; activeAccounts: number };
}
export interface BillingSettings {
  payment_instructions: string | null; legal_name: string | null;
  legal_address: string | null; gstin: string | null; tax_mode: string;
  cgst_bps: number; sgst_bps: number; igst_bps: number;
  contact_email: string | null; contact_phone: string | null;
}
export interface CreditNoteRow {
  id: number; number: string | null; invoice_id: number; merchant_user_id: number;
  admin_user_id: number; amount_minor: number; currency: string;
  external_refund_reference: string | null; reason: string; issued_at: string;
  refund_status: string; refund_record_date: string | null;
  refund_evidence_source: string | null; refund_record_locator: string | null;
  refund_verification_reason: string | null;
  refund_verified_by: number | null; refund_verified_at: string | null;
  created_at: string;
}
export interface ContactMessageRow {
  id: number; name: string; email: string; subject: string; message: string; created_at: string;
}
export interface SubscriptionEventRow {
  id: number; subscription_id: number; merchant_user_id: number;
  actor_user_id: number | null; event_type: string;
  from_status: string | null; to_status: string; reason: string;
  metadata: Record<string, unknown> | null; created_at: string;
}
export interface ApproveEvidence {
  bank_reference: string; amount_minor: number; paid_at: string;
  receiving_account: string; bank_record_locator: string; reason: string;
  evidence_source: string; bank_record_checked: boolean;
  reference_checked: boolean; amount_checked: boolean;
  date_checked: boolean; receiving_account_checked: boolean;
}
export type SubscriptionAction = "activate" | "suspend" | "cancel" | "extend" | "plan" | "past_due";

// ---------------------------------------------------------- pure helpers
function toDate(v: string | Date | null | undefined): Date | null {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}
function isFuture(v: string | Date | null | undefined, now: Date): boolean {
  const d = toDate(v);
  return d !== null && d.getTime() > now.getTime();
}

/** Derived merchant subscription status (upstream semantics). */
export function deriveSubscriptionStatus(
  input: {
    role?: string | null; isActive?: boolean | null; approvalStatus?: string | null;
    subscriptionEndsAt?: string | Date | null;
    subscription: {
      status: string; ends_at?: string | Date | null;
      trial_ends_at?: string | Date | null; grace_ends_at?: string | Date | null;
    } | null;
  },
  now: Date = new Date(),
): string {
  if (input.role === "admin") return "active";
  // approval_status defaults to 'approved' (migration 019); a null here
  // means the column is absent pre-019, i.e. a legacy approved merchant.
  if (input.approvalStatus && input.approvalStatus !== "approved") return input.approvalStatus;
  if (input.isActive === false) return "suspended";
  const sub = input.subscription;
  if (!sub) {
    const ends = toDate(input.subscriptionEndsAt);
    if (!ends) return "legacy_grandfathered";
    return ends.getTime() > now.getTime() ? "active" : "expired";
  }
  switch (sub.status) {
    case "suspended":
      return "suspended";
    case "legacy_grandfathered": {
      const ends = toDate(sub.ends_at) ?? toDate(input.subscriptionEndsAt);
      if (!ends || ends.getTime() > now.getTime()) return "legacy_grandfathered";
      return "expired";
    }
    case "trialing":
      if (!sub.trial_ends_at || isFuture(sub.trial_ends_at, now)) return "trialing";
      if (isFuture(sub.ends_at, now)) return "active";
      return isFuture(sub.grace_ends_at, now) ? "grace" : "expired";
    case "active":
      if (!sub.ends_at || isFuture(sub.ends_at, now)) return "active";
      return isFuture(sub.grace_ends_at, now) ? "grace" : "expired";
    case "past_due":
      return isFuture(sub.grace_ends_at, now) ? "grace" : "expired";
    case "grace":
      return !sub.grace_ends_at || isFuture(sub.grace_ends_at, now) ? "grace" : "expired";
    default:
      // awaiting_payment / cancelled / expired / unknown: raw status.
      return sub.status;
  }
}

export function canCreateOrders(status: string): boolean {
  return ["active", "trialing", "grace", "legacy_grandfathered"].includes(status);
}

/** Tax components in minor units, bps rates, round-half-up. tax_mode:
 * 'none' → {}; modes naming igst/inter-state → IGST only; cgst/intra →
 * CGST+SGST; any other non-none mode → every non-zero component. */
export function taxBreakdown(
  baseMinor: number,
  settings: Partial<Pick<BillingSettings, "tax_mode" | "cgst_bps" | "sgst_bps" | "igst_bps">>,
): Record<string, number> {
  const mode = (settings.tax_mode ?? "none").toLowerCase();
  if (!mode || mode === "none" || baseMinor <= 0) return {};
  const part = (bps: number | undefined) =>
    Math.floor((baseMinor * Math.max(0, Math.trunc(bps ?? 0)) + 5000) / 10000);
  const out: Record<string, number> = {};
  const wantIgst = mode.includes("igst") || mode.includes("inter");
  const wantCgstSgst = mode.includes("cgst") || mode.includes("intra");
  if (wantIgst && !wantCgstSgst) {
    if (settings.igst_bps) out.igst = part(settings.igst_bps);
  } else if (wantCgstSgst && !wantIgst) {
    if (settings.cgst_bps) out.cgst = part(settings.cgst_bps);
    if (settings.sgst_bps) out.sgst = part(settings.sgst_bps);
  } else {
    if (settings.cgst_bps) out.cgst = part(settings.cgst_bps);
    if (settings.sgst_bps) out.sgst = part(settings.sgst_bps);
    if (settings.igst_bps) out.igst = part(settings.igst_bps);
  }
  return out;
}

/** Add one billing interval, no-overflow (Jan 31 + monthly → Feb 28/29;
 * Feb 29 + yearly → Feb 28). UTC arithmetic for determinism. */
export function addInterval(base: Date, interval: "monthly" | "yearly"): Date {
  const d = new Date(base.getTime());
  const day = d.getUTCDate();
  if (interval === "monthly") d.setUTCMonth(d.getUTCMonth() + 1, 1);
  else d.setUTCFullYear(d.getUTCFullYear() + 1, d.getUTCMonth(), 1);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d;
}

/** True when an error means the SaaS schema (migration 019) is absent:
 * pg 42P01 undefined_table / 42703 undefined_column, or message match. */
export function isMissingSaasSchema(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  if (code === "42P01" || code === "42703") return true;
  const msg = String((e as Error)?.message ?? e ?? "");
  return /relation .* does not exist|column .* does not exist|undefined_table|undefined_column/i.test(msg);
}

export function formatMinor(minor: number): string {
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(minor));
  const rupees = Math.floor(abs / 100);
  const paise = String(abs % 100).padStart(2, "0");
  return `${sign}₹${rupees.toLocaleString("en-IN")}.${paise}`;
}

// ------------------------------------------------------------- internals
function notInstalled(): ApiError {
  return new ApiError(503, SAAS_NOT_INSTALLED_MESSAGE);
}
function rethrowSaas(e: unknown): never {
  if (e instanceof ApiError) throw e;
  if (isMissingSaasSchema(e)) throw notInstalled();
  throw e;
}
function num(v: unknown): number { return v == null ? 0 : Number(v); }
function numOrNull(v: unknown): number | null { return v == null ? null : Number(v); }
function isoOrNull(v: unknown): string | null {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString();
  return String(v);
}
function jsonObj(v: unknown): Record<string, unknown> {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === "string") {
    try { const p = JSON.parse(v); if (p && typeof p === "object") return p; } catch { /* fall through */ }
  }
  return {};
}
function jsonObjOrNull(v: unknown): Record<string, unknown> | null {
  if (v == null) return null;
  const o = jsonObj(v);
  return Object.keys(o).length ? o : (typeof v === "object" ? o : null);
}
function validation(errors: Record<string, string[]>): ApiError {
  const firstMsg = Object.values(errors)[0]?.[0] ?? "Validation failed.";
  return new ApiError(422, firstMsg, errors);
}
function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + days * 24 * 3600 * 1000);
}
function normalizeReference(ref: string): string {
  return String(ref ?? "").trim().toUpperCase();
}

function serializeSubscription(r: Row): SubscriptionRow {
  return {
    id: num(r.id), merchant_user_id: num(r.merchant_user_id), plan_id: num(r.plan_id),
    plan_price_id: numOrNull(r.plan_price_id), status: String(r.status),
    billing_interval: (r.billing_interval as string | null) ?? null,
    starts_at: isoOrNull(r.starts_at), ends_at: isoOrNull(r.ends_at),
    trial_starts_at: isoOrNull(r.trial_starts_at), trial_ends_at: isoOrNull(r.trial_ends_at),
    grace_ends_at: isoOrNull(r.grace_ends_at), cancelled_at: isoOrNull(r.cancelled_at),
    version: num(r.version),
    ...(r.plan_name != null ? { plan_name: String(r.plan_name) } : {}),
  };
}
function serializeInvoice(r: Row): InvoiceRow {
  return {
    id: num(r.id), number: (r.number as string | null) ?? null,
    merchant_user_id: num(r.merchant_user_id), plan_id: num(r.plan_id),
    plan_price_id: num(r.plan_price_id), billing_interval: String(r.billing_interval),
    status: String(r.status), currency: String(r.currency ?? "INR"),
    subtotal_minor: num(r.subtotal_minor), tax_minor: num(r.tax_minor), total_minor: num(r.total_minor),
    tax_breakdown: jsonObj(r.tax_breakdown), seller_snapshot: jsonObj(r.seller_snapshot),
    buyer_snapshot: jsonObj(r.buyer_snapshot),
    issued_at: isoOrNull(r.issued_at), due_at: isoOrNull(r.due_at), paid_at: isoOrNull(r.paid_at),
    manual_upi_payee: jsonObjOrNull(r.manual_upi_payee),
    ...(r.plan_name != null ? { plan_name: String(r.plan_name) } : {}),
    ...(r.merchant_name != null ? { merchant_name: String(r.merchant_name) } : {}),
    ...(r.merchant_email != null ? { merchant_email: String(r.merchant_email) } : {}),
  };
}
function serializePayment(r: Row): BillingPaymentRow {
  return {
    id: num(r.id), invoice_id: num(r.invoice_id), merchant_user_id: num(r.merchant_user_id),
    status: String(r.status), reference: String(r.reference),
    reference_normalized: String(r.reference_normalized),
    reported_paid_at: isoOrNull(r.reported_paid_at) ?? "",
    verified_paid_at: isoOrNull(r.verified_paid_at),
    verified_amount_minor: numOrNull(r.verified_amount_minor),
    rejection_reason: (r.rejection_reason as string | null) ?? null,
    gateway_order_id: numOrNull(r.gateway_order_id),
    created_at: isoOrNull(r.created_at) ?? "",
  };
}
function serializeCreditNote(r: Row): CreditNoteRow {
  return {
    id: num(r.id), number: (r.number as string | null) ?? null,
    invoice_id: num(r.invoice_id), merchant_user_id: num(r.merchant_user_id),
    admin_user_id: num(r.admin_user_id), amount_minor: num(r.amount_minor),
    currency: String(r.currency ?? "INR"),
    external_refund_reference: (r.external_refund_reference as string | null) ?? null,
    reason: String(r.reason), issued_at: isoOrNull(r.issued_at) ?? "",
    refund_status: String(r.refund_status ?? "unverified"),
    refund_record_date: isoOrNull(r.refund_record_date),
    refund_evidence_source: (r.refund_evidence_source as string | null) ?? null,
    refund_record_locator: (r.refund_record_locator as string | null) ?? null,
    refund_verification_reason: (r.refund_verification_reason as string | null) ?? null,
    refund_verified_by: numOrNull(r.refund_verified_by),
    refund_verified_at: isoOrNull(r.refund_verified_at),
    created_at: isoOrNull(r.created_at) ?? "",
  };
}

interface SaasUser {
  id: number; name: string; email: string; business_name: string | null;
  role: string; is_active: boolean; approval_status: string;
  subscription_ends_at: string | null; approved_at: string | null; created_at: string | null;
}
/** Fetch a user with SaaS columns; pre-019 the columns are absent, so fall
 * back to the legacy shape (approved, no expiry mirror). Null if no user. */
async function fetchUser(sql: Sql, userId: number): Promise<SaasUser | null> {
  let r: Row | undefined;
  try {
    r = first<Row>(await sql`
      SELECT id, name, email, business_name, role, is_active, approval_status,
             subscription_ends_at, approved_at, created_at
      FROM users WHERE id = ${userId}`);
  } catch (e) {
    if (!isMissingSaasSchema(e)) throw e;
    r = first<Row>(await sql`
      SELECT id, name, email, business_name, role, is_active, created_at
      FROM users WHERE id = ${userId}`);
    if (!r) return null;
    return {
      id: num(r.id), name: String(r.name), email: String(r.email),
      business_name: (r.business_name as string | null) ?? null,
      role: String(r.role), is_active: r.is_active === true,
      approval_status: "approved", subscription_ends_at: null, approved_at: null,
      created_at: isoOrNull(r.created_at),
    };
  }
  if (!r) return null;
  return {
    id: num(r.id), name: String(r.name), email: String(r.email),
    business_name: (r.business_name as string | null) ?? null,
    role: String(r.role), is_active: r.is_active === true,
    approval_status: String(r.approval_status ?? "approved"),
    subscription_ends_at: isoOrNull(r.subscription_ends_at),
    approved_at: isoOrNull(r.approved_at), created_at: isoOrNull(r.created_at),
  };
}

async function latestSubscription(sql: Sql, merchantId: number): Promise<SubscriptionRow | null> {
  const r = first<Row>(await sql`
    SELECT s.*, p.name AS plan_name FROM subscriptions s
    JOIN plans p ON p.id = s.plan_id
    WHERE s.merchant_user_id = ${merchantId} ORDER BY s.id DESC LIMIT 1`);
  return r ? serializeSubscription(r) : null;
}

async function recordSubscriptionEvent(
  sql: Sql, sub: { id: number; merchant_user_id: number }, actorId: number | null,
  eventType: string, fromStatus: string | null, toStatus: string, reason: string,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  await sql`
    INSERT INTO subscription_events
      (subscription_id, merchant_user_id, actor_user_id, event_type, from_status, to_status, reason, metadata)
    VALUES (${sub.id}, ${sub.merchant_user_id}, ${actorId}, ${eventType}, ${fromStatus},
            ${toStatus}, ${reason}, ${JSON.stringify(metadata)}::jsonb)`;
}

async function primaryAdminId(sql: Sql): Promise<number | null> {
  try {
    const guard = first<Row>(await sql`
      SELECT user_id FROM installation_guards WHERE name = 'primary_admin'`);
    if (guard) return num(guard.user_id);
  } catch { /* guard table absent: fall through to role lookup */ }
  const admin = first<Row>(await sql`SELECT id FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1`);
  return admin ? num(admin.id) : null;
}

// ------------------------------------------------------------- catalogue
export async function getPlanCatalogue(
  sql: Sql, opts: { includeInactive?: boolean } = {},
): Promise<PlanWithPrices[]> {
  try {
    const planRows = rows<Row>(opts.includeInactive
      ? await sql`SELECT * FROM plans ORDER BY sort_order ASC, id ASC`
      : await sql`SELECT * FROM plans WHERE is_active = true ORDER BY sort_order ASC, id ASC`);
    if (!planRows.length) return [];
    const priceRows = rows<Row>(await sql`
      SELECT * FROM plan_prices WHERE is_current = true ORDER BY plan_id ASC, interval ASC`);
    const entRows = rows<Row>(await sql`
      SELECT plan_id, feature_key, value FROM plan_entitlements ORDER BY plan_id ASC, feature_key ASC`);
    return planRows.map((p) => {
      const entitlements: Record<string, unknown> = {};
      for (const e of entRows) {
        if (num(e.plan_id) === num(p.id)) entitlements[String(e.feature_key)] = e.value ?? null;
      }
      return {
        id: num(p.id), name: String(p.name), slug: String(p.slug),
        description: (p.description as string | null) ?? null,
        trial_eligible: p.trial_eligible === true, is_active: p.is_active === true,
        sort_order: num(p.sort_order),
        prices: priceRows.filter((pr) => num(pr.plan_id) === num(p.id)).map((pr) => ({
          id: num(pr.id), interval: String(pr.interval), amount_minor: num(pr.amount_minor),
          currency: String(pr.currency ?? "INR"), is_current: pr.is_current === true,
        })),
        entitlements,
      };
    });
  } catch (e) { return rethrowSaas(e); }
}

// ------------------------------------------------------------ entitlement
function failOpenEntitlement(role?: string | null): Entitlement {
  return {
    installed: false,
    status: role === "admin" ? "active" : "legacy_grandfathered",
    planName: "Full access", subscription: null, limits: {},
    usage: { monthlyOrders: 0, activeAccounts: 0 },
  };
}

async function usageCounts(sql: Sql, merchantId: number): Promise<{ monthlyOrders: number; activeAccounts: number }> {
  const now = new Date();
  const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  const o = first<Row>(await sql`
    SELECT COUNT(*) AS c FROM orders
    WHERE user_id = ${merchantId} AND environment = 'live'
      AND created_at >= ${periodStart} AND created_at < ${periodEnd}`);
  const a = first<Row>(await sql`
    SELECT COUNT(*) AS c FROM payment_accounts WHERE user_id = ${merchantId} AND is_active = true`);
  return { monthlyOrders: num(o?.c), activeAccounts: num(a?.c) };
}

/** FAIL OPEN: missing SaaS schema → installed:false + legacy_grandfathered
 * (admin: active) so existing merchants are never blocked by an unapplied
 * migration. Other DB errors propagate (assert* wrappers fail open). */
export async function getMerchantEntitlement(
  sql: Sql, user: { id: number; role?: string | null; is_active?: boolean | null; isActive?: boolean | null },
): Promise<Entitlement> {
  try {
    // Probe a SaaS table first so pre-019 fails open deterministically
    // even for admins (installed flag must be honest).
    await sql`SELECT 1 FROM subscriptions LIMIT 1`;
    const dbUser = await fetchUser(sql, user.id);
    const role = dbUser?.role ?? user.role ?? "merchant";
    if (role === "admin") {
      return {
        installed: true, status: "active", planName: "Full access",
        subscription: null, limits: {}, usage: { monthlyOrders: 0, activeAccounts: 0 },
      };
    }
    const sub = await latestSubscription(sql, user.id);
    const status = deriveSubscriptionStatus({
      role,
      isActive: dbUser ? dbUser.is_active : (user.is_active ?? user.isActive ?? true),
      approvalStatus: dbUser?.approval_status ?? "approved",
      subscriptionEndsAt: dbUser?.subscription_ends_at ?? null,
      subscription: sub,
    });
    let limits: Record<string, unknown> = {};
    if (sub) {
      const entRows = rows<Row>(await sql`
        SELECT feature_key, value FROM plan_entitlements WHERE plan_id = ${sub.plan_id}`);
      for (const e of entRows) limits[String(e.feature_key)] = e.value ?? null;
    }
    return {
      installed: true, status,
      planName: sub?.plan_name ?? "Full access",
      subscription: sub, limits,
      usage: await usageCounts(sql, user.id),
    };
  } catch (e) {
    if (isMissingSaasSchema(e)) return failOpenEntitlement(user.role);
    throw e;
  }
}

function numericLimit(limits: Record<string, unknown>, key: string): number | null {
  const v = limits[key];
  if (v == null) return null; // null/absent = unlimited
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

const STATUS_BLOCK_MESSAGES: Record<string, string> = {
  pending: "Your account is awaiting approval. You can create orders once an admin approves it.",
  rejected: "Your account was not approved. Please contact support.",
  suspended: "Your account is suspended. Please contact support.",
  expired: "Your subscription has expired. Renew your plan to create orders.",
  cancelled: "Your subscription is cancelled. Choose a plan to create orders.",
  awaiting_payment: "Choose and pay for a plan to start creating orders.",
};

/** Live-order gate. Admin exempt; fail-open on missing schema (and on any
 * non-ApiError, so a billing hiccup never blocks a merchant's checkout —
 * the order insert itself still has to succeed). ApiError 403 when the
 * derived status blocks or the monthly_orders quota is reached. */
export async function assertCanCreateOrderSaas(
  sql: Sql, user: { id: number; role?: string | null; is_active?: boolean | null; isActive?: boolean | null },
): Promise<void> {
  if (user.role === "admin") return;
  try {
    const ent = await getMerchantEntitlement(sql, user);
    if (!ent.installed) return; // fail open pre-019
    if (!canCreateOrders(ent.status)) {
      throw new ApiError(403, STATUS_BLOCK_MESSAGES[ent.status] ??
        `Your subscription status (${ent.status}) does not allow creating orders.`);
    }
    const limit = numericLimit(ent.limits, "monthly_orders");
    if (limit !== null) {
      // Quota counts live orders in the UTC month: usage counter when
      // present, orders-table count as fallback; max() so a lagging
      // best-effort counter can never widen the quota.
      let used = ent.usage.monthlyOrders;
      try {
        const now = new Date();
        const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
        const counter = first<Row>(await sql`
          SELECT used FROM usage_counters
          WHERE merchant_user_id = ${user.id} AND feature_key = 'monthly_orders'
            AND period_start = ${periodStart}`);
        if (counter) used = Math.max(used, num(counter.used));
      } catch (e) {
        if (!isMissingSaasSchema(e)) throw e;
      }
      if (used >= limit) {
        throw new ApiError(403,
          `Monthly order limit reached (${limit} orders on the ${ent.planName} plan). Upgrade your plan to create more orders.`);
      }
    }
  } catch (e) {
    if (e instanceof ApiError) throw e;
    console.error("[saas] assertCanCreateOrderSaas failed open:", e);
  }
}

/** Payment-account gate: active_accounts limit only (per contract).
 * Fail-open exactly like assertCanCreateOrderSaas. */
export async function assertCanAddAccountSaas(
  sql: Sql, user: { id: number; role?: string | null; is_active?: boolean | null; isActive?: boolean | null },
): Promise<void> {
  if (user.role === "admin") return;
  try {
    const ent = await getMerchantEntitlement(sql, user);
    if (!ent.installed) return;
    const limit = numericLimit(ent.limits, "active_accounts");
    if (limit !== null && ent.usage.activeAccounts >= limit) {
      throw new ApiError(403,
        `Active payment account limit reached (${limit} accounts on the ${ent.planName} plan). Upgrade your plan to add more accounts.`);
    }
  } catch (e) {
    if (e instanceof ApiError) throw e;
    console.error("[saas] assertCanAddAccountSaas failed open:", e);
  }
}

/** Best-effort usage metering for a created live order. Never throws;
 * deduped per order via usage_events' unique source constraint. */
export async function recordOrderUsageSaas(sql: Sql, merchantId: number, orderId: number): Promise<void> {
  try {
    const now = new Date();
    const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
    const counter = first<Row>(await sql`
      INSERT INTO usage_counters (merchant_user_id, feature_key, period_start, period_end, used)
      VALUES (${merchantId}, 'monthly_orders', ${periodStart}, ${periodEnd}, 0)
      ON CONFLICT (merchant_user_id, feature_key, period_start)
      DO UPDATE SET updated_at = NOW()
      RETURNING id`);
    if (!counter) return;
    const event = rows<Row>(await sql`
      INSERT INTO usage_events (merchant_user_id, usage_counter_id, feature_key, source_type, source_id, quantity)
      VALUES (${merchantId}, ${num(counter.id)}, 'monthly_orders', 'order', ${String(orderId)}, 1)
      ON CONFLICT (merchant_user_id, feature_key, source_type, source_id) DO NOTHING
      RETURNING id`);
    if (event.length) {
      await sql`UPDATE usage_counters SET used = used + 1, updated_at = NOW() WHERE id = ${num(counter.id)}`;
    }
  } catch (e) {
    if (!isMissingSaasSchema(e)) console.error("[saas] recordOrderUsageSaas failed (ignored):", e);
  }
}

// --------------------------------------------------------- billing settings
const DEFAULT_BILLING_SETTINGS: BillingSettings = {
  payment_instructions: null, legal_name: null, legal_address: null, gstin: null,
  tax_mode: "none", cgst_bps: 0, sgst_bps: 0, igst_bps: 0,
  contact_email: null, contact_phone: null,
};
function serializeSettings(r: Row): BillingSettings {
  return {
    payment_instructions: (r.payment_instructions as string | null) ?? null,
    legal_name: (r.legal_name as string | null) ?? null,
    legal_address: (r.legal_address as string | null) ?? null,
    gstin: (r.gstin as string | null) ?? null,
    tax_mode: String(r.tax_mode ?? "none"),
    cgst_bps: num(r.cgst_bps), sgst_bps: num(r.sgst_bps), igst_bps: num(r.igst_bps),
    contact_email: (r.contact_email as string | null) ?? null,
    contact_phone: (r.contact_phone as string | null) ?? null,
  };
}
export async function getBillingSettings(sql: Sql): Promise<BillingSettings> {
  try {
    const r = first<Row>(await sql`SELECT * FROM billing_settings ORDER BY id ASC LIMIT 1`);
    return r ? serializeSettings(r) : { ...DEFAULT_BILLING_SETTINGS };
  } catch (e) { return rethrowSaas(e); }
}
export async function saveBillingSettings(
  sql: Sql, input: Partial<BillingSettings>,
): Promise<BillingSettings> {
  const errors: Record<string, string[]> = {};
  const taxMode = String(input.tax_mode ?? "none").trim() || "none";
  if (taxMode.length > 16) errors.tax_mode = ["tax_mode must be at most 16 characters."];
  for (const key of ["cgst_bps", "sgst_bps", "igst_bps"] as const) {
    const v = input[key];
    if (v != null && (!Number.isInteger(v) || v < 0 || v > 10000)) {
      errors[key] = [`${key} must be an integer between 0 and 10000 basis points.`];
    }
  }
  const gstin = input.gstin?.trim() ? input.gstin.trim().toUpperCase() : null;
  if (gstin && !/^[0-9A-Z]{15}$/.test(gstin)) errors.gstin = ["gstin must be a 15-character GSTIN."];
  if (Object.keys(errors).length) throw validation(errors);
  const clean = (v: string | null | undefined) => (v?.trim() ? v.trim() : null);
  try {
    const r = first<Row>(await sql`
      INSERT INTO billing_settings
        (id, payment_instructions, legal_name, legal_address, gstin, tax_mode,
         cgst_bps, sgst_bps, igst_bps, contact_email, contact_phone)
      VALUES (1, ${clean(input.payment_instructions)}, ${clean(input.legal_name)},
              ${clean(input.legal_address)}, ${gstin}, ${taxMode},
              ${input.cgst_bps ?? 0}, ${input.sgst_bps ?? 0}, ${input.igst_bps ?? 0},
              ${clean(input.contact_email)}, ${clean(input.contact_phone)})
      ON CONFLICT (id) DO UPDATE SET
        payment_instructions = EXCLUDED.payment_instructions,
        legal_name = EXCLUDED.legal_name, legal_address = EXCLUDED.legal_address,
        gstin = EXCLUDED.gstin, tax_mode = EXCLUDED.tax_mode,
        cgst_bps = EXCLUDED.cgst_bps, sgst_bps = EXCLUDED.sgst_bps, igst_bps = EXCLUDED.igst_bps,
        contact_email = EXCLUDED.contact_email, contact_phone = EXCLUDED.contact_phone,
        updated_at = NOW()
      RETURNING *`);
    return serializeSettings(r as Row);
  } catch (e) { return rethrowSaas(e); }
}
/** Upstream completeness gate: invoices cannot be issued until the seller
 * identity + payment instructions exist (GSTIN required when tax applies). */
function assertBillingSettingsComplete(s: BillingSettings): void {
  const missing: string[] = [];
  if (!s.legal_name) missing.push("legal name");
  if (!s.legal_address) missing.push("legal address");
  if (!s.payment_instructions) missing.push("payment instructions");
  if (s.tax_mode !== "none" && !s.gstin) missing.push("GSTIN (required when tax is enabled)");
  if (missing.length) {
    throw new ApiError(422,
      `Billing settings are incomplete: ${missing.join(", ")} required before invoices can be issued. An admin must complete Admin → Billing settings first.`);
  }
}

// ------------------------------------------------------------------ plans
export async function savePlan(
  sql: Sql,
  input: {
    id?: number | null; name: string; slug: string; description?: string | null;
    trial_eligible: boolean; is_active: boolean; sort_order: number;
    monthly_amount_minor: number; yearly_amount_minor: number;
    entitlements: Record<string, unknown>;
  },
): Promise<PlanWithPrices> {
  const errors: Record<string, string[]> = {};
  const name = String(input.name ?? "").trim();
  const slug = String(input.slug ?? "").trim().toLowerCase();
  if (!name) errors.name = ["Plan name is required."];
  if (!SLUG_RE.test(slug)) errors.slug = ["Slug must be lowercase letters, numbers and single hyphens."];
  for (const key of ["monthly_amount_minor", "yearly_amount_minor"] as const) {
    if (!Number.isInteger(input[key]) || input[key] < 0) {
      errors[key] = [`${key} must be a non-negative integer (paise).`];
    }
  }
  if (!Number.isInteger(input.sort_order)) errors.sort_order = ["sort_order must be an integer."];
  if (Object.keys(errors).length) throw validation(errors);
  try {
    const clash = first<Row>(await sql`SELECT id FROM plans WHERE slug = ${slug}`);
    if (clash && num(clash.id) !== num(input.id ?? 0)) {
      throw new ApiError(409, `A plan with slug "${slug}" already exists.`);
    }
    let planId: number;
    if (input.id) {
      const updated = rows<Row>(await sql`
        UPDATE plans SET name = ${name}, slug = ${slug},
          description = ${input.description?.trim() ? input.description.trim() : null},
          trial_eligible = ${input.trial_eligible === true},
          is_active = ${input.is_active === true},
          sort_order = ${input.sort_order}, updated_at = NOW()
        WHERE id = ${input.id} RETURNING id`);
      if (!updated.length) throw new ApiError(404, "Plan not found.");
      planId = num(input.id);
    } else {
      const inserted = first<Row>(await sql`
        INSERT INTO plans (name, slug, description, trial_eligible, is_active, sort_order)
        VALUES (${name}, ${slug}, ${input.description?.trim() ? input.description.trim() : null},
                ${input.trial_eligible === true}, ${input.is_active === true}, ${input.sort_order})
        RETURNING id`);
      planId = num((inserted as Row).id);
    }
    // Price change = retire the old current row, insert a new one, so
    // invoices/subscriptions keep pointing at the price they bought.
    for (const [interval, amount] of [
      ["monthly", input.monthly_amount_minor], ["yearly", input.yearly_amount_minor],
    ] as const) {
      const current = first<Row>(await sql`
        SELECT id, amount_minor FROM plan_prices
        WHERE plan_id = ${planId} AND interval = ${interval} AND is_current = true
        ORDER BY id DESC LIMIT 1`);
      if (current && num(current.amount_minor) === amount) continue;
      if (current) {
        await sql`UPDATE plan_prices SET is_current = false, updated_at = NOW() WHERE id = ${num(current.id)}`;
      }
      await sql`
        INSERT INTO plan_prices (plan_id, interval, amount_minor, currency, is_current)
        VALUES (${planId}, ${interval}, ${amount}, 'INR', true)`;
    }
    await sql`DELETE FROM plan_entitlements WHERE plan_id = ${planId}`;
    for (const [key, value] of Object.entries(input.entitlements ?? {})) {
      await sql`
        INSERT INTO plan_entitlements (plan_id, feature_key, value)
        VALUES (${planId}, ${key}, ${JSON.stringify(value ?? null)}::jsonb)
        ON CONFLICT (plan_id, feature_key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`;
    }
    const catalogue = await getPlanCatalogue(sql, { includeInactive: true });
    const plan = catalogue.find((p) => p.id === planId);
    if (!plan) throw new ApiError(500, "Plan saved but could not be reloaded.");
    return plan;
  } catch (e) {
    if (isUniqueViolation(e)) throw new ApiError(409, `A plan with slug "${slug}" already exists.`);
    return rethrowSaas(e);
  }
}

export async function togglePlan(sql: Sql, planId: number): Promise<void> {
  try {
    const updated = rows<Row>(await sql`
      UPDATE plans SET is_active = NOT is_active, updated_at = NOW()
      WHERE id = ${planId} RETURNING id`);
    if (!updated.length) throw new ApiError(404, "Plan not found.");
  } catch (e) { return rethrowSaas(e); }
}

// ---------------------------------------------------------- subscriptions
async function defaultPlan(sql: Sql, planId?: number | null): Promise<Row | null> {
  if (planId) {
    return first<Row>(await sql`SELECT * FROM plans WHERE id = ${planId}`) ?? null;
  }
  return first<Row>(await sql`
    SELECT * FROM plans ORDER BY (slug = 'full') DESC, sort_order ASC, id ASC LIMIT 1`) ?? null;
}
async function currentPrice(sql: Sql, planId: number, interval: string): Promise<Row | null> {
  return first<Row>(await sql`
    SELECT * FROM plan_prices
    WHERE plan_id = ${planId} AND interval = ${interval} AND is_current = true
    ORDER BY id DESC LIMIT 1`) ?? null;
}

export async function transitionSubscription(
  sql: Sql, adminId: number, merchantId: number,
  action: SubscriptionAction, reason: string,
  opts: { planId?: number | null; endsAt?: string | null } = {},
): Promise<SubscriptionRow> {
  const actions: SubscriptionAction[] = ["activate", "suspend", "cancel", "extend", "plan", "past_due"];
  if (!actions.includes(action)) {
    throw validation({ action: [`action must be one of ${actions.join(", ")}.`] });
  }
  if (!String(reason ?? "").trim()) throw validation({ reason: ["A reason is required."] });
  const endsAtOpt = opts.endsAt ? toDate(opts.endsAt) : null;
  if (opts.endsAt && !endsAtOpt) throw validation({ ends_at: ["ends_at must be a valid date."] });
  try {
    const merchant = await fetchUser(sql, merchantId);
    if (!merchant) throw new ApiError(404, "Merchant not found.");
    if (merchant.role === "admin") throw new ApiError(403, "Admin accounts do not have subscriptions.");
    let sub = await latestSubscription(sql, merchantId);
    const now = new Date();
    if (!sub) {
      // Creates a legacy row if none (upstream): grandfathered merchants
      // get an explicit row the moment an admin acts on them.
      const plan = await defaultPlan(sql, opts.planId);
      if (!plan) throw new ApiError(422, "No plan exists yet. Create a plan first.");
      const inserted = first<Row>(await sql`
        INSERT INTO subscriptions
          (merchant_user_id, plan_id, plan_price_id, status, billing_interval, starts_at, ends_at)
        VALUES (${merchantId}, ${num(plan.id)}, NULL, 'legacy_grandfathered', 'monthly',
                ${now.toISOString()}, ${merchant.subscription_ends_at})
        RETURNING *`);
      sub = { ...serializeSubscription(inserted as Row), plan_name: String(plan.name) };
    }
    const fromStatus = sub.status;
    const interval = (sub.billing_interval === "yearly" ? "yearly" : "monthly") as "monthly" | "yearly";
    let { status, plan_id, plan_price_id, billing_interval, starts_at, ends_at,
      trial_ends_at, grace_ends_at, cancelled_at } = sub;
    let mirrorEndsAt = false;

    if (action === "activate") {
      status = "active"; cancelled_at = null; grace_ends_at = null;
      starts_at = starts_at ?? now.toISOString();
      ends_at = endsAtOpt?.toISOString() ??
        (isFuture(ends_at, now) ? ends_at : addInterval(now, interval).toISOString());
      mirrorEndsAt = true;
    } else if (action === "suspend") {
      status = "suspended";
    } else if (action === "cancel") {
      status = "cancelled"; cancelled_at = now.toISOString();
    } else if (action === "extend") {
      if (status === "trialing" && !endsAtOpt) {
        const base = isFuture(trial_ends_at, now) ? (toDate(trial_ends_at) as Date) : now;
        trial_ends_at = addInterval(base, interval).toISOString();
        ends_at = trial_ends_at;
      } else {
        const base = isFuture(ends_at, now) ? (toDate(ends_at) as Date) : now;
        ends_at = endsAtOpt?.toISOString() ?? addInterval(base, interval).toISOString();
        if (["expired", "cancelled", "past_due", "grace", "awaiting_payment"].includes(status)) {
          status = "active"; cancelled_at = null; grace_ends_at = null;
        }
      }
      mirrorEndsAt = true;
    } else if (action === "plan") {
      if (!opts.planId) throw validation({ plan_id: ["plan_id is required to change plan."] });
      const plan = await defaultPlan(sql, opts.planId);
      if (!plan) throw new ApiError(404, "Plan not found.");
      plan_id = num(plan.id);
      const price = await currentPrice(sql, plan_id, interval);
      plan_price_id = price ? num(price.id) : null;
      billing_interval = interval;
      if (status === "legacy_grandfathered" || status === "awaiting_payment") {
        status = "active"; starts_at = starts_at ?? now.toISOString();
        ends_at = endsAtOpt?.toISOString() ?? addInterval(now, interval).toISOString();
        mirrorEndsAt = true;
      } else if (endsAtOpt) {
        ends_at = endsAtOpt.toISOString();
      }
    } else if (action === "past_due") {
      status = "past_due";
      grace_ends_at = endsAtOpt?.toISOString() ?? addDays(now, PAST_DUE_GRACE_DAYS).toISOString();
    }

    const updated = rows<Row>(await sql`
      UPDATE subscriptions SET status = ${status}, plan_id = ${plan_id},
        plan_price_id = ${plan_price_id}, billing_interval = ${billing_interval},
        starts_at = ${starts_at}, ends_at = ${ends_at}, trial_ends_at = ${trial_ends_at},
        grace_ends_at = ${grace_ends_at}, cancelled_at = ${cancelled_at},
        version = version + 1, updated_at = NOW()
      WHERE id = ${sub.id} AND version = ${sub.version}
      RETURNING *`);
    if (!updated.length) {
      throw new ApiError(409, "Subscription changed while updating. Reload and try again.");
    }
    const result = serializeSubscription(updated[0]);
    const planRow = first<Row>(await sql`SELECT name FROM plans WHERE id = ${result.plan_id}`);
    if (planRow) result.plan_name = String(planRow.name);
    await recordSubscriptionEvent(sql, result, adminId, action, fromStatus, status,
      String(reason).trim(), { ...(opts.planId ? { plan_id: opts.planId } : {}) });
    if (mirrorEndsAt) {
      await sql`UPDATE users SET subscription_ends_at = ${result.ends_at}, updated_at = NOW()
                WHERE id = ${merchantId}`;
    }
    return result;
  } catch (e) { return rethrowSaas(e); }
}

export async function listSubscriptions(
  sql: Sql,
): Promise<(SubscriptionRow & { merchant_name: string; merchant_email: string; derived_status: string })[]> {
  try {
    const list = rows<Row>(await sql`
      SELECT s.*, p.name AS plan_name, u.name AS merchant_name, u.email AS merchant_email,
             u.role AS user_role, u.is_active AS user_is_active,
             u.approval_status AS user_approval_status,
             u.subscription_ends_at AS user_subscription_ends_at
      FROM subscriptions s
      JOIN plans p ON p.id = s.plan_id
      JOIN users u ON u.id = s.merchant_user_id
      WHERE s.id = (SELECT MAX(s2.id) FROM subscriptions s2 WHERE s2.merchant_user_id = s.merchant_user_id)
      ORDER BY s.updated_at DESC, s.id DESC`);
    return list.map((r) => {
      const sub = serializeSubscription(r);
      return {
        ...sub,
        merchant_name: String(r.merchant_name), merchant_email: String(r.merchant_email),
        derived_status: deriveSubscriptionStatus({
          role: String(r.user_role), isActive: r.user_is_active === true,
          approvalStatus: String(r.user_approval_status ?? "approved"),
          subscriptionEndsAt: isoOrNull(r.user_subscription_ends_at), subscription: sub,
        }),
      };
    });
  } catch (e) { return rethrowSaas(e); }
}

export async function getMerchantSubscriptionDetail(
  sql: Sql, merchantId: number,
): Promise<{
  merchant: Record<string, unknown>; entitlement: Entitlement; events: SubscriptionEventRow[];
} | null> {
  const merchant = await fetchUser(sql, merchantId);
  if (!merchant || merchant.role === "admin") return null;
  const entitlement = await getMerchantEntitlement(sql, { id: merchantId, role: merchant.role });
  let events: SubscriptionEventRow[] = [];
  if (entitlement.installed) {
    try {
      const list = rows<Row>(await sql`
        SELECT * FROM subscription_events WHERE merchant_user_id = ${merchantId}
        ORDER BY id DESC LIMIT 50`);
      events = list.map((r) => ({
        id: num(r.id), subscription_id: num(r.subscription_id),
        merchant_user_id: num(r.merchant_user_id), actor_user_id: numOrNull(r.actor_user_id),
        event_type: String(r.event_type), from_status: (r.from_status as string | null) ?? null,
        to_status: String(r.to_status), reason: String(r.reason),
        metadata: r.metadata == null ? null : jsonObj(r.metadata),
        created_at: isoOrNull(r.created_at) ?? "",
      }));
    } catch (e) {
      if (!isMissingSaasSchema(e)) throw e;
    }
  }
  return {
    merchant: {
      id: merchant.id, name: merchant.name, email: merchant.email,
      business_name: merchant.business_name, role: merchant.role,
      is_active: merchant.is_active, approval_status: merchant.approval_status,
      subscription_ends_at: merchant.subscription_ends_at,
      approved_at: merchant.approved_at, created_at: merchant.created_at,
    },
    entitlement, events,
  };
}

/** Settlement extension math shared by admin approval + gateway checkout:
 * extend from the current paid-through date when it is still in the
 * future (renewing early never loses days), otherwise from now. Trial
 * rows carry ends_at = trial_ends_at, so paying mid-trial extends from
 * the trial end. */
async function settleInvoiceSubscription(
  sql: Sql, invoice: InvoiceRow, actorId: number | null, reason: string,
): Promise<SubscriptionRow> {
  const now = new Date();
  const interval = (invoice.billing_interval === "yearly" ? "yearly" : "monthly") as "monthly" | "yearly";
  const existing = await latestSubscription(sql, invoice.merchant_user_id);
  const base = existing && isFuture(existing.ends_at, now) ? (toDate(existing.ends_at) as Date) : now;
  const newEnds = addInterval(base, interval).toISOString();
  let result: SubscriptionRow;
  if (existing) {
    const updated = rows<Row>(await sql`
      UPDATE subscriptions SET plan_id = ${invoice.plan_id},
        plan_price_id = ${invoice.plan_price_id}, billing_interval = ${interval},
        status = 'active', starts_at = COALESCE(starts_at, ${now.toISOString()}),
        ends_at = ${newEnds}, grace_ends_at = NULL, cancelled_at = NULL,
        version = version + 1, updated_at = NOW()
      WHERE id = ${existing.id} AND version = ${existing.version}
      RETURNING *`);
    if (!updated.length) {
      throw new ApiError(409, "Subscription changed while settling payment. Reload and try again.");
    }
    result = serializeSubscription(updated[0]);
    await recordSubscriptionEvent(sql, result, actorId,
      existing.status === "active" || existing.status === "trialing" ? "renewed" : "activated",
      existing.status, "active", reason, { invoice_id: invoice.id, invoice_number: invoice.number });
  } else {
    const inserted = first<Row>(await sql`
      INSERT INTO subscriptions
        (merchant_user_id, plan_id, plan_price_id, status, billing_interval, starts_at, ends_at)
      VALUES (${invoice.merchant_user_id}, ${invoice.plan_id}, ${invoice.plan_price_id},
              'active', ${interval}, ${now.toISOString()}, ${newEnds})
      RETURNING *`);
    result = serializeSubscription(inserted as Row);
    await recordSubscriptionEvent(sql, result, actorId, "activated", null, "active", reason,
      { invoice_id: invoice.id, invoice_number: invoice.number });
  }
  const planRow = first<Row>(await sql`SELECT name FROM plans WHERE id = ${result.plan_id}`);
  if (planRow) result.plan_name = String(planRow.name);
  await sql`UPDATE users SET subscription_ends_at = ${newEnds}, updated_at = NOW()
            WHERE id = ${invoice.merchant_user_id}`;
  return result;
}

// ---------------------------------------------------------------- invoices
export async function requestInvoice(
  sql: Sql,
  merchant: { id: number; name: string; email: string; business_name?: string | null },
  planPriceId: number,
): Promise<InvoiceRow> {
  try {
    const user = await fetchUser(sql, merchant.id);
    if (!user) throw new ApiError(404, "Merchant not found.");
    if (user.role === "admin") throw new ApiError(403, "Admin accounts do not need a subscription invoice.");
    if (user.approval_status !== "approved") {
      throw new ApiError(403, "Your account is awaiting approval. You can subscribe once an admin approves it.");
    }
    const price = first<Row>(await sql`
      SELECT pp.*, p.name AS plan_name, p.is_active AS plan_is_active
      FROM plan_prices pp JOIN plans p ON p.id = pp.plan_id
      WHERE pp.id = ${planPriceId}`);
    if (!price) throw validation({ plan_price_id: ["Plan price not found."] });
    if (price.is_current !== true || price.plan_is_active !== true) {
      throw validation({ plan_price_id: ["This plan price is no longer available. Reload the plans and try again."] });
    }
    if (num(price.amount_minor) < 1) {
      throw validation({ plan_price_id: ["This plan is free and does not need an invoice."] });
    }
    const settings = await getBillingSettings(sql);
    assertBillingSettingsComplete(settings);

    const now = new Date();
    // Expire stale manual invoices: unpaid/overdue, past due + window,
    // with no payment under verification (those keep their status).
    await sql`
      UPDATE invoices SET status = 'expired', updated_at = NOW()
      WHERE merchant_user_id = ${merchant.id} AND status IN ('unpaid', 'overdue')
        AND due_at IS NOT NULL AND due_at < ${addDays(now, -STALE_INVOICE_WINDOW_DAYS).toISOString()}`;
    // Dedupe: an open invoice for the same price is returned as-is.
    const open = first<Row>(await sql`
      SELECT i.*, p.name AS plan_name FROM invoices i JOIN plans p ON p.id = i.plan_id
      WHERE i.merchant_user_id = ${merchant.id} AND i.plan_price_id = ${planPriceId}
        AND i.status IN ('unpaid', 'overdue', 'pending_verification')
      ORDER BY i.id DESC LIMIT 1`);
    if (open) return serializeInvoice(open);

    const subtotal = num(price.amount_minor);
    const breakdown = taxBreakdown(subtotal, settings);
    const tax = Object.values(breakdown).reduce((a, b) => a + b, 0);
    const issuedAt = now.toISOString();
    const dueAt = addDays(now, INVOICE_DUE_DAYS).toISOString();
    const seller = {
      legal_name: settings.legal_name, legal_address: settings.legal_address,
      gstin: settings.gstin, contact_email: settings.contact_email,
      contact_phone: settings.contact_phone,
    };
    const buyer = {
      name: merchant.name, email: merchant.email,
      business_name: merchant.business_name ?? user.business_name,
    };
    const inserted = first<Row>(await sql`
      INSERT INTO invoices
        (merchant_user_id, plan_id, plan_price_id, billing_interval, status, currency,
         subtotal_minor, tax_minor, total_minor, tax_breakdown, seller_snapshot,
         buyer_snapshot, issued_at, due_at)
      VALUES (${merchant.id}, ${num(price.plan_id)}, ${planPriceId}, ${String(price.interval)},
              'unpaid', ${String(price.currency ?? "INR")}, ${subtotal}, ${tax}, ${subtotal + tax},
              ${JSON.stringify(breakdown)}::jsonb, ${JSON.stringify(seller)}::jsonb,
              ${JSON.stringify(buyer)}::jsonb, ${issuedAt}, ${dueAt})
      RETURNING *`);
    const invoice = serializeInvoice(inserted as Row);
    // Number from the row id: unique without a sequence race.
    const number = `BILL-${now.getUTCFullYear()}-${String(invoice.id).padStart(8, "0")}`;
    await sql`UPDATE invoices SET number = ${number}, updated_at = NOW() WHERE id = ${invoice.id}`;
    invoice.number = number;
    invoice.plan_name = String(price.plan_name);
    await sql`
      INSERT INTO invoice_items
        (invoice_id, description, quantity, unit_amount_minor, subtotal_minor, tax_minor, total_minor)
      VALUES (${invoice.id}, ${`${String(price.plan_name)} (${String(price.interval)})`},
              1, ${subtotal}, ${subtotal}, ${tax}, ${subtotal + tax})`;
    return invoice;
  } catch (e) { return rethrowSaas(e); }
}

export async function listMerchantInvoices(sql: Sql, merchantId: number): Promise<InvoiceRow[]> {
  try {
    const list = rows<Row>(await sql`
      SELECT i.*, p.name AS plan_name FROM invoices i JOIN plans p ON p.id = i.plan_id
      WHERE i.merchant_user_id = ${merchantId} ORDER BY i.id DESC LIMIT 100`);
    return list.map(serializeInvoice);
  } catch (e) { return rethrowSaas(e); }
}

async function invoicePayments(sql: Sql, invoiceId: number): Promise<BillingPaymentRow[]> {
  const list = rows<Row>(await sql`
    SELECT * FROM billing_payments WHERE invoice_id = ${invoiceId} ORDER BY id DESC`);
  return list.map(serializePayment);
}

/** Null when the invoice does not exist OR is not the merchant's (route
 * maps both to 404 — ownership is never leaked). */
export async function getMerchantInvoice(
  sql: Sql, merchantId: number, invoiceId: number,
): Promise<{ invoice: InvoiceRow; payments: BillingPaymentRow[] } | null> {
  try {
    const r = first<Row>(await sql`
      SELECT i.*, p.name AS plan_name FROM invoices i JOIN plans p ON p.id = i.plan_id
      WHERE i.id = ${invoiceId} AND i.merchant_user_id = ${merchantId}`);
    if (!r) return null;
    return { invoice: serializeInvoice(r), payments: await invoicePayments(sql, invoiceId) };
  } catch (e) { return rethrowSaas(e); }
}

export async function submitBillingPayment(
  sql: Sql, merchantId: number, invoiceId: number, reference: string, reportedPaidAt: string,
): Promise<BillingPaymentRow> {
  const normalized = normalizeReference(reference);
  if (!REFERENCE_RE.test(normalized)) {
    throw validation({ reference: ["Reference must be 6–80 characters: letters, numbers and hyphens (your UPI UTR / bank reference)."] });
  }
  const paidAt = toDate(reportedPaidAt);
  if (!paidAt) throw validation({ reported_paid_at: ["reported_paid_at must be a valid date."] });
  if (paidAt.getTime() > Date.now() + 5 * 60 * 1000) {
    throw validation({ reported_paid_at: ["Payment date cannot be in the future."] });
  }
  try {
    const inv = first<Row>(await sql`
      SELECT * FROM invoices WHERE id = ${invoiceId} AND merchant_user_id = ${merchantId}`);
    if (!inv) throw new ApiError(404, "Invoice not found.");
    const invoice = serializeInvoice(inv);
    if (invoice.status === "pending_verification") {
      throw new ApiError(422, "A payment for this invoice is already awaiting verification.");
    }
    if (!["unpaid", "overdue"].includes(invoice.status)) {
      throw new ApiError(422, `This invoice is ${invoice.status} and cannot accept a payment reference.`);
    }
    const gateway = first<Row>(await sql`
      SELECT id FROM billing_payments
      WHERE invoice_id = ${invoiceId} AND gateway_order_id IS NOT NULL
        AND status IN ('pending_verification', 'verified') LIMIT 1`);
    if (gateway) {
      throw new ApiError(422, "This invoice is being paid through gateway checkout; a manual reference cannot be submitted for it.");
    }
    const duplicate = first<Row>(await sql`
      SELECT id FROM billing_payments
      WHERE reference_normalized = ${normalized}
        AND status IN ('pending_verification', 'verified') LIMIT 1`);
    if (duplicate) {
      throw validation({ reference: ["This reference has already been submitted."] });
    }
    let payment: BillingPaymentRow;
    try {
      const inserted = first<Row>(await sql`
        INSERT INTO billing_payments
          (invoice_id, merchant_user_id, status, reference, reference_normalized,
           active_reference, reported_paid_at)
        VALUES (${invoiceId}, ${merchantId}, 'pending_verification',
                ${String(reference).trim()}, ${normalized}, ${normalized}, ${paidAt.toISOString()})
        RETURNING *`);
      payment = serializePayment(inserted as Row);
    } catch (e) {
      // active_reference/verified_reference unique columns are the race backstop.
      if (isUniqueViolation(e)) throw validation({ reference: ["This reference has already been submitted."] });
      throw e;
    }
    const moved = rows<Row>(await sql`
      UPDATE invoices SET status = 'pending_verification', updated_at = NOW()
      WHERE id = ${invoiceId} AND status IN ('unpaid', 'overdue') RETURNING id`);
    if (!moved.length) {
      await sql`UPDATE billing_payments SET status = 'cancelled', active_reference = NULL,
                updated_at = NOW() WHERE id = ${payment.id}`;
      throw new ApiError(409, "Invoice status changed while submitting. Reload and try again.");
    }
    await sql`
      INSERT INTO billing_payment_attempts (billing_payment_id, action, note, actor_user_id)
      VALUES (${payment.id}, 'submitted', 'Merchant submitted payment reference for verification.', ${merchantId})`;
    return payment;
  } catch (e) { return rethrowSaas(e); }
}

export async function cancelBillingPayment(
  sql: Sql, merchantId: number, paymentId: number,
): Promise<void> {
  try {
    const r = first<Row>(await sql`
      SELECT * FROM billing_payments WHERE id = ${paymentId} AND merchant_user_id = ${merchantId}`);
    if (!r) throw new ApiError(404, "Payment not found.");
    const payment = serializePayment(r);
    if (payment.status !== "pending_verification") {
      throw new ApiError(422, `Only a payment awaiting verification can be cancelled (this one is ${payment.status}).`);
    }
    const updated = rows<Row>(await sql`
      UPDATE billing_payments SET status = 'cancelled', active_reference = NULL, updated_at = NOW()
      WHERE id = ${paymentId} AND status = 'pending_verification' RETURNING id`);
    if (!updated.length) throw new ApiError(409, "Payment status changed. Reload and try again.");
    await reopenInvoiceIfNoPending(sql, payment.invoice_id);
    await sql`
      INSERT INTO billing_payment_attempts (billing_payment_id, action, note, actor_user_id)
      VALUES (${paymentId}, 'cancelled', 'Merchant cancelled the submitted reference.', ${merchantId})`;
  } catch (e) { return rethrowSaas(e); }
}

/** After a pending payment leaves pending_verification without paying,
 * the invoice returns to unpaid/overdue (unless another payment pends). */
async function reopenInvoiceIfNoPending(sql: Sql, invoiceId: number): Promise<void> {
  const pending = first<Row>(await sql`
    SELECT id FROM billing_payments
    WHERE invoice_id = ${invoiceId} AND status = 'pending_verification' LIMIT 1`);
  if (pending) return;
  await sql`
    UPDATE invoices SET
      status = CASE WHEN due_at IS NOT NULL AND due_at < NOW() THEN 'overdue' ELSE 'unpaid' END,
      updated_at = NOW()
    WHERE id = ${invoiceId} AND status = 'pending_verification'`;
}

// ------------------------------------------------------------ admin billing
export async function listAdminInvoices(sql: Sql, status?: string | null): Promise<InvoiceRow[]> {
  try {
    const list = rows<Row>(status
      ? await sql`
          SELECT i.*, p.name AS plan_name, u.name AS merchant_name, u.email AS merchant_email
          FROM invoices i JOIN plans p ON p.id = i.plan_id JOIN users u ON u.id = i.merchant_user_id
          WHERE i.status = ${status} ORDER BY i.id DESC LIMIT 200`
      : await sql`
          SELECT i.*, p.name AS plan_name, u.name AS merchant_name, u.email AS merchant_email
          FROM invoices i JOIN plans p ON p.id = i.plan_id JOIN users u ON u.id = i.merchant_user_id
          ORDER BY i.id DESC LIMIT 200`);
    return list.map(serializeInvoice);
  } catch (e) { return rethrowSaas(e); }
}

export async function getAdminInvoice(
  sql: Sql, invoiceId: number,
): Promise<{ invoice: InvoiceRow; payments: BillingPaymentRow[]; creditNotes: CreditNoteRow[] } | null> {
  try {
    const r = first<Row>(await sql`
      SELECT i.*, p.name AS plan_name, u.name AS merchant_name, u.email AS merchant_email
      FROM invoices i JOIN plans p ON p.id = i.plan_id JOIN users u ON u.id = i.merchant_user_id
      WHERE i.id = ${invoiceId}`);
    if (!r) return null;
    const creditRows = rows<Row>(await sql`
      SELECT * FROM credit_notes WHERE invoice_id = ${invoiceId} ORDER BY id DESC`);
    return {
      invoice: serializeInvoice(r),
      payments: await invoicePayments(sql, invoiceId),
      creditNotes: creditRows.map(serializeCreditNote),
    };
  } catch (e) { return rethrowSaas(e); }
}

/** Admin approval with the full upstream bank-evidence checklist. The
 * merchant's reference alone never activates anything — the admin must
 * attest, field by field, that the bank record matches. Idempotent when
 * the payment is already verified and the invoice already paid. */
export async function approveBillingPayment(
  sql: Sql, adminId: number, paymentId: number, evidence: ApproveEvidence,
): Promise<SubscriptionRow> {
  const errors: Record<string, string[]> = {};
  const bankRef = normalizeReference(evidence.bank_reference ?? "");
  if (!bankRef) errors.bank_reference = ["Bank reference is required."];
  if (!Number.isInteger(evidence.amount_minor) || evidence.amount_minor < 1) {
    errors.amount_minor = ["Verified amount (paise) must be a positive integer."];
  }
  const paidAt = toDate(evidence.paid_at);
  if (!paidAt) errors.paid_at = ["Verified payment date is required."];
  else if (paidAt.getTime() > Date.now() + 5 * 60 * 1000) {
    errors.paid_at = ["Verified payment date cannot be in the future."];
  }
  if (!String(evidence.receiving_account ?? "").trim()) {
    errors.receiving_account = ["Receiving account is required."];
  }
  if (!String(evidence.bank_record_locator ?? "").trim()) {
    errors.bank_record_locator = ["Bank record locator (statement line / entry id) is required."];
  }
  if (!String(evidence.reason ?? "").trim()) errors.reason = ["A reason is required."];
  if (!String(evidence.evidence_source ?? "").trim()) {
    errors.evidence_source = ["Evidence source is required (e.g. bank_statement, bank_portal)."];
  }
  const checklist: [keyof ApproveEvidence, string][] = [
    ["bank_record_checked", "Confirm you checked the bank record."],
    ["reference_checked", "Confirm the bank reference matches the submitted reference."],
    ["amount_checked", "Confirm the amount matches the invoice total."],
    ["date_checked", "Confirm the payment date matches the bank record."],
    ["receiving_account_checked", "Confirm the money reached the receiving account."],
  ];
  for (const [key, msg] of checklist) {
    if (evidence[key] !== true) errors[key] = [msg];
  }
  if (Object.keys(errors).length) throw validation(errors);

  try {
    const r = first<Row>(await sql`
      SELECT bp.*, i.status AS invoice_status, i.total_minor AS invoice_total_minor
      FROM billing_payments bp JOIN invoices i ON i.id = bp.invoice_id
      WHERE bp.id = ${paymentId}`);
    if (!r) throw new ApiError(404, "Payment not found.");
    const payment = serializePayment(r);
    const invRow = first<Row>(await sql`
      SELECT i.*, p.name AS plan_name FROM invoices i JOIN plans p ON p.id = i.plan_id
      WHERE i.id = ${payment.invoice_id}`);
    const invoice = serializeInvoice(invRow as Row);

    if (payment.status === "verified" && invoice.status === "paid") {
      const sub = await latestSubscription(sql, invoice.merchant_user_id);
      if (sub) return sub; // idempotent replay: already settled once
    }
    if (payment.status !== "pending_verification") {
      throw new ApiError(422, `Only a payment awaiting verification can be approved (this one is ${payment.status}).`);
    }
    if (invoice.status === "paid") {
      throw new ApiError(422, "This invoice is already paid; approving another payment would double-credit the merchant.");
    }
    if (evidence.amount_minor !== invoice.total_minor) {
      throw validation({
        amount_minor: [`Verified amount ${formatMinor(evidence.amount_minor)} does not equal the invoice total ${formatMinor(invoice.total_minor)}.`],
      });
    }
    if (bankRef !== payment.reference_normalized) {
      throw validation({
        bank_reference: ["Bank reference does not match the reference the merchant submitted."],
      });
    }

    const verified = rows<Row>(await sql`
      UPDATE billing_payments SET status = 'verified',
        verified_paid_at = ${(paidAt as Date).toISOString()},
        verified_amount_minor = ${evidence.amount_minor},
        verified_by = ${adminId}, verified_reference = ${bankRef},
        active_reference = NULL, updated_at = NOW()
      WHERE id = ${paymentId} AND status = 'pending_verification'
      RETURNING id`);
    if (!verified.length) {
      const again = first<Row>(await sql`SELECT status FROM billing_payments WHERE id = ${paymentId}`);
      if (again?.status === "verified") {
        const sub = await latestSubscription(sql, invoice.merchant_user_id);
        if (sub) return sub;
      }
      throw new ApiError(409, "Payment status changed while approving. Reload and try again.");
    }
    const paid = rows<Row>(await sql`
      UPDATE invoices SET status = 'paid', paid_at = ${(paidAt as Date).toISOString()}, updated_at = NOW()
      WHERE id = ${invoice.id} AND status IN ('pending_verification', 'unpaid', 'overdue')
      RETURNING id`);
    if (!paid.length) {
      // Lost a race with another settlement: revert our verification so
      // the merchant is never double-credited, then report conflict.
      await sql`
        UPDATE billing_payments SET status = 'pending_verification',
          verified_paid_at = NULL, verified_amount_minor = NULL, verified_by = NULL,
          verified_reference = NULL, active_reference = ${bankRef}, updated_at = NOW()
        WHERE id = ${paymentId} AND status = 'verified'`;
      throw new ApiError(409, "Invoice was settled by another payment. Reload and review before approving.");
    }
    await sql`
      INSERT INTO billing_payment_verifications
        (billing_payment_id, admin_user_id, decision, bank_evidence_reference, reason,
         verified_amount_minor, verified_paid_at, evidence_source, bank_record_locator,
         receiving_account, checklist, verified_at)
      VALUES (${paymentId}, ${adminId}, 'approved', ${bankRef}, ${String(evidence.reason).trim()},
              ${evidence.amount_minor}, ${(paidAt as Date).toISOString()},
              ${String(evidence.evidence_source).trim().slice(0, 40)},
              ${String(evidence.bank_record_locator).trim().slice(0, 255)},
              ${String(evidence.receiving_account).trim().slice(0, 120)},
              ${JSON.stringify({
                bank_record_checked: true, reference_checked: true, amount_checked: true,
                date_checked: true, receiving_account_checked: true,
              })}::jsonb, NOW())`;
    await sql`
      INSERT INTO billing_payment_attempts (billing_payment_id, action, note, actor_user_id)
      VALUES (${paymentId}, 'approved', ${String(evidence.reason).trim()}, ${adminId})`;
    return await settleInvoiceSubscription(sql, { ...invoice, status: "paid" }, adminId,
      `Invoice ${invoice.number ?? invoice.id} paid (bank-verified reference ${bankRef}).`);
  } catch (e) {
    if (isUniqueViolation(e)) {
      throw validation({ bank_reference: ["This bank reference has already been verified for another payment."] });
    }
    return rethrowSaas(e);
  }
}

export async function rejectBillingPayment(
  sql: Sql, adminId: number, paymentId: number, reason: string,
): Promise<void> {
  if (!String(reason ?? "").trim()) throw validation({ reason: ["A rejection reason is required."] });
  try {
    const r = first<Row>(await sql`SELECT * FROM billing_payments WHERE id = ${paymentId}`);
    if (!r) throw new ApiError(404, "Payment not found.");
    const payment = serializePayment(r);
    if (payment.status === "rejected") return; // idempotent
    if (payment.status !== "pending_verification") {
      throw new ApiError(422, `Only a payment awaiting verification can be rejected (this one is ${payment.status}).`);
    }
    const updated = rows<Row>(await sql`
      UPDATE billing_payments SET status = 'rejected',
        rejection_reason = ${String(reason).trim()}, active_reference = NULL, updated_at = NOW()
      WHERE id = ${paymentId} AND status = 'pending_verification' RETURNING id`);
    if (!updated.length) throw new ApiError(409, "Payment status changed. Reload and try again.");
    await reopenInvoiceIfNoPending(sql, payment.invoice_id);
    await sql`
      INSERT INTO billing_payment_verifications
        (billing_payment_id, admin_user_id, decision, reason, verified_at)
      VALUES (${paymentId}, ${adminId}, 'rejected', ${String(reason).trim()}, NOW())`;
    await sql`
      INSERT INTO billing_payment_attempts (billing_payment_id, action, note, actor_user_id)
      VALUES (${paymentId}, 'rejected', ${String(reason).trim()}, ${adminId})`;
  } catch (e) { return rethrowSaas(e); }
}

export async function cancelInvoice(
  sql: Sql, adminId: number, invoiceId: number, reason: string,
): Promise<void> {
  if (!String(reason ?? "").trim()) throw validation({ reason: ["A cancellation reason is required."] });
  try {
    const r = first<Row>(await sql`SELECT * FROM invoices WHERE id = ${invoiceId}`);
    if (!r) throw new ApiError(404, "Invoice not found.");
    const invoice = serializeInvoice(r);
    if (invoice.status === "cancelled") return; // idempotent
    if (invoice.status === "paid") {
      throw new ApiError(422, "A paid invoice cannot be cancelled; issue a credit note instead.");
    }
    const updated = rows<Row>(await sql`
      UPDATE invoices SET status = 'cancelled', updated_at = NOW()
      WHERE id = ${invoiceId} AND status IN ('draft', 'unpaid', 'overdue', 'pending_verification', 'expired')
      RETURNING id`);
    if (!updated.length) throw new ApiError(409, "Invoice status changed. Reload and try again.");
    await sql`
      UPDATE billing_payments SET status = 'cancelled', active_reference = NULL, updated_at = NOW()
      WHERE invoice_id = ${invoiceId} AND status = 'pending_verification'`;
    await sql`
      INSERT INTO billing_reconciliation_records (invoice_id, admin_user_id, result, note)
      VALUES (${invoiceId}, ${adminId}, 'cancelled', ${String(reason).trim()})`;
  } catch (e) { return rethrowSaas(e); }
}

export async function issueCreditNote(
  sql: Sql, adminId: number, invoiceId: number, amountMinor: number,
  externalRefundReference: string | null, reason: string,
): Promise<CreditNoteRow> {
  const errors: Record<string, string[]> = {};
  if (!Number.isInteger(amountMinor) || amountMinor < 1) {
    errors.amount_minor = ["Credit amount (paise) must be a positive integer."];
  }
  if (!String(externalRefundReference ?? "").trim()) {
    errors.external_refund_reference = ["External refund reference is required."];
  }
  if (!String(reason ?? "").trim()) errors.reason = ["A reason is required."];
  if (Object.keys(errors).length) throw validation(errors);
  try {
    const r = first<Row>(await sql`SELECT * FROM invoices WHERE id = ${invoiceId}`);
    if (!r) throw new ApiError(404, "Invoice not found.");
    const invoice = serializeInvoice(r);
    if (invoice.status !== "paid") {
      throw new ApiError(422, "Credit notes can only be issued against paid invoices.");
    }
    const existing = first<Row>(await sql`
      SELECT COALESCE(SUM(amount_minor), 0) AS total FROM credit_notes WHERE invoice_id = ${invoiceId}`);
    if (num(existing?.total) + amountMinor > invoice.total_minor) {
      throw validation({
        amount_minor: [`Credit notes for this invoice would exceed its total ${formatMinor(invoice.total_minor)} (already credited ${formatMinor(num(existing?.total))}).`],
      });
    }
    const inserted = first<Row>(await sql`
      INSERT INTO credit_notes
        (invoice_id, merchant_user_id, admin_user_id, amount_minor, currency,
         external_refund_reference, reason, issued_at, refund_status)
      VALUES (${invoiceId}, ${invoice.merchant_user_id}, ${adminId}, ${amountMinor},
              ${invoice.currency}, ${String(externalRefundReference).trim()},
              ${String(reason).trim()}, NOW(), 'unverified')
      RETURNING *`);
    const note = serializeCreditNote(inserted as Row);
    const number = `CN-${new Date().getUTCFullYear()}-${String(note.id).padStart(8, "0")}`;
    await sql`UPDATE credit_notes SET number = ${number}, updated_at = NOW() WHERE id = ${note.id}`;
    note.number = number;
    return note;
  } catch (e) {
    if (isUniqueViolation(e)) {
      throw new ApiError(409, "A credit note with this external refund reference already exists.");
    }
    return rethrowSaas(e);
  }
}

export async function verifyCreditNoteRefund(
  sql: Sql, adminId: number, creditNoteId: number,
  evidence: {
    refund_status: string; refund_record_date: string;
    refund_evidence_source: string; refund_record_locator: string; reason: string;
  },
): Promise<CreditNoteRow> {
  const errors: Record<string, string[]> = {};
  const status = String(evidence.refund_status ?? "").trim();
  if (!["refunded", "failed", "pending"].includes(status)) {
    errors.refund_status = ["refund_status must be refunded, failed or pending."];
  }
  const recordDate = toDate(evidence.refund_record_date);
  if (!recordDate) errors.refund_record_date = ["Refund record date is required."];
  else if (recordDate.getTime() > Date.now() + 5 * 60 * 1000) {
    errors.refund_record_date = ["Refund record date cannot be in the future."];
  }
  if (!String(evidence.refund_evidence_source ?? "").trim()) {
    errors.refund_evidence_source = ["Refund evidence source is required."];
  }
  if (!String(evidence.refund_record_locator ?? "").trim()) {
    errors.refund_record_locator = ["Refund record locator is required."];
  }
  if (!String(evidence.reason ?? "").trim()) errors.reason = ["A reason is required."];
  if (Object.keys(errors).length) throw validation(errors);
  try {
    const verified = status === "refunded";
    const updated = rows<Row>(await sql`
      UPDATE credit_notes SET refund_status = ${status},
        refund_record_date = ${(recordDate as Date).toISOString()},
        refund_evidence_source = ${String(evidence.refund_evidence_source).trim().slice(0, 40)},
        refund_record_locator = ${String(evidence.refund_record_locator).trim().slice(0, 255)},
        refund_verification_reason = ${String(evidence.reason).trim()},
        refund_verified_by = ${verified ? adminId : null},
        refund_verified_at = ${verified ? new Date().toISOString() : null},
        updated_at = NOW()
      WHERE id = ${creditNoteId} RETURNING *`);
    if (!updated.length) throw new ApiError(404, "Credit note not found.");
    return serializeCreditNote(updated[0]);
  } catch (e) { return rethrowSaas(e); }
}

export async function reconcileInvoice(
  sql: Sql, adminId: number, invoiceId: number, result: string, note: string,
  paymentId?: number | null,
): Promise<Row> {
  const cleanResult = String(result ?? "").trim();
  if (!cleanResult || cleanResult.length > 32) {
    throw validation({ result: ["result is required (at most 32 characters)."] });
  }
  if (!String(note ?? "").trim()) throw validation({ note: ["A reconciliation note is required."] });
  try {
    const inv = first<Row>(await sql`SELECT id FROM invoices WHERE id = ${invoiceId}`);
    if (!inv) throw new ApiError(404, "Invoice not found.");
    if (paymentId) {
      const pay = first<Row>(await sql`
        SELECT id FROM billing_payments WHERE id = ${paymentId} AND invoice_id = ${invoiceId}`);
      if (!pay) throw new ApiError(404, "Payment not found for this invoice.");
    }
    const inserted = first<Row>(await sql`
      INSERT INTO billing_reconciliation_records
        (invoice_id, billing_payment_id, admin_user_id, result, note)
      VALUES (${invoiceId}, ${paymentId ?? null}, ${adminId}, ${cleanResult}, ${String(note).trim()})
      RETURNING *`);
    return inserted as Row;
  } catch (e) { return rethrowSaas(e); }
}

// ----------------------------------------------------------------- contact
export async function createContactMessage(
  sql: Sql, input: { name: string; email: string; subject: string; message: string },
): Promise<void> {
  const errors: Record<string, string[]> = {};
  const name = String(input.name ?? "").trim();
  const email = String(input.email ?? "").trim();
  const subject = String(input.subject ?? "").trim();
  const message = String(input.message ?? "").trim();
  if (!name || name.length > 100) errors.name = ["Name is required (at most 100 characters)."];
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    errors.email = ["A valid email address is required."];
  }
  if (!subject || subject.length > 160) errors.subject = ["Subject is required (at most 160 characters)."];
  if (!message || message.length > 5000) errors.message = ["Message is required (at most 5000 characters)."];
  if (Object.keys(errors).length) throw validation(errors);
  try {
    await sql`
      INSERT INTO contact_messages (name, email, subject, message)
      VALUES (${name}, ${email}, ${subject}, ${message})`;
  } catch (e) { return rethrowSaas(e); }
}

export async function listContactMessages(sql: Sql): Promise<ContactMessageRow[]> {
  try {
    const list = rows<Row>(await sql`
      SELECT * FROM contact_messages ORDER BY id DESC LIMIT 200`);
    return list.map((r) => ({
      id: num(r.id), name: String(r.name), email: String(r.email),
      subject: String(r.subject), message: String(r.message),
      created_at: isoOrNull(r.created_at) ?? "",
    }));
  } catch (e) { return rethrowSaas(e); }
}

// -------------------------------------------------------- merchant approval
/** Approve/reject/pending. On approval, a merchant with NO orders yet and
 * no subscription starts a 14-day trial on the first trial-eligible PAID
 * plan; if paid plans exist but none is trial-eligible they land in
 * awaiting_payment. Grandfathered merchants (existing orders, no
 * subscription) are never forced into trial/awaiting_payment, and when
 * only the free Full-access plan exists nothing changes at all — existing
 * behaviour is preserved until the admin creates paid plans. */
export async function setMerchantApproval(
  sql: Sql, adminId: number, merchantId: number,
  decision: "approved" | "rejected" | "pending",
): Promise<void> {
  if (!["approved", "rejected", "pending"].includes(decision)) {
    throw validation({ decision: ["decision must be approved, rejected or pending."] });
  }
  try {
    const merchant = await fetchUser(sql, merchantId);
    if (!merchant) throw new ApiError(404, "Merchant not found.");
    if (merchant.role === "admin") throw new ApiError(403, "Admin accounts do not need approval.");
    const now = new Date();
    await sql`
      UPDATE users SET approval_status = ${decision},
        approved_at = ${decision === "approved" ? now.toISOString() : null},
        updated_at = NOW()
      WHERE id = ${merchantId}`;
    if (decision !== "approved") return;
    if (await latestSubscription(sql, merchantId)) return;
    const orderCount = first<Row>(await sql`
      SELECT COUNT(*) AS c FROM orders WHERE user_id = ${merchantId}`);
    if (num(orderCount?.c) > 0) return; // grandfathered: leave untouched
    const paidPlans = rows<Row>(await sql`
      SELECT p.*, pp.id AS price_id, pp.interval AS price_interval
      FROM plans p JOIN plan_prices pp ON pp.plan_id = p.id AND pp.is_current = true
      WHERE p.is_active = true AND pp.amount_minor >= 1
      ORDER BY p.sort_order ASC, p.id ASC, (pp.interval = 'monthly') DESC`);
    if (!paidPlans.length) return; // only free catalogue: stay grandfathered
    const trialPlan = paidPlans.find((p) => p.trial_eligible === true);
    const chosen = trialPlan ?? paidPlans[0];
    const status = trialPlan ? "trialing" : "awaiting_payment";
    const trialEnds = trialPlan ? addDays(now, TRIAL_DAYS).toISOString() : null;
    const inserted = first<Row>(await sql`
      INSERT INTO subscriptions
        (merchant_user_id, plan_id, plan_price_id, status, billing_interval,
         starts_at, ends_at, trial_starts_at, trial_ends_at)
      VALUES (${merchantId}, ${num(chosen.id)}, ${num(chosen.price_id)}, ${status},
              ${String(chosen.price_interval)}, ${now.toISOString()}, ${trialEnds},
              ${trialPlan ? now.toISOString() : null}, ${trialEnds})
      RETURNING *`);
    const sub = serializeSubscription(inserted as Row);
    await recordSubscriptionEvent(sql, sub, adminId,
      trialPlan ? "trial_started" : "awaiting_payment", null, status,
      trialPlan
        ? `Approved by admin; ${TRIAL_DAYS}-day trial on ${String(chosen.name)} started.`
        : `Approved by admin; awaiting payment for ${String(chosen.name)}.`,
      { plan_id: num(chosen.id) });
    if (trialEnds) {
      await sql`UPDATE users SET subscription_ends_at = ${trialEnds}, updated_at = NOW()
                WHERE id = ${merchantId}`;
    }
  } catch (e) { return rethrowSaas(e); }
}

// ------------------------------------------------------------------- stats
export async function getSaasAdminStats(sql: Sql): Promise<{
  installed: boolean; plans: number; subscriptionsByStatus: Record<string, number>;
  pendingPayments: number; unpaidInvoices: number; contactMessages: number;
}> {
  const empty = {
    installed: false, plans: 0, subscriptionsByStatus: {} as Record<string, number>,
    pendingPayments: 0, unpaidInvoices: 0, contactMessages: 0,
  };
  try {
    const plans = first<Row>(await sql`SELECT COUNT(*) AS c FROM plans`);
    const byStatus = rows<Row>(await sql`
      SELECT status, COUNT(*) AS c FROM subscriptions GROUP BY status`);
    const pending = first<Row>(await sql`
      SELECT COUNT(*) AS c FROM billing_payments WHERE status = 'pending_verification'`);
    const unpaid = first<Row>(await sql`
      SELECT COUNT(*) AS c FROM invoices WHERE status IN ('unpaid', 'overdue')`);
    const contacts = first<Row>(await sql`SELECT COUNT(*) AS c FROM contact_messages`);
    const subscriptionsByStatus: Record<string, number> = {};
    for (const r of byStatus) subscriptionsByStatus[String(r.status)] = num(r.c);
    return {
      installed: true, plans: num(plans?.c), subscriptionsByStatus,
      pendingPayments: num(pending?.c), unpaidInvoices: num(unpaid?.c),
      contactMessages: num(contacts?.c),
    };
  } catch (e) {
    if (!isMissingSaasSchema(e)) console.error("[saas] getSaasAdminStats failed soft:", e);
    return empty;
  }
}

// --------------------------------------------------------- gateway checkout
export type InvoiceCheckout =
  | { kind: "manual"; invoice: InvoiceRow }
  | { kind: "gateway"; orderNo: string; payUrl: string };

/** Start paying an invoice through the primary admin's default payment
 * account. Manual account → the invoice carries the manual UPI payee for
 * QR display + reference submission. Automatic provider → a live order is
 * created through the existing createOrder funnel AS THE ADMIN (exact
 * amount, normal QR method) and linked via orders.subscription_invoice_id;
 * provider-verified payment then settles in settleSubscriptionCheckout.
 * An existing still-pending linked order is reused instead of minting a
 * second payable link. */
export async function startInvoiceCheckout(
  sql: Sql, merchant: { id: number }, invoiceId: number,
): Promise<InvoiceCheckout> {
  try {
    const found = await getMerchantInvoice(sql, merchant.id, invoiceId);
    if (!found) throw new ApiError(404, "Invoice not found.");
    const invoice = found.invoice;
    if (invoice.status === "pending_verification") {
      throw new ApiError(422, "A payment for this invoice is already awaiting verification.");
    }
    if (!["unpaid", "overdue"].includes(invoice.status)) {
      throw new ApiError(422, `This invoice is ${invoice.status} and cannot be paid.`);
    }
    const adminId = await primaryAdminId(sql);
    if (!adminId) throw new ApiError(503, "No admin account is configured to receive subscription payments.");
    const account = first<Row>(await sql`
      SELECT * FROM payment_accounts
      WHERE user_id = ${adminId} AND is_active = true
      ORDER BY is_default DESC, id ASC LIMIT 1`);
    if (!account) {
      throw new ApiError(503, "No payment account is configured to receive subscription payments. An admin must add one first.");
    }
    const provider = String(account.provider);
    if (provider === "manual") {
      if (!account.upi_id) {
        throw new ApiError(503, "The configured manual payment account has no UPI ID.");
      }
      const payee = {
        provider: "manual", account_id: num(account.id),
        upi_id: String(account.upi_id),
        payee_name: (account.payee_name as string | null) ?? null,
      };
      const updated = rows<Row>(await sql`
        UPDATE invoices SET manual_upi_account_id = ${num(account.id)},
          manual_upi_payee = ${JSON.stringify(payee)}::jsonb, updated_at = NOW()
        WHERE id = ${invoiceId} AND status IN ('unpaid', 'overdue')
        RETURNING *`);
      if (!updated.length) throw new ApiError(409, "Invoice status changed. Reload and try again.");
      return { kind: "manual", invoice: { ...serializeInvoice(updated[0]), plan_name: invoice.plan_name } };
    }
    if (!["paytm_business", "paytm_pg", "phonepe_pg"].includes(provider)) {
      throw new ApiError(503, `Automatic checkout is not available for provider "${provider}".`);
    }
    // Reuse a live pending checkout order for this invoice.
    const existingOrder = first<Row>(await sql`
      SELECT * FROM orders
      WHERE subscription_invoice_id = ${invoiceId} AND status = 'pending'
        AND environment = 'live' AND (expires_at IS NULL OR expires_at > NOW())
      ORDER BY id DESC LIMIT 1`);
    if (existingOrder) {
      return {
        kind: "gateway", orderNo: String(existingOrder.order_no),
        payUrl: payUrlFor(existingOrder),
      };
    }
    // Dynamic import: lib/orders/create.ts imports this module for the
    // entitlement hooks, so a static import here would be a cycle.
    const { createOrder, decryptAccountCredentials, accountEnvironment } =
      await import("./orders/create");
    if ((provider === "paytm_pg" || provider === "phonepe_pg") &&
        accountEnvironment(account as never) !== "live") {
      // Hosted PG environment lives in encrypted credentials; with
      // ENCRYPTION_KEY unset they cannot be decrypted on this deployment.
      const creds = decryptAccountCredentials(account as never);
      throw new ApiError(503, creds.environment
        ? "Automatic checkout is unavailable: the configured payment account is not a live account."
        : "Automatic checkout is unavailable: payment account credentials cannot be decrypted (ENCRYPTION_KEY may not be set on this deployment). Pay by manual UPI reference instead.");
    }
    const order = await createOrder({
      userId: adminId, environment: "live",
      amount: invoice.total_minor / 100,
      paymentAccountId: num(account.id),
      clientOrderId: `SUB-${invoice.id}-${Date.now()}`,
      customerName: invoice.merchant_name ?? null,
      note: `Subscription invoice ${invoice.number ?? invoice.id}`,
      qrMethod: "normal", // exact amount: settlement compares minor units
    });
    try {
      await sql`UPDATE orders SET subscription_invoice_id = ${invoiceId}, updated_at = NOW()
                WHERE id = ${num((order as unknown as Row).id)}`;
    } catch (e) {
      // Never leave an unlinked payable order behind for an invoice.
      try {
        await sql`DELETE FROM orders WHERE id = ${num((order as unknown as Row).id)} AND status = 'pending'`;
      } catch { /* best-effort */ }
      throw e;
    }
    return { kind: "gateway", orderNo: String((order as unknown as Row).order_no), payUrl: payUrlFor(order as unknown as Row) };
  } catch (e) { return rethrowSaas(e); }
}

function payUrlFor(order: Row): string {
  const base = `${gatewayConfig.appUrl.replace(/\/$/, "")}/pay/${String(order.order_no)}`;
  return order.payer_secret ? `${base}?k=${String(order.payer_secret)}` : base;
}

export interface CheckoutSettlement {
  settled: boolean; status?: string; reason?: string;
  subscription?: SubscriptionRow;
}

/** Settle a subscription invoice from a provider-verified gateway order
 * (upstream SubscriptionCheckout::settle). Called best-effort from
 * mark-paid AFTER the order is durably paid; conditions that fail park
 * the payment as requires_review with a reconciliation record instead of
 * activating anything. Never marks paid on anything but provider
 * verification (verified_by must be 'provider', live, paid). */
export async function settleSubscriptionCheckout(
  sql: Sql,
  order: {
    id: number; user_id?: number; status: string; environment: string;
    verified_by?: string | null; amount: string | number;
    utr?: string | null; provider_txn_id?: string | null;
    paid_at?: string | null; order_no?: string;
    subscription_invoice_id?: number | null;
  },
): Promise<CheckoutSettlement> {
  let invoiceId = order.subscription_invoice_id ?? null;
  if (invoiceId == null) {
    try {
      const r = first<Row>(await sql`
        SELECT subscription_invoice_id FROM orders WHERE id = ${order.id}`);
      invoiceId = r ? numOrNull(r.subscription_invoice_id) : null;
    } catch (e) {
      if (isMissingSaasSchema(e)) return { settled: false, reason: "saas_not_installed" };
      throw e;
    }
  }
  if (invoiceId == null) return { settled: false, reason: "not_a_subscription_order" };
  if (order.status !== "paid" || order.environment !== "live" || order.verified_by !== "provider") {
    return { settled: false, reason: "order_not_provider_verified" };
  }
  try {
    const invRow = first<Row>(await sql`
      SELECT i.*, p.name AS plan_name FROM invoices i JOIN plans p ON p.id = i.plan_id
      WHERE i.id = ${invoiceId}`);
    if (!invRow) return { settled: false, status: "requires_review", reason: "invoice_not_found" };
    const invoice = serializeInvoice(invRow);

    const already = first<Row>(await sql`
      SELECT * FROM billing_payments WHERE gateway_order_id = ${order.id}`);
    if (already && already.status === "verified" && invoice.status === "paid") {
      const sub = await latestSubscription(sql, invoice.merchant_user_id);
      return { settled: true, status: "already_settled", subscription: sub ?? undefined };
    }

    const orderMinor = Math.round(Number(order.amount) * 100);
    const reference = normalizeReference(
      String(order.utr ?? order.provider_txn_id ?? order.order_no ?? `ORDER-${order.id}`),
    ).replace(/[^A-Z0-9-]/g, "-").slice(0, 80);
    const paidAt = toDate(order.paid_at) ?? new Date();

    let reviewReason: string | null = null;
    if (invoice.status === "paid") reviewReason = "Invoice already paid by another payment.";
    else if (!["unpaid", "overdue", "pending_verification"].includes(invoice.status)) {
      reviewReason = `Invoice is ${invoice.status}.`;
    } else if (orderMinor !== invoice.total_minor) {
      reviewReason = `Gateway amount ${formatMinor(orderMinor)} does not equal invoice total ${formatMinor(invoice.total_minor)}.`;
    } else {
      const dupRef = first<Row>(await sql`
        SELECT id FROM billing_payments
        WHERE reference_normalized = ${reference}
          AND status IN ('pending_verification', 'verified')
          AND (gateway_order_id IS NULL OR gateway_order_id <> ${order.id})
        LIMIT 1`);
      if (dupRef) reviewReason = "Gateway reference is already used by another billing payment.";
    }

    const adminId = await primaryAdminId(sql);
    if (reviewReason) {
      if (!already) {
        await sql`
          INSERT INTO billing_payments
            (invoice_id, merchant_user_id, status, reference, reference_normalized,
             reported_paid_at, verified_paid_at, verified_amount_minor, gateway_order_id)
          VALUES (${invoice.id}, ${invoice.merchant_user_id}, 'requires_review',
                  ${reference}, ${reference}, ${paidAt.toISOString()},
                  ${paidAt.toISOString()}, ${orderMinor}, ${order.id})
          ON CONFLICT (gateway_order_id) DO NOTHING`;
      }
      await sql`
        INSERT INTO billing_reconciliation_records
          (invoice_id, billing_payment_id, admin_user_id, result, note)
        VALUES (${invoice.id}, ${already ? num(already.id) : null},
                ${adminId ?? invoice.merchant_user_id}, 'requires_review',
                ${`Gateway order ${order.order_no ?? order.id} paid but not settled: ${reviewReason}`})`;
      return { settled: false, status: "requires_review", reason: reviewReason };
    }

    let paymentId: number;
    if (already) {
      const updated = rows<Row>(await sql`
        UPDATE billing_payments SET status = 'verified',
          verified_paid_at = ${paidAt.toISOString()}, verified_amount_minor = ${orderMinor},
          verified_reference = ${reference}, active_reference = NULL, updated_at = NOW()
        WHERE id = ${num(already.id)} AND status <> 'verified' RETURNING id`);
      paymentId = updated.length ? num(updated[0].id) : num(already.id);
    } else {
      const inserted = first<Row>(await sql`
        INSERT INTO billing_payments
          (invoice_id, merchant_user_id, status, reference, reference_normalized,
           verified_reference, reported_paid_at, verified_paid_at,
           verified_amount_minor, gateway_order_id)
        VALUES (${invoice.id}, ${invoice.merchant_user_id}, 'verified',
                ${reference}, ${reference}, ${reference}, ${paidAt.toISOString()},
                ${paidAt.toISOString()}, ${orderMinor}, ${order.id})
        RETURNING id`);
      paymentId = num((inserted as Row).id);
    }
    const paid = rows<Row>(await sql`
      UPDATE invoices SET status = 'paid', paid_at = ${paidAt.toISOString()}, updated_at = NOW()
      WHERE id = ${invoice.id} AND status IN ('unpaid', 'overdue', 'pending_verification')
      RETURNING id`);
    if (!paid.length) {
      return { settled: false, status: "requires_review", reason: "Invoice settled concurrently; review required." };
    }
    if (adminId) {
      await sql`
        INSERT INTO billing_payment_verifications
          (billing_payment_id, admin_user_id, decision, bank_evidence_reference, reason,
           verified_amount_minor, verified_paid_at, evidence_source, checklist, verified_at)
        VALUES (${paymentId}, ${adminId}, 'approved', ${reference},
                ${`Provider-verified gateway order ${order.order_no ?? order.id}.`},
                ${orderMinor}, ${paidAt.toISOString()}, 'gateway',
                ${JSON.stringify({ provider_verified: true })}::jsonb, NOW())`;
      await sql`
        INSERT INTO billing_payment_attempts (billing_payment_id, action, note, actor_user_id)
        VALUES (${paymentId}, 'gateway_verified',
                ${`Settled from provider-verified order ${order.order_no ?? order.id}.`}, ${adminId})`;
    }
    const subscription = await settleInvoiceSubscription(sql, { ...invoice, status: "paid" },
      adminId, `Invoice ${invoice.number ?? invoice.id} paid via gateway checkout (order ${order.order_no ?? order.id}).`);
    return { settled: true, status: "settled", subscription };
  } catch (e) {
    if (isMissingSaasSchema(e)) return { settled: false, reason: "saas_not_installed" };
    throw e;
  }
}
