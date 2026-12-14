// SaaS domain tests — pure helpers + fake-sql flows (no DB, no network).
// Covers: derive-status matrix, tax/addInterval/canCreate, missing-schema
// fail-open, approve evidence gate + idempotency + extension math,
// submit duplicate reference, requestInvoice dedupe + settings gate,
// trial-on-approval only for merchants with no orders.
import { describe, it, expect } from "vitest";
import {
  deriveSubscriptionStatus, canCreateOrders, taxBreakdown, addInterval,
  isMissingSaasSchema, formatMinor, getMerchantEntitlement,
  assertCanCreateOrderSaas, recordOrderUsageSaas, getPlanCatalogue,
  approveBillingPayment, submitBillingPayment, requestInvoice,
  setMerchantApproval, type ApproveEvidence,
} from "../lib/saas";
import { ApiError } from "../lib/errors";
import type { Sql } from "../lib/db";

const NOW = new Date("2026-12-14T12:00:00.000Z");
const future = new Date(NOW.getTime() + 10 * 24 * 3600 * 1000).toISOString();
const past = new Date(NOW.getTime() - 10 * 24 * 3600 * 1000).toISOString();

type Handler = (text: string, values: unknown[]) => unknown;
function fakeSql(handler: Handler): Sql {
  const fn = async (strings: TemplateStringsArray, ...values: unknown[]) =>
    handler(strings.join("?"), values);
  return fn as unknown as Sql;
}
function missingSchemaError(): Error & { code: string } {
  const e = new Error('relation "subscriptions" does not exist') as Error & { code: string };
  e.code = "42P01";
  return e;
}

describe("deriveSubscriptionStatus", () => {
  const base = { role: "merchant", isActive: true, approvalStatus: "approved", subscriptionEndsAt: null };
  it("admin is always active", () => {
    expect(deriveSubscriptionStatus({ ...base, role: "admin", subscription: null }, NOW)).toBe("active");
  });
  it("non-approved approval status wins", () => {
    expect(deriveSubscriptionStatus({ ...base, approvalStatus: "pending", subscription: null }, NOW)).toBe("pending");
    expect(deriveSubscriptionStatus({ ...base, approvalStatus: "rejected", subscription: null }, NOW)).toBe("rejected");
  });
  it("inactive merchant is suspended", () => {
    expect(deriveSubscriptionStatus({ ...base, isActive: false, subscription: null }, NOW)).toBe("suspended");
  });
  it("no subscription: grandfathered / active / expired by mirror expiry", () => {
    expect(deriveSubscriptionStatus({ ...base, subscription: null }, NOW)).toBe("legacy_grandfathered");
    expect(deriveSubscriptionStatus({ ...base, subscriptionEndsAt: future, subscription: null }, NOW)).toBe("active");
    expect(deriveSubscriptionStatus({ ...base, subscriptionEndsAt: past, subscription: null }, NOW)).toBe("expired");
  });
  it("subscription statuses derive by dates", () => {
    const sub = (status: string, over: Record<string, unknown> = {}) =>
      deriveSubscriptionStatus({ ...base, subscription: { status, ends_at: null, trial_ends_at: null, grace_ends_at: null, ...over } }, NOW);
    expect(sub("suspended", { ends_at: future })).toBe("suspended");
    expect(sub("legacy_grandfathered")).toBe("legacy_grandfathered");
    expect(sub("legacy_grandfathered", { ends_at: past })).toBe("expired");
    expect(sub("trialing", { trial_ends_at: future })).toBe("trialing");
    expect(sub("trialing", { trial_ends_at: past, ends_at: future })).toBe("active");
    expect(sub("trialing", { trial_ends_at: past, ends_at: past })).toBe("expired");
    expect(sub("active", { ends_at: future })).toBe("active");
    expect(sub("active")).toBe("active");
    expect(sub("active", { ends_at: past, grace_ends_at: future })).toBe("grace");
    expect(sub("active", { ends_at: past, grace_ends_at: past })).toBe("expired");
    expect(sub("past_due", { grace_ends_at: future })).toBe("grace");
    expect(sub("past_due", { grace_ends_at: past })).toBe("expired");
    expect(sub("awaiting_payment")).toBe("awaiting_payment");
    expect(sub("cancelled", { ends_at: future })).toBe("cancelled");
  });
});

describe("pure helpers", () => {
  it("canCreateOrders", () => {
    for (const s of ["active", "trialing", "grace", "legacy_grandfathered"]) {
      expect(canCreateOrders(s)).toBe(true);
    }
    for (const s of ["expired", "cancelled", "suspended", "pending", "rejected", "awaiting_payment", "past_due"]) {
      expect(canCreateOrders(s)).toBe(false);
    }
  });
  it("taxBreakdown rounds half up and respects mode", () => {
    expect(taxBreakdown(10000, { tax_mode: "none", cgst_bps: 900, sgst_bps: 900, igst_bps: 1800 })).toEqual({});
    expect(taxBreakdown(10000, { tax_mode: "cgst_sgst", cgst_bps: 900, sgst_bps: 900, igst_bps: 1800 }))
      .toEqual({ cgst: 900, sgst: 900 });
    expect(taxBreakdown(10000, { tax_mode: "igst", cgst_bps: 900, sgst_bps: 900, igst_bps: 1800 }))
      .toEqual({ igst: 1800 });
    // 101 paise * 50% = 50.5 -> 51 (half up, not banker's)
    expect(taxBreakdown(101, { tax_mode: "igst", igst_bps: 5000 })).toEqual({ igst: 51 });
    expect(taxBreakdown(0, { tax_mode: "igst", igst_bps: 1800 })).toEqual({});
  });
  it("addInterval has no month overflow", () => {
    expect(addInterval(new Date("2026-01-31T10:00:00Z"), "monthly").toISOString())
      .toBe("2026-02-28T10:00:00.000Z");
    expect(addInterval(new Date("2024-01-31T00:00:00Z"), "monthly").toISOString())
      .toBe("2024-02-29T00:00:00.000Z");
    expect(addInterval(new Date("2024-02-29T00:00:00Z"), "yearly").toISOString())
      .toBe("2025-02-28T00:00:00.000Z");
    expect(addInterval(new Date("2026-12-14T00:00:00Z"), "monthly").toISOString())
      .toBe("2027-01-14T00:00:00.000Z");
    expect(addInterval(new Date("2026-12-14T00:00:00Z"), "yearly").toISOString())
      .toBe("2027-12-14T00:00:00.000Z");
  });
  it("formatMinor uses Indian grouping", () => {
    expect(formatMinor(0)).toBe("₹0.00");
    expect(formatMinor(123400)).toBe("₹1,234.00");
    expect(formatMinor(123456789)).toBe("₹12,34,567.89");
    expect(formatMinor(-500)).toBe("-₹5.00");
  });
  it("isMissingSaasSchema", () => {
    expect(isMissingSaasSchema(missingSchemaError())).toBe(true);
    expect(isMissingSaasSchema({ code: "42703", message: "x" })).toBe(true);
    expect(isMissingSaasSchema(new Error('column "subscription_invoice_id" does not exist'))).toBe(true);
    expect(isMissingSaasSchema(new Error("connection reset"))).toBe(false);
    expect(isMissingSaasSchema(null)).toBe(false);
  });
});

describe("missing schema (pre-migration-019) degradation", () => {
  const sql = fakeSql(() => { throw missingSchemaError(); });
  it("entitlement fails open to legacy_grandfathered", async () => {
    const ent = await getMerchantEntitlement(sql, { id: 7, role: "merchant", is_active: true });
    expect(ent.installed).toBe(false);
    expect(ent.status).toBe("legacy_grandfathered");
    expect(ent.planName).toBe("Full access");
    expect(ent.usage).toEqual({ monthlyOrders: 0, activeAccounts: 0 });
  });
  it("admin entitlement fails open to active", async () => {
    const ent = await getMerchantEntitlement(sql, { id: 1, role: "admin", is_active: true });
    expect(ent.installed).toBe(false);
    expect(ent.status).toBe("active");
  });
  it("order gate fails open and usage recording never throws", async () => {
    await expect(assertCanCreateOrderSaas(sql, { id: 7 })).resolves.toBeUndefined();
    await expect(recordOrderUsageSaas(sql, 7, 42)).resolves.toBeUndefined();
  });
  it("catalogue throws named 503", async () => {
    await expect(getPlanCatalogue(sql)).rejects.toMatchObject({
      status: 503,
      message: "SaaS billing is not available until migration 019 is applied.",
    });
  });
});

// ------------------------------------------------------- approve flow fake
function approveWorld() {
  const endsAt = new Date(Date.now() + 20 * 24 * 3600 * 1000);
  const state = {
    payment: {
      id: "11", invoice_id: "5", merchant_user_id: "7", status: "pending_verification",
      reference: "UTR123456", reference_normalized: "UTR123456",
      reported_paid_at: new Date().toISOString(), verified_paid_at: null,
      verified_amount_minor: null, rejection_reason: null, gateway_order_id: null,
      created_at: new Date().toISOString(),
    } as Record<string, unknown>,
    invoice: {
      id: "5", number: "BILL-2026-00000005", merchant_user_id: "7", plan_id: "2",
      plan_price_id: "3", billing_interval: "monthly", status: "pending_verification",
      currency: "INR", subtotal_minor: "49900", tax_minor: "0", total_minor: "49900",
      tax_breakdown: {}, seller_snapshot: {}, buyer_snapshot: {},
      issued_at: new Date().toISOString(), due_at: future, paid_at: null,
      manual_upi_payee: null, plan_name: "Pro",
    } as Record<string, unknown>,
    subscription: {
      id: "9", merchant_user_id: "7", plan_id: "2", plan_price_id: "3", status: "active",
      billing_interval: "monthly", starts_at: past, ends_at: endsAt.toISOString(),
      trial_starts_at: null, trial_ends_at: null, grace_ends_at: null,
      cancelled_at: null, version: "4", plan_name: "Pro",
    } as Record<string, unknown>,
    verifications: 0, events: 0, settleUpdates: 0,
  };
  const sql = fakeSql((text) => {
    if (text.includes("SELECT bp.*")) return [{ ...state.payment }];
    if (text.includes("FROM invoices i JOIN plans p")) return [{ ...state.invoice }];
    if (text.includes("UPDATE billing_payments SET status = 'verified'")) {
      if (state.payment.status !== "pending_verification") return [];
      state.payment.status = "verified";
      return [{ id: state.payment.id }];
    }
    if (text.includes("UPDATE invoices SET status = 'paid'")) {
      if (!["pending_verification", "unpaid", "overdue"].includes(String(state.invoice.status))) return [];
      state.invoice.status = "paid";
      return [{ id: state.invoice.id }];
    }
    if (text.includes("INSERT INTO billing_payment_verifications")) { state.verifications++; return []; }
    if (text.includes("INSERT INTO billing_payment_attempts")) return [];
    if (text.includes("FROM subscriptions s")) return [{ ...state.subscription }];
    if (text.includes("UPDATE subscriptions SET plan_id")) {
      state.settleUpdates++;
      // values: plan_id, plan_price_id, interval, starts, ends, id, version
      return [{ ...state.subscription, version: "5" }];
    }
    if (text.includes("SELECT name FROM plans")) return [{ name: "Pro" }];
    if (text.includes("INSERT INTO subscription_events")) { state.events++; return []; }
    if (text.includes("UPDATE users SET subscription_ends_at")) return [];
    throw new Error(`unexpected query: ${text.slice(0, 120)}`);
  });
  // Capture the ends_at the settlement writes (5th bound value).
  return { state, sql, endsAt };
}
const goodEvidence = (over: Partial<ApproveEvidence> = {}): ApproveEvidence => ({
  bank_reference: "utr123456", amount_minor: 49900, paid_at: new Date().toISOString(),
  receiving_account: "HDFC ****1234", bank_record_locator: "stmt line 42",
  reason: "Matched bank statement", evidence_source: "bank_statement",
  bank_record_checked: true, reference_checked: true, amount_checked: true,
  date_checked: true, receiving_account_checked: true, ...over,
});

describe("approveBillingPayment", () => {
  it("evidence checklist gate rejects before touching the DB", async () => {
    const sql = fakeSql(() => { throw new Error("DB must not be touched"); });
    const err = await approveBillingPayment(sql, 1, 11, goodEvidence({ amount_checked: false }))
      .catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(422);
    expect(err.errors.amount_checked).toBeTruthy();
  });
  it("amount must equal invoice total and reference must match", async () => {
    const { sql } = approveWorld();
    await expect(approveBillingPayment(sql, 1, 11, goodEvidence({ amount_minor: 49800 })))
      .rejects.toMatchObject({ status: 422 });
    const { sql: sql2 } = approveWorld();
    await expect(approveBillingPayment(sql2, 1, 11, goodEvidence({ bank_reference: "OTHER999" })))
      .rejects.toMatchObject({ status: 422 });
  });
  it("approves, settles by extending from current paid-through date, and is idempotent", async () => {
    const { state, sql, endsAt } = approveWorld();
    let writtenEnds: string | null = null;
    const capturing = fakeSql(async (text, values) => {
      if (text.includes("UPDATE subscriptions SET plan_id")) writtenEnds = String(values[4]);
      return (sql as unknown as (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown>)(
        [text] as unknown as TemplateStringsArray, ...values);
    });
    const sub = await approveBillingPayment(capturing, 1, 11, goodEvidence());
    expect(sub.status).toBe("active");
    expect(state.payment.status).toBe("verified");
    expect(state.invoice.status).toBe("paid");
    expect(state.verifications).toBe(1);
    // Extension math: future ends_at + 1 month (early renewal loses no days).
    expect(writtenEnds).toBe(addInterval(endsAt, "monthly").toISOString());
    // Replay: already verified + paid -> same subscription, no re-settle.
    const again = await approveBillingPayment(capturing, 1, 11, goodEvidence());
    expect(again.id).toBe(sub.id);
    expect(state.settleUpdates).toBe(1);
    expect(state.verifications).toBe(1);
  });
});

// -------------------------------------------------------- submit flow fake
describe("submitBillingPayment", () => {
  function submitWorld(duplicate: boolean) {
    const invoice = {
      id: "5", merchant_user_id: "7", plan_id: "2", plan_price_id: "3",
      billing_interval: "monthly", status: "unpaid", currency: "INR",
      subtotal_minor: "49900", tax_minor: "0", total_minor: "49900",
      tax_breakdown: {}, seller_snapshot: {}, buyer_snapshot: {},
      issued_at: past, due_at: future, paid_at: null, manual_upi_payee: null, number: "BILL-1",
    };
    const sql = fakeSql((text) => {
      if (text.includes("SELECT * FROM invoices WHERE id")) return [{ ...invoice }];
      if (text.includes("gateway_order_id IS NOT NULL")) return [];
      if (text.includes("reference_normalized =")) return duplicate ? [{ id: "99" }] : [];
      if (text.includes("INSERT INTO billing_payments")) {
        return [{
          id: "12", invoice_id: "5", merchant_user_id: "7", status: "pending_verification",
          reference: "UTR123456", reference_normalized: "UTR123456",
          reported_paid_at: new Date().toISOString(), verified_paid_at: null,
          verified_amount_minor: null, rejection_reason: null, gateway_order_id: null,
          created_at: new Date().toISOString(),
        }];
      }
      if (text.includes("UPDATE invoices SET status = 'pending_verification'")) return [{ id: "5" }];
      if (text.includes("INSERT INTO billing_payment_attempts")) return [];
      throw new Error(`unexpected query: ${text.slice(0, 120)}`);
    });
    return sql;
  }
  it("duplicate active/verified reference is rejected", async () => {
    await expect(submitBillingPayment(submitWorld(true), 7, 5, "utr123456", new Date().toISOString()))
      .rejects.toMatchObject({ status: 422 });
  });
  it("valid submission only creates pending_verification (never paid)", async () => {
    const payment = await submitBillingPayment(submitWorld(false), 7, 5, "utr123456", new Date().toISOString());
    expect(payment.status).toBe("pending_verification");
    expect(payment.verified_paid_at).toBeNull();
  });
  it("malformed reference is rejected", async () => {
    await expect(submitBillingPayment(submitWorld(false), 7, 5, "x!", new Date().toISOString()))
      .rejects.toMatchObject({ status: 422 });
  });
});

// --------------------------------------------------- requestInvoice fake
describe("requestInvoice", () => {
  function invoiceWorld(opts: { settingsComplete: boolean; openInvoice: boolean }) {
    const settings = opts.settingsComplete
      ? {
          id: "1", payment_instructions: "Pay to UPI", legal_name: "Acme", legal_address: "Addr",
          gstin: null, tax_mode: "none", cgst_bps: 0, sgst_bps: 0, igst_bps: 0,
          contact_email: null, contact_phone: null,
        }
      : {
          id: "1", payment_instructions: null, legal_name: null, legal_address: null,
          gstin: null, tax_mode: "none", cgst_bps: 0, sgst_bps: 0, igst_bps: 0,
          contact_email: null, contact_phone: null,
        };
    const openRow = {
      id: "5", number: "BILL-2026-00000005", merchant_user_id: "7", plan_id: "2",
      plan_price_id: "3", billing_interval: "monthly", status: "unpaid", currency: "INR",
      subtotal_minor: "49900", tax_minor: "0", total_minor: "49900", tax_breakdown: {},
      seller_snapshot: {}, buyer_snapshot: {}, issued_at: past, due_at: future,
      paid_at: null, manual_upi_payee: null, plan_name: "Pro",
    };
    let inserted = 0;
    const sql = fakeSql((text) => {
      if (text.includes("FROM users WHERE id")) {
        return [{
          id: "7", name: "Merchant", email: "m@example.com", business_name: null,
          role: "merchant", is_active: true, approval_status: "approved",
          subscription_ends_at: null, approved_at: past, created_at: past,
        }];
      }
      if (text.includes("SELECT pp.*")) {
        return [{
          id: "3", plan_id: "2", interval: "monthly", amount_minor: "49900",
          currency: "INR", is_current: true, plan_name: "Pro", plan_is_active: true,
        }];
      }
      if (text.includes("FROM billing_settings")) return [settings];
      if (text.includes("UPDATE invoices SET status = 'expired'")) return [];
      if (text.includes("i.plan_price_id =")) return opts.openInvoice ? [openRow] : [];
      if (text.includes("INSERT INTO invoice_items")) return [];
      if (text.includes("INSERT INTO invoices")) { inserted++; return [{ ...openRow, id: "6", number: null }]; }
      if (text.includes("UPDATE invoices SET number")) return [];
      throw new Error(`unexpected query: ${text.slice(0, 120)}`);
    });
    return { sql, insertedCount: () => inserted };
  }
  const merchant = { id: 7, name: "Merchant", email: "m@example.com", business_name: null };
  it("settings completeness gate blocks invoicing", async () => {
    const { sql } = invoiceWorld({ settingsComplete: false, openInvoice: false });
    await expect(requestInvoice(sql, merchant, 3)).rejects.toMatchObject({ status: 422 });
  });
  it("dedupes an existing open invoice for the same price", async () => {
    const { sql, insertedCount } = invoiceWorld({ settingsComplete: true, openInvoice: true });
    const invoice = await requestInvoice(sql, merchant, 3);
    expect(invoice.id).toBe(5);
    expect(insertedCount()).toBe(0);
  });
  it("creates a numbered invoice when none is open", async () => {
    const { sql, insertedCount } = invoiceWorld({ settingsComplete: true, openInvoice: false });
    const invoice = await requestInvoice(sql, merchant, 3);
    expect(insertedCount()).toBe(1);
    expect(invoice.number).toMatch(/^BILL-\d{4}-00000006$/);
    expect(invoice.total_minor).toBe(49900);
    expect(invoice.status).toBe("unpaid");
  });
});

// ------------------------------------------------- approval / trial fake
describe("setMerchantApproval trial rules", () => {
  function approvalWorld(orderCount: number) {
    let subscriptionInserts = 0;
    let insertedStatus: string | null = null;
    const sql = fakeSql((text, values) => {
      if (text.includes("FROM users WHERE id")) {
        return [{
          id: "7", name: "Merchant", email: "m@example.com", business_name: null,
          role: "merchant", is_active: true, approval_status: "pending",
          subscription_ends_at: null, approved_at: null, created_at: past,
        }];
      }
      if (text.includes("UPDATE users SET approval_status")) return [];
      if (text.includes("FROM subscriptions s")) return []; // no subscription yet
      if (text.includes("COUNT(*) AS c FROM orders")) return [{ c: String(orderCount) }];
      if (text.includes("FROM plans p JOIN plan_prices")) {
        return [{
          id: "2", name: "Pro", slug: "pro", trial_eligible: true, is_active: true,
          price_id: "3", price_interval: "monthly",
        }];
      }
      if (text.includes("INSERT INTO subscriptions")) {
        subscriptionInserts++;
        insertedStatus = String(values[3]);
        return [{
          id: "9", merchant_user_id: "7", plan_id: "2", plan_price_id: "3",
          status: insertedStatus, billing_interval: "monthly", starts_at: new Date().toISOString(),
          ends_at: future, trial_starts_at: new Date().toISOString(), trial_ends_at: future,
          grace_ends_at: null, cancelled_at: null, version: "0",
        }];
      }
      if (text.includes("INSERT INTO subscription_events")) return [];
      if (text.includes("UPDATE users SET subscription_ends_at")) return [];
      throw new Error(`unexpected query: ${text.slice(0, 120)}`);
    });
    return { sql, inserts: () => subscriptionInserts, status: () => insertedStatus };
  }
  it("merchant with no orders starts a trial on approval", async () => {
    const w = approvalWorld(0);
    await setMerchantApproval(w.sql, 1, 7, "approved");
    expect(w.inserts()).toBe(1);
    expect(w.status()).toBe("trialing");
  });
  it("grandfathered merchant with existing orders is never forced into trial", async () => {
    const w = approvalWorld(3);
    await setMerchantApproval(w.sql, 1, 7, "approved");
    expect(w.inserts()).toBe(0);
  });
});
