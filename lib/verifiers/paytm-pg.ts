// PaytmPgVerifier — port of PaytmPgVerifier.php (official Paytm PG).
// startCheckout: signed POST {base}/theia/api/v1/initiateTransaction → txnToken
//   → {type:'form', url: showPaymentPage, fields:{mid,orderId,txnToken}, expires_at: now+14min}
// check: signed POST {base}/v3/order/status → body.resultInfo.resultStatus
//   === 'TXN_SUCCESS' + orderId/amount/currency/reference/timestamp bindings.
// Signed envelope: bodyJson = JSON.stringify(body) (slashes unescaped — Node
// JSON.stringify matches); signature = PaytmChecksum.generate(bodyJson, key);
// POST body is the literal string {"body":<bodyJson>,"head":{"signature":<sig>}}.
// HTTP timeout 15 s. Provider errors → pending, never a throw for not-paid.
//
// G6 (Round 7) — RESPONSE SIGNATURE: Paytm signs the v3 order-status
// response: `head.signature` is a Paytm checksum over JSON.stringify(body),
// verifiable with the merchant key (verifyPaytmChecksum). checkPaytmPg
// verifies it whenever present: a BAD signature is a hard pending
// (code "bad_signature" — a tampered / spoofed response can never mark
// paid). When the signature is ABSENT the response is still accepted on its
// other bindings (orderId/amount/currency/reference/timestamp) — Paytm's
// status API does not guarantee the header in every environment — but the
// paid result records `_signatureVerified: false` in its raw payload so the
// debugger shows the response was unsigned. Request signing (outbound) was
// already in place; this closes the inbound side.
// Fix (2026-12-14): verification now runs over the exact raw body JSON
// substring Paytm transmitted (extractRawBodyJson), with the
// re-serialized body as fallback. Re-serialization alone could change
// spacing/number formatting and reject genuine TXN_SUCCESS responses.
import { gatewayConfig } from "../config/gateway";
import { generatePaytmChecksum, verifyPaytmChecksum } from "./paytm-checksum";
import { VerificationResult, amountMatches, extractRawTimestamp, expectedAmount, type OrderLike, type VerificationResult as VR } from "./verification-result";
import type { AccountLike, FetchFn } from "./paytm-business";
import type { HostedCheckoutResult } from "./hosted-checkout";

export function paytmPgBaseUrl(account: AccountLike): string {
  const env = account.credentials.environment === "production" ? "production" : "sandbox";
  const base = env === "production" ? gatewayConfig.paytmPgProductionUrl : gatewayConfig.paytmPgSandboxUrl;
  return base.replace(/\/+$/, "");
}

/**
 * Extract the exact raw JSON substring of the top-level "body" value
 * from a Paytm response envelope. Paytm signs the body JSON string it
 * transmitted; re-serializing the parsed object with JSON.stringify
 * can change key order, spacing, number formatting (100.00 → 100) and
 * unicode escaping, which made genuine TXN_SUCCESS responses fail
 * signature verification ("bad_signature") forever. Verifying over
 * the exact transmitted bytes is both correct and stricter.
 */
export function extractRawBodyJson(text: string): string | null {
  const keyMatch = /"body"\s*:/.exec(text);
  if (!keyMatch) return null;
  let i = keyMatch.index + keyMatch[0].length;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (text[i] !== "{") return null;
  const start = i;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

export async function signedPaytmPostRaw(account: AccountLike, url: string, body: Record<string, unknown>, fetchFn: FetchFn = fetch): Promise<{ data: Record<string, unknown>; rawBodyJson: string | null }> {
  const key = account.credentials.merchant_key;
  if (!key) throw new Error("Paytm merchant key not configured");
  const bodyJson = JSON.stringify(body);
  const signature = generatePaytmChecksum(bodyJson, key);
  const payload = `{"body":${bodyJson},"head":{"signature":${JSON.stringify(signature)}}}`;
  const res = await fetchFn(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: payload, signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  return { data: JSON.parse(text) as Record<string, unknown>, rawBodyJson: extractRawBodyJson(text) };
}

export async function signedPaytmPost(account: AccountLike, url: string, body: Record<string, unknown>, fetchFn: FetchFn = fetch): Promise<Record<string, unknown>> {
  return (await signedPaytmPostRaw(account, url, body, fetchFn)).data;
}

export async function startPaytmPgCheckout(order: OrderLike, account: AccountLike, returnUrl: string, fetchFn: FetchFn = fetch): Promise<HostedCheckoutResult> {
  const mid = account.credentials.mid;
  if (!mid) throw new Error("Paytm MID not configured");
  const base = paytmPgBaseUrl(account);
  const resp = await signedPaytmPost(account, `${base}/theia/api/v1/initiateTransaction?mid=${encodeURIComponent(mid)}&orderId=${encodeURIComponent(order.order_no)}`, {
    requestType: "Payment", mid,
    websiteName: account.credentials.website_name || "DEFAULT",
    orderId: order.order_no, callbackUrl: returnUrl,
    // The PG charges the PAYABLE amount, so its status response carries it back.
    txnAmount: { value: expectedAmount(order), currency: "INR" },
    userInfo: { custId: `CUST${(order as unknown as { user_id: number }).user_id}X${order.id}` },
  }, fetchFn);
  const body = (resp.body ?? {}) as Record<string, unknown>;
  const token = (body.txnToken as string) ?? null;
  if ((body.resultInfo as Record<string, unknown> | undefined)?.resultStatus !== "S" || !token) {
    throw new Error("Paytm could not start the payment. Please try again.");
  }
  return {
    type: "form",
    url: `${base}/theia/api/v1/showPaymentPage?mid=${encodeURIComponent(mid)}&orderId=${encodeURIComponent(order.order_no)}`,
    fields: { mid, orderId: order.order_no, txnToken: token },
    expires_at: Math.floor(Date.now() / 1000) + 14 * 60,
  };
}

export async function checkPaytmPg(order: OrderLike, account: AccountLike | null, fetchFn: FetchFn = fetch): Promise<VR> {
  if (!account) return VerificationResult.pending({ error: "A matching payment account is required.", code: "missing_account" });
  let resp: Record<string, unknown>;
  let rawBodyJson: string | null = null;
  try {
    const out = await signedPaytmPostRaw(account, `${paytmPgBaseUrl(account)}/v3/order/status`, { mid: account.credentials.mid, orderId: order.order_no }, fetchFn);
    resp = out.data;
    rawBodyJson = out.rawBodyJson;
  } catch (e) {
    return VerificationResult.pending({ error: (e as Error).message });
  }
  const body = (resp.body ?? {}) as Record<string, unknown>;
  // G6: verify the response signature when Paytm sent one. The signature
  // covers the body JSON string Paytm transmitted — verify over the
  // exact raw substring first, then over the re-serialized body as a
  // fallback. Either match authenticates the same parsed content; a
  // signature matching neither is a hard pending (bad_signature).
  const head = (resp.head ?? {}) as Record<string, unknown>;
  const respSignature = typeof head.signature === "string" ? head.signature : null;
  let signatureVerified = false;
  if (respSignature) {
    const key = account.credentials.merchant_key;
    const candidates = [rawBodyJson, JSON.stringify(body)].filter((s): s is string => !!s);
    if (!key || !candidates.some((payload) => verifyPaytmChecksum(payload, key, respSignature))) {
      return VerificationResult.pending({ error: "Paytm response signature verification failed", code: "bad_signature" });
    }
    signatureVerified = true;
  }
  if ((body.resultInfo as Record<string, unknown> | undefined)?.resultStatus !== "TXN_SUCCESS") return VerificationResult.pending(body);
  if (body.orderId !== order.order_no) return VerificationResult.pending({ error: "Order ID mismatch" });
  const amt = body.txnAmount;
  if ((typeof amt !== "string" && typeof amt !== "number") || !/^\d+(?:\.\d{1,2})?$/.test(String(amt)) || !amountMatches(amt, expectedAmount(order))) {
    return VerificationResult.pending({ error: "Amount mismatch" });
  }
  if ((body.currency ?? "INR") !== "INR") return VerificationResult.pending({ error: "Currency mismatch" });
  if (!String(body.bankTxnId ?? "").trim() && !String(body.txnId ?? "").trim()) {
    return VerificationResult.pending({ error: "Missing transaction reference" });
  }
  const occurredAt = extractRawTimestamp("paytm_pg", body);
  if (!occurredAt && gatewayConfig.evidenceRequireTimestamp) {
    return VerificationResult.pending({ error: "Missing or invalid provider transaction timestamp" });
  }
  // G6: the paid result carries whether the response signature verified,
  // so the debugger / audit can tell a signed response from an unsigned one.
  return VerificationResult.fromPaytmPg(order, amt as string, (body.bankTxnId as string) ?? null, (body.txnId as string) ?? null, { ...body, _signatureVerified: signatureVerified }, (body.currency as string) ?? "INR", occurredAt, account.id, account.environment);
}
