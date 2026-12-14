// Pure JWT checks, no DB, no network.
// Session tokens must verify only as HS256 (audit 2026-11-18, #7):
// verifySessionToken passes an explicit algorithms allowlist, so a
// token minted with any other alg is rejected even if the signature
// itself would verify under that alg.
import { describe, it, expect, beforeAll } from "vitest";
import { SignJWT } from "jose";
import { createSessionToken, verifySessionToken } from "../lib/auth";

beforeAll(() => {
  process.env.SESSION_SECRET = "test-session-secret-for-audit-fix-only";
});

const USER = { id: 42, role: "merchant", password: "$2b$10$abcdefghijklmnopqrstuv" };

describe("session JWT algorithm allowlist", () => {
  it("round-trips a token created by createSessionToken", async () => {
    const token = await createSessionToken(USER);
    const payload = await verifySessionToken(token);
    expect(payload).not.toBeNull();
    expect(payload?.sub).toBe("42");
    expect(payload?.role).toBe("merchant");
  });
  it("rejects a token signed with HS384", async () => {
    const key = new TextEncoder().encode(process.env.SESSION_SECRET!);
    const token = await new SignJWT({ role: "merchant", ph: "x" })
      .setProtectedHeader({ alg: "HS384" })
      .setSubject("42")
      .setIssuedAt()
      .setExpirationTime("2h")
      .sign(key);
    expect(await verifySessionToken(token)).toBeNull();
  });
  it("rejects a token signed with a different secret", async () => {
    const other = new TextEncoder().encode("a-completely-different-secret");
    const token = await new SignJWT({ role: "merchant", ph: "x" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("42")
      .setIssuedAt()
      .setExpirationTime("2h")
      .sign(other);
    expect(await verifySessionToken(token)).toBeNull();
  });
  it("rejects a tampered token", async () => {
    const token = await createSessionToken(USER);
    const tampered = token.slice(0, -2) + (token.endsWith("A") ? "BB" : "AA");
    expect(await verifySessionToken(tampered)).toBeNull();
  });
});
