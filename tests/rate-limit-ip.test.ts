// Pure, no DB, no network.
// getClientIp trust order (audit 2026-11-18, #14): x-real-ip first
// (Vercel edge sets it to the true client IP), otherwise the LAST
// X-Forwarded-For entry (appended by the trusted edge). The FIRST XFF
// entry is client-controlled and must never be trusted — taking it let
// an attacker rotate IPs per request and defeat the per-IP login lockout.
import { describe, it, expect } from "vitest";
import { getClientIp } from "../lib/rate-limit";

function req(headers: Record<string, string>): Request {
  return new Request("https://example.com/api/auth/login", { headers });
}

describe("getClientIp", () => {
  it("prefers x-real-ip over X-Forwarded-For", () => {
    const r = req({ "x-real-ip": "203.0.113.7", "x-forwarded-for": "198.51.100.1, 203.0.113.7" });
    expect(getClientIp(r)).toBe("203.0.113.7");
  });
  it("uses the LAST X-Forwarded-For entry when x-real-ip is absent", () => {
    // First entry is the spoofed one the client claimed; last is what the
    // edge appended from the real TCP connection.
    const r = req({ "x-forwarded-for": "198.51.100.1, 203.0.113.7" });
    expect(getClientIp(r)).toBe("203.0.113.7");
  });
  it("ignores a spoofed first entry even with a long chain", () => {
    const r = req({ "x-forwarded-for": "1.2.3.4, 5.6.7.8, 203.0.113.7" });
    expect(getClientIp(r)).toBe("203.0.113.7");
  });
  it("single-entry X-Forwarded-For still works", () => {
    const r = req({ "x-forwarded-for": "203.0.113.7" });
    expect(getClientIp(r)).toBe("203.0.113.7");
  });
  it("falls back to unknown with no IP headers", () => {
    expect(getClientIp(req({}))).toBe("unknown");
  });
  it("trims whitespace around entries", () => {
    const r = req({ "x-forwarded-for": "  198.51.100.1  ,  203.0.113.7  " });
    expect(getClientIp(r)).toBe("203.0.113.7");
  });
});
