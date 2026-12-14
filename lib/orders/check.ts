// check() — port of OrderService::check / checkWithoutOverlap / checkLatePayment.
// Serverless lease redesign (§8 OPEN QUESTION resolved): no PID/process identity
// exists on Vercel. The lease is token+generation+expiry only, stored on the
// order row; an expired lease may be taken by any invocation (no `ps` liveness
// check is possible — the VerificationProcessInspector is NOT MIGRATABLE).
// Throttle: at most once per check_interval_seconds (3 s) unless forced.
// Sandbox: no provider call — expire if past expiry, else return.
// Live: past expiry + outside late grace → expire without a provider call;
// else claim lease → verifier->check() → paid → markPaid; past expiry → expire.
import { getSql, first, type Row } from "../db";
import { gatewayConfig } from "../config/gateway";
import type { OrderRow } from "./types";
import { isPastExpiry, canRecoverLatePayment, isWithinLatePaymentGrace } from "./types";
import { verifyOrder } from "../verifiers";
import { scrubProviderResponse } from "../verifiers/verification-result";
import { decryptAccountCredentials, paymentEnvironmentFor, type AccountRow } from "./create";
import { markPaidInDb } from "./mark-paid";
import { expireOrderInDb } from "./expire";
import crypto from "node:crypto";

// Round 5 skeleton fix: the Neon HTTP driver has no query timeout, so a
// stalled/suspended database endpoint used to hang these lookups forever —
// and the pay page / status routes awaiting them never resolved, leaving
// the global loading.tsx skeleton on screen with no error and no retry.
// Race each lookup against a hard timeout so callers fail fast into
// error.tsx (pay page, Try again) or a 500 the client poll retries
// (status routes) instead of hanging. The underlying query keeps running
// in the background (it cannot be cancelled), but the response is no
// longer held hostage by it.
const ORDER_LOOKUP_TIMEOUT_MS = 8000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function loadOrderByNo(orderNo: string): Promise<OrderRow | null> {
  const sql = getSql();
  const row = first<OrderRow>(await withTimeout(
    sql`SELECT * FROM orders WHERE order_no = ${orderNo}`,
    ORDER_LOOKUP_TIMEOUT_MS, "loadOrderByNo",
  ));
  return row ?? null;
}
export async function loadAccount(accountId: number | null): Promise<AccountRow | null> {
  if (!accountId) return null;
  const sql = getSql();
  const row = first<AccountRow>(await withTimeout(
    sql`SELECT * FROM payment_accounts WHERE id = ${accountId}`,
    ORDER_LOOKUP_TIMEOUT_MS, "loadAccount",
  ));
  return row ?? null;
}

async function acquireLease(order: OrderRow, force = false): Promise<{ token: string; generation: number } | null> {
  const sql = getSql();
  const token = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + gatewayConfig.verificationLeaseSeconds * 1000).toISOString();
  // A forced check (verified PG return / budgeted return route) must not
  // be silently throttled by the poll interval — the old SQL applied the
  // throttle even when force=true, so the return carrying the success
  // signal often verified nothing. The lease itself still applies.
  const throttleSeconds = force ? -1 : gatewayConfig.checkIntervalSeconds;
  const updated = await sql`
    UPDATE orders SET verification_token = ${token}, verification_generation = verification_generation + 1,
      verification_started_at = NOW(), verification_expires_at = ${expiresAt},
      verification_node_id = 'vercel', verification_node_instance_id = NULL, verification_process_identity = NULL,
      last_checked_at = NOW(), updated_at = NOW()
    WHERE id = ${order.id}
      AND (verification_expires_at IS NULL OR verification_expires_at <= NOW())
      AND (last_checked_at IS NULL OR last_checked_at <= NOW() - (${throttleSeconds} * INTERVAL '1 second'))
    RETURNING verification_generation`;
  const row = (updated as { verification_generation: number }[])[0];
  return row ? { token, generation: Number(row.verification_generation) } : null;
}

export interface CheckOrderOpts {
  /** Called exactly when the verification lease is acquired, so batch
   * callers can count "actually checked" orders (throttled / lease-held
   * orders never acquire a lease and must not be counted). */
  onLeaseAcquired?: () => void;
}

export async function checkOrder(order: OrderRow, force = false, opts: CheckOrderOpts = {}): Promise<OrderRow> {
  const now = new Date();
  if (order.status === "paid" || order.status === "failed") return order;
  if (order.environment === "sandbox") {
    if (order.status === "pending" && isPastExpiry(order, now)) { await expireOrderInDb(order); return { ...order, status: "expired" }; }
    return order;
  }
  if (order.status === "expired" && !canRecoverLatePayment(order, gatewayConfig.latePaymentGraceHours, now)) return order;
  if (order.status === "pending" && isPastExpiry(order, now) && !isWithinLatePaymentGrace(order, gatewayConfig.latePaymentGraceHours, now)) {
    await expireOrderInDb(order); return { ...order, status: "expired" };
  }
  const account = await loadAccount(order.payment_account_id);
  if (!account) return order;
  // Throttle unless forced.
  if (!force && order.last_checked_at) {
    const last = new Date(order.last_checked_at).getTime();
    if (Date.now() - last < gatewayConfig.checkIntervalSeconds * 1000) return order;
  }
  const lease = await acquireLease(order, force);
  if (!lease) return order; // another invocation holds the lease / throttled
  opts.onLeaseAcquired?.();
  const creds = decryptAccountCredentials(account);
  // Application environment ("live" | "sandbox"), NOT the raw provider
  // credential environment ("production" | "sandbox"): a production
  // Paytm PG account is a LIVE account. Passing "production" through
  // made markPaid reject every genuine PG success as an environment
  // mismatch (payment succeeded, order never verified).
  const appEnvironment = paymentEnvironmentFor(account.provider, creds.environment);
  const result = await verifyOrder(
    { ...order, amount: order.amount, payment_account_id: order.payment_account_id },
    account.provider,
    { id: account.id, credentials: creds, environment: appEnvironment },
  );
  if (result.paid) {
    try {
      const outcome = await markPaidInDb(order, result, {
        accountProvider: account.provider, accountId: account.id,
        accountEnvironment: appEnvironment,
        existingUtrUsed: async (utr, userId) => {
          const sql = getSql();
          const rows = await sql`SELECT id FROM orders WHERE user_id = ${userId} AND (utr = ${utr} OR customer_utr = ${utr}) AND id <> ${order.id} LIMIT 1`;
          return (rows as unknown[]).length > 0;
        },
      });
      return outcome === "paid" ? { ...order, status: "paid" } : order;
    } catch (e) {
      // markPaid failed (evidence rejected / status changed): clear the
      // lease so the next check is not blocked until it expires, then
      // let the error propagate — the caller decides how to report it.
      const sql = getSql();
      await sql`UPDATE orders SET verification_token = NULL, verification_expires_at = NULL, updated_at = NOW()
        WHERE id = ${order.id} AND verification_token = ${lease.token}`;
      throw e;
    }
  }
  // Not paid: persist provider response for the debugger, clear the lease.
  // G12: scrub before persisting — the raw provider payload must never
  // carry credentials / session tokens into orders.provider_response.
  // G4: the duplicate-UTR race inside markPaidInDb is caught there and
  // mapped to a clean 409 (see lib/orders/mark-paid.ts).
  const sql = getSql();
  await sql`UPDATE orders SET provider_response = ${JSON.stringify(scrubProviderResponse(result.raw))}::jsonb,
    verification_token = NULL, verification_expires_at = NULL, updated_at = NOW()
    WHERE id = ${order.id} AND verification_token = ${lease.token}`;
  if (isPastExpiry(order, now)) {
    // REVIEW ORDERS STAY IN REVIEW: expireOrderInDb only transitions
    // pending → expired. Only report 'expired' when the DB transition
    // actually succeeded; a review order whose expiry passed keeps its
    // status until the merchant approves or rejects the submitted UTR.
    // (Previously this returned status 'expired' unconditionally — a
    // phantom expiry the merchant never approved.)
    const expired = await expireOrderInDb({ ...order });
    if (expired === "expired") return { ...order, status: "expired" };
    return order;
  }
  return order;
}

/** Scheduler phase 1+2: due pending orders, then recoverable expired orders. */
export async function checkPendingBatch(): Promise<{ checked: number; paid: number; expired: number }> {
  const sql = getSql();
  const due = (await sql`
    SELECT * FROM orders WHERE status = 'pending'
      AND (last_checked_at IS NULL OR last_checked_at <= NOW() - (${gatewayConfig.checkIntervalSeconds} * INTERVAL '1 second'))
    ORDER BY last_checked_at NULLS FIRST, created_at ASC
    LIMIT ${gatewayConfig.pendingVerificationBatchSize}`) as OrderRow[];
  let checked = 0, paid = 0, expired = 0;
  // `checked` counts only orders whose verification lease was actually
  // acquired — throttled / lease-held orders are skipped, not counted.
  const countLease = () => { checked++; };
  for (const o of due) {
    try { const after = await checkOrder(o, false, { onLeaseAcquired: countLease }); if (after.status === "paid") paid++; if (after.status === "expired") expired++; }
    catch { /* per-order errors isolated; last_checked_at was advanced by the lease claim */ }
  }
  const recoverable = (await sql`
    SELECT * FROM orders WHERE status = 'expired'
      AND original_expires_at >= NOW() - (${gatewayConfig.latePaymentGraceHours} * INTERVAL '1 hour')
      AND (last_checked_at IS NULL OR last_checked_at <= NOW() - (${gatewayConfig.latePaymentCheckIntervalSeconds} * INTERVAL '1 second'))
    ORDER BY last_checked_at NULLS FIRST, created_at ASC
    LIMIT ${gatewayConfig.latePaymentBatchSize}`) as OrderRow[];
  for (const o of recoverable) {
    try { const after = await checkOrder(o, false, { onLeaseAcquired: countLease }); if (after.status === "paid") paid++; }
    catch { /* isolated */ }
  }
  return { checked, paid, expired };
}
export type { Row };
