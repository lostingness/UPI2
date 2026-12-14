// Port of app/Services/Verifiers/VerificationResult.php.
// Provider-bound success factories only — no generic success factory, by design.
// A paid result REQUIRES a UTR or txnId. `pending()` is returned for every
// not-paid-yet outcome; verifiers must never throw for "not paid yet".
//
// G12 (Round 7): provider responses are SCRUBBED before they are persisted
// or surfaced — scrubProviderResponse() strips credential / session-token
// keys (merchant keys, API secrets, checksums, signatures, tokens, MIDs)
// from any raw payload, recursively. It is applied centrally here, in both
// successful() and pending(), so every verifier's raw output is scrubbed
// before markPaid / checkOrder persist it to orders.provider_response
// (which the admin debugger reads back). Scrubbing never removes the
// payment evidence itself (status, order id, amount, UTR, txn id,
// timestamps) — only secret-bearing fields.
export type Provider = "paytm_business" | "paytm_pg" | "phonepe_pg";

/** Keys whose VALUES must never be persisted or surfaced (case-insensitive,
 * matched on the full key and on common provider spellings). */
const SCRUB_KEY = /^(mid|merchant_?key|api_?key|api_?secret|client_?secret|secret|password|checksum|signature|salt|access_?token|txn_?token|auth_?token|session_?token)$/i;

export function scrubProviderResponse(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw ?? {})) {
    if (SCRUB_KEY.test(k)) { out[k] = "[redacted]"; continue; }
    if (Array.isArray(v)) {
      out[k] = v.map((item) =>
        item && typeof item === "object" ? scrubProviderResponse(item as Record<string, unknown>) : item);
    } else if (v && typeof v === "object") {
      out[k] = scrubProviderResponse(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export interface VerificationResult {
  paid: boolean;
  utr: string | null;
  txnId: string | null;
  raw: Record<string, unknown>;
  provider: Provider | null;
  orderId: number | null;
  orderNumber: string | null;
  amount: string | null; // 2dp string
  currency: string | null;
  verifiedAt: Date | null;
  paymentAccountId: number | null;
  environment: string | null;
  originalExpiresAt: Date | null;
  occurredAt: Date | null;
  code?: string;
}

export interface OrderLike {
  id: number; order_no: string; amount: string | number;
  /** The amount the customer was actually asked to pay (migration 013).
   * Verifiers must compare the provider amount against this, not `amount`. */
  payable_amount?: string | number | null;
  payment_account_id: number | null;
  original_expires_at: string | Date | null; expires_at: string | Date | null;
  created_at: string | Date;
}

/** The amount the customer was actually asked to pay: the unique allocated
 * amount when set, otherwise the order amount (Same-Amount QR, sandbox,
 * pre-013 orders). Always a 2dp string. */
export function expectedAmount(order: OrderLike): string {
  return order.payable_amount != null && order.payable_amount !== ""
    ? Number(order.payable_amount).toFixed(2)
    : Number(order.amount).toFixed(2);
}

export function originalExpiryDeadline(order: OrderLike): Date {
  const v = order.original_expires_at ?? order.expires_at;
  return v ? new Date(v) : new Date(Date.now() + 15 * 60 * 1000);
}

/** Timestamp parsing (port of parseProviderTimestamp): >=12-digit numeric → ms
 * epoch; 10-digit → seconds epoch; trailing Z/offset → parse as UTC; else
 * 'Y-m-d H:i:s' in provider timezone (Asia/Kolkata) → UTC; strip fractions. */
export function parseProviderTimestamp(value: string | number | null | undefined, timezone = "Asia/Kolkata"): Date | null {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const trimmed = String(value).trim();
  if (/^\d+$/.test(trimmed) && trimmed.length >= 12) return new Date(Number(trimmed));
  if (/^\d+$/.test(trimmed) && trimmed.length === 10) return new Date(Number(trimmed) * 1000);
  try {
    if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(trimmed)) return new Date(trimmed);
    const cleaned = trimmed.replace(/\.\d+$/, "").replace("T", " ");
    // 'Y-m-d H:i:s' interpreted in provider tz (Asia/Kolkata = UTC+5:30, no DST).
    const m = cleaned.match(/^(\d{4})-(\d{2})-(\d{2})[ ](\d{2}):(\d{2}):(\d{2})$/);
    // Laravel/Carbon fallback parity: Paytm has also emitted
    // 'd-m-Y H:i:s' / 'd/m/Y H:i:s' TXNDATE values. Node's Date parser
    // reads those as m-d-Y (or Invalid), which turned genuine
    // TXN_SUCCESS evidence into invalid_timestamp pending forever.
    const dmy = m ? null : cleaned.match(/^(\d{2})[-/](\d{2})[-/](\d{4})[ ](\d{2}):(\d{2}):(\d{2})$/);
    if (m || dmy) {
      const [y, mo, d, h, mi, s] = m
        ? [+m[1], +m[2], +m[3], +m[4], +m[5], +m[6]]
        : [+dmy![3], +dmy![2], +dmy![1], +dmy![4], +dmy![5], +dmy![6]];
      const utcMs = Date.UTC(y, mo - 1, d, h, mi, s);
      const offsetMs = timezone === "Asia/Kolkata" ? 5.5 * 3600 * 1000 : 0;
      return new Date(utcMs - offsetMs);
    }
    const d = new Date(trimmed);
    return Number.isNaN(d.getTime()) ? null : d;
  } catch { return null; }
}

export function extractRawTimestamp(provider: Provider, raw: Record<string, unknown>): Date | null {
  let value: unknown;
  if (provider === "paytm_business") value = raw.TXNDATE ?? raw.TXNDATETIME ?? raw.txnDate;
  else if (provider === "paytm_pg") value = raw.txnDate ?? raw.TXNDATE ?? (raw.body as Record<string, unknown> | undefined)?.txnDate;
  else {
    const details = Array.isArray(raw.paymentDetails) ? raw.paymentDetails : [];
    const completed = details.find((d) => (d as Record<string, unknown>).state === "COMPLETED") as Record<string, unknown> | undefined;
    value = completed?.completedAt ?? completed?.timestamp ?? raw.completedAt ?? raw.timestamp;
  }
  return parseProviderTimestamp(value as string | number | null);
}

function successful(order: OrderLike, provider: Provider, amount: string | number, utr: string | null, txnId: string | null,
  raw: Record<string, unknown>, currency = "INR", occurredAt?: Date | null, paymentAccountId?: number | null, environment?: string | null): VerificationResult {
  if (!((utr ?? "").trim()) && !((txnId ?? "").trim())) {
    throw new Error("Provider verification requires a transaction reference.");
  }
  // occurredAt is NEVER defaulted to now: when the provider gives no
  // usable timestamp the result carries null, and markPaid rejects it
  // (GATEWAY_EVIDENCE_REQUIRE_TIMESTAMP, default true). A fabricated
  // "occurred now" would let evidence pass the age/grace windows it is
  // supposed to be checked against.
  const occurred = occurredAt ?? (Object.keys(raw).length ? extractRawTimestamp(provider, raw) : null);
  return {
    paid: true, utr: utr ?? null, txnId: txnId ?? null, raw: scrubProviderResponse(raw), provider,
    orderId: order.id, orderNumber: order.order_no,
    amount: Number(amount).toFixed(2), currency,
    verifiedAt: new Date(), paymentAccountId: paymentAccountId ?? order.payment_account_id ?? null,
    environment: environment ?? null,
    originalExpiresAt: originalExpiryDeadline(order), occurredAt: occurred,
  };
}

export const VerificationResult = {
  fromPaytmBusiness: (o: OrderLike, a: string | number, u: string | null, t: string | null, raw: Record<string, unknown> = {}, c = "INR", occ?: Date | null, acc?: number | null, env?: string | null) =>
    successful(o, "paytm_business", a, u, t, raw, c, occ, acc, env),
  fromPaytmPg: (o: OrderLike, a: string | number, u: string | null, t: string | null, raw: Record<string, unknown> = {}, c = "INR", occ?: Date | null, acc?: number | null, env?: string | null) =>
    successful(o, "paytm_pg", a, u, t, raw, c, occ, acc, env),
  fromPhonePePg: (o: OrderLike, a: string | number, u: string | null, t: string | null, raw: Record<string, unknown> = {}, c = "INR", occ?: Date | null, acc?: number | null, env?: string | null) =>
    successful(o, "phonepe_pg", a, u, t, raw, c, occ, acc, env),
  pending: (raw: Record<string, unknown> = {}): VerificationResult => ({
    paid: false, utr: null, txnId: null, raw: scrubProviderResponse(raw), provider: null, orderId: null, orderNumber: null,
    amount: null, currency: null, verifiedAt: null, paymentAccountId: null, environment: null,
    originalExpiresAt: null, occurredAt: null, code: typeof raw.code === "string" ? raw.code : undefined,
  }),
};

export function toPaise(amount: string | number): number { return Math.round(Number(amount) * 100); }
export function amountMatches(a: string | number, b: string | number): boolean { return toPaise(a) === toPaise(b); }
