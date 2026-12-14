// markPaid — the security core (port of OrderService::markPaid).
// NEVER marks paid on frontend/UTR alone: only a server-side provider
// verification result (or admin override / UTR-review approval, which are
// separate code paths) can reach here.
//
// Pure evidence validation is exported as validateVerificationEvidence() so
// tests can prove the binding rules without a database:
//   provider ∈ {paytm_business, paytm_pg, phonepe_pg} and matches the account;
//   verification.paymentAccountId === account.id; env live on both sides;
//   orderId/orderNumber match; currency INR; verifiedAt present and not future;
//   UTR or txnId present; verified amount string-equals the order's
//   PAYABLE amount (2dp) — the amount the customer was actually asked to
//   pay (unique allocated amount when set; `amount` for pre-013 orders).
//   A provider amount equal to `amount` but different from `payable_amount`
//   is rejected;
//   originalExpiresAt timestamp-equals the order's originalExpiryDeadline();
//   occurredAt not future beyond clock-skew (300 s), not older than
//   evidence_max_age_seconds (86400 s / 24 h), not before created_at − skew,
//   not after originalExpiresAt + late_grace_hours (24) + skew;
//   status must be pending/expired (paid → idempotent no-op).
// The DB transition itself is a single conditional UPDATE (status guard in the
// WHERE clause) + an idempotent outbox INSERT (transition_key dedupe) — see
// lib/db.ts for why no multi-statement FOR UPDATE transaction is used.
import { gatewayConfig } from "../config/gateway";
import type { OrderRow } from "./types";
import { originalExpiryDeadline, payableAmountFor } from "./types";
import type { VerificationResult } from "../verifiers/verification-result";
import { scrubProviderResponse } from "../verifiers/verification-result";
import { recordOutboxEvent } from "../webhooks/outbox";
import { getSql } from "../db";
import { ApiError, isUniqueViolation } from "../errors";
import { releaseAllocation } from "./allocations";
import { notifyOrderEvent } from "../notifications";
import { settleSubscriptionCheckout } from "../saas";

/** SaaS gateway-checkout settlement (migration 019): after a
 * provider-verified live order is durably paid, settle its linked
 * subscription invoice. Best-effort — a settlement failure (including
 * the pre-019 missing subscription_invoice_id column, guarded inside)
 * must never break or roll back the payment flow; conditions that fail
 * park as requires_review for admin reconciliation. */
async function settleSaasCheckoutBestEffort(sql: ReturnType<typeof getSql>, order: OrderRow): Promise<void> {
  try {
    const result = await settleSubscriptionCheckout(sql, {
      id: Number(order.id), user_id: Number(order.user_id), status: order.status,
      environment: order.environment, verified_by: order.verified_by,
      amount: order.amount, utr: order.utr, provider_txn_id: order.provider_txn_id,
      paid_at: order.paid_at, order_no: order.order_no,
      subscription_invoice_id: order.subscription_invoice_id == null
        ? null : Number(order.subscription_invoice_id),
    });
    if (result.status === "requires_review") {
      console.error(`[markPaid] subscription checkout for order ${order.id} requires review: ${result.reason}`);
    }
  } catch (e) {
    console.error(`[markPaid] subscription checkout settlement failed for order ${order.id} (payment unaffected)`, e);
  }
}

export interface EvidenceContext {
  accountProvider: string;
  accountId: number;
  accountEnvironment: string | null; // paymentEnvironment(): PG production → 'live', sandbox → 'sandbox'; paytm_business/manual → 'live'
  existingUtrUsed?: (utr: string, userId: number) => Promise<boolean>;
}

export function validateVerificationEvidence(order: OrderRow, v: VerificationResult, ctx: EvidenceContext, now = new Date()): string | null {
  const providers = ["paytm_business", "paytm_pg", "phonepe_pg"];
  if (!v.provider || !providers.includes(v.provider)) return "Invalid provider";
  if (v.provider !== ctx.accountProvider) return "Provider does not match payment account";
  // Neon returns BIGINT ids as strings — compare numerically, never ===.
  if (Number(v.paymentAccountId) !== Number(ctx.accountId)) return "Verification payment account mismatch";
  if (order.environment !== "live" || ctx.accountEnvironment !== "live") return "Environment mismatch";
  if (v.orderNumber !== order.order_no) return "Order number mismatch";
  if (Number(v.orderId) !== Number(order.id)) return "Order ID mismatch";
  if ((v.currency ?? "INR") !== "INR") return "Currency mismatch";
  if (!v.verifiedAt) return "Missing verification timestamp";
  if (v.verifiedAt.getTime() > now.getTime() + gatewayConfig.evidenceClockSkewSeconds * 1000) return "Verification timestamp is in the future";
  if (!((v.utr ?? "").trim()) && !((v.txnId ?? "").trim())) return "Missing transaction reference";
  if (v.amount === null || Number(v.amount).toFixed(2) !== payableAmountFor(order)) return "Amount mismatch";
  const deadline = originalExpiryDeadline(order);
  if (!v.originalExpiresAt || v.originalExpiresAt.getTime() !== deadline.getTime()) return "Original expiry deadline mismatch";
  if (gatewayConfig.evidenceRequireTimestamp && !v.occurredAt) return "Missing provider transaction timestamp";
  if (v.occurredAt) {
    const skew = gatewayConfig.evidenceClockSkewSeconds * 1000;
    if (v.occurredAt.getTime() > now.getTime() + skew) return "Payment occurred in the future";
    if (now.getTime() - v.occurredAt.getTime() > gatewayConfig.evidenceMaxAgeSeconds * 1000) return "Payment evidence is too old";
    if (v.occurredAt.getTime() < new Date(order.created_at).getTime() - skew) return "Payment occurred before order creation";
    if (v.occurredAt.getTime() > deadline.getTime() + gatewayConfig.latePaymentGraceHours * 3600 * 1000 + skew) return "Payment occurred after the late-payment grace window";
  }
  return null;
}

/** Round 10 (M3) — outbox retry after the paid commit. 3 attempts total
 * (initial + 2 retries, ~100 ms then ~250 ms backoff). Never throws: on
 * exhaustion the failure is logged and the caller still returns "paid" —
 * the payment is real, and reconcileMissingPaidEvents() recovers the event.
 * Safe to retry: recordOutboxEvent dedupes on transition_key 'paid:{id}'. */
const OUTBOX_RETRY_DELAYS_MS = [100, 250];
async function recordPaidOutboxWithRetry(sql: ReturnType<typeof getSql>, paidOrder: OrderRow): Promise<void> {
  for (let attempt = 0; attempt <= OUTBOX_RETRY_DELAYS_MS.length; attempt++) {
    try {
      await recordOutboxEvent(sql, paidOrder, "order.paid");
      return;
    } catch (e) {
      if (attempt === OUTBOX_RETRY_DELAYS_MS.length) {
        console.error(`[markPaid] order.paid outbox event not recorded after ${attempt + 1} attempts for order ${paidOrder.id}; reconciler will recover it`, e);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, OUTBOX_RETRY_DELAYS_MS[attempt]));
    }
  }
}

/** DB transition: conditional UPDATE (only pending/expired → paid) + outbox insert.
 * Returns "paid" | "already-paid" (idempotent no-op) | throws ApiError on conflict. */
export async function markPaidInDb(order: OrderRow, v: VerificationResult, ctx: EvidenceContext): Promise<"paid" | "already-paid"> {
  if (order.status === "paid") {
    // Idempotent settlement retry: if a previous settlement attempt
    // failed after the paid commit, a re-check settles it now (the
    // settlement itself is idempotent and provider-verified only).
    if (order.verified_by === "provider" && order.environment === "live") {
      await settleSaasCheckoutBestEffort(getSql(), order);
    }
    return "already-paid";
  }
  const err = validateVerificationEvidence(order, v, ctx);
  if (err) throw new ApiError(422, err);
  const utr = (v.utr ?? "").trim().toUpperCase() || null;
  if (utr) {
    const clash = await ctx.existingUtrUsed?.(utr, order.user_id);
    if (clash) throw new ApiError(422, "This UTR is already used for another order.");
  }
  const sql = getSql();
  const paidAt = (v.occurredAt ?? new Date()).toISOString();
  // G12: scrub the provider response before persisting — credentials and
  // session tokens must never land in orders.provider_response (the admin
  // debugger reads it back). The scrub is also applied centrally in
  // VerificationResult, so this is defence-in-depth for raw values that
  // arrive here from any other path.
  const raw = scrubProviderResponse(v.raw);
  let updated;
  try {
    updated = await sql`
    UPDATE orders SET status = 'paid', utr = ${utr}, provider_txn_id = ${v.txnId ?? null},
      provider_response = ${JSON.stringify(raw)}::jsonb, verified_by = 'provider',
      paid_at = ${paidAt}, review_note = NULL,
      verification_token = NULL, verification_generation = 0, verification_expires_at = NULL,
      verification_started_at = NULL, verification_node_id = NULL,
      verification_node_instance_id = NULL, verification_process_identity = NULL,
      updated_at = NOW()
    WHERE id = ${order.id} AND status IN ('pending', 'expired') RETURNING id`;
  } catch (e) {
    // G4: the orders.utr unique index is the backstop for the clash check
    // above (existingUtrUsed) — a lost race surfaces as 23505.
    if (isUniqueViolation(e)) throw new ApiError(409, "This UTR is already used for another order.");
    throw e;
  }
  if ((updated as unknown[]).length === 0) {
    // Lost a race: re-read — paid means idempotent no-op, anything else is a conflict.
    const cur = await sql`SELECT status FROM orders WHERE id = ${order.id}`;
    if ((cur as { status: string }[])[0]?.status === "paid") return "already-paid";
    throw new ApiError(409, "Order status changed while verifying payment");
  }
  const paidOrder: OrderRow = { ...order, status: "paid", utr, provider_txn_id: v.txnId ?? null, verified_by: "provider", paid_at: paidAt };
  // The unique amount is free again once the payment is confirmed; the
  // allocation row is kept for audit. A release failure must never undo a
  // confirmed payment — the expiry sweep reclaims it instead.
  try { await releaseAllocation(sql, order.id, "paid"); } catch { /* best-effort */ }
  // Round 10 (M3): the paid commit above is already durable, so a transient
  // outbox failure must never throw after it — that would surface an error
  // to the payer for a payment that is already paid, and would not save the
  // webhook. Retry briefly (the INSERT is idempotent via transition_key
  // 'paid:{id}'), then log and continue; the daily reconciler
  // (reconcileMissingPaidEvents, run before dispatch) is the backstop for
  // any event still missing.
  await recordPaidOutboxWithRetry(sql, paidOrder);
  // Merchant notification (Round 5, best-effort — never blocks a payment).
  // Only on a real transition: "already-paid" returns before this point,
  // so a re-verified order never chimes twice.
  await notifyOrderEvent("payment_received", paidOrder, { via: "provider" });
  // SaaS: settle a linked subscription invoice (best-effort, see above).
  await settleSaasCheckoutBestEffort(sql, paidOrder);
  return "paid";
}
