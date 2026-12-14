import { getSql, first, type Row } from "@/lib/db";
import { verifyPassword, createSessionToken, setSessionCookie } from "@/lib/auth";
import { loginSchema, parseBody } from "@/lib/validate";
import { ApiError } from "@/lib/errors";
import { json, ok, handleError, readJson } from "@/lib/http";
import { checkDbRateLimit, checkMemoryRateLimit, getClientIp } from "@/lib/rate-limit";
export const dynamic = "force-dynamic";
// Login: generic error (no user enumeration); per-email+IP 5 attempts/min,
// then 10 failures/15 min → 15-min lock (upi_login_attempts table).
// Audit 2026-11-18 (#14): a per-email lock runs alongside it — 20
// failures/15 min → 15-min lock regardless of IP, so rotating the client
// IP cannot reset the lockout.
// Disabled account → 403 after auth. Success clears counters, regenerates session.
export async function POST(req: Request) {
  try {
    const body = await readJson(req);
    const data = parseBody(loginSchema, body);
    const ip = getClientIp(req);
    const emailKey = data.email.toLowerCase();
    const lockKey = `login:${Buffer.from(`${emailKey}|${ip}`).toString("base64")}`;
    // Audit 2026-11-18 (#14): a per-email lock as well. The per-IP lock
    // alone was bypassable by rotating the (spoofed) client IP, so a
    // failed attempt now also counts against the email itself. Its
    // threshold is higher (20 vs 10) so one attacker cannot cheaply lock
    // a victim out of their account with a handful of bad guesses.
    const emailLockKey = `login-email:${Buffer.from(emailKey).toString("base64")}`;
    const sql = getSql();
    const lock = first<Row>(await sql`SELECT fails, locked_until FROM upi_login_attempts WHERE lock_key = ${lockKey}`);
    const emailLock = first<Row>(await sql`SELECT fails, locked_until FROM upi_login_attempts WHERE lock_key = ${emailLockKey}`);
    if (lock?.locked_until && new Date(lock.locked_until as string).getTime() > Date.now()) {
      throw new ApiError(429, "Too many login attempts. Try again later.");
    }
    if (emailLock?.locked_until && new Date(emailLock.locked_until as string).getTime() > Date.now()) {
      throw new ApiError(429, "Too many login attempts. Try again later.");
    }
    const attempt = checkMemoryRateLimit(`login:${data.email.toLowerCase()}|${ip}`, 5);
    if (!attempt.allowed) throw new ApiError(429, "Too many login attempts. Try again later.");
    const user = first<Row>(await sql`SELECT id, name, email, password, role, is_active FROM users WHERE LOWER(email) = ${data.email.toLowerCase()}`);
    const fail = async () => {
      const fails = Number(lock?.fails ?? 0) + 1;
      const lockedUntil = fails >= 10 ? new Date(Date.now() + 15 * 60 * 1000).toISOString() : null;
      await sql`INSERT INTO upi_login_attempts (lock_key, fails, locked_until) VALUES (${lockKey}, ${fails}, ${lockedUntil})
        ON CONFLICT (lock_key) DO UPDATE SET fails = EXCLUDED.fails, locked_until = EXCLUDED.locked_until, updated_at = NOW()`;
      // Per-email counter (audit 2026-11-18, #14): counts every failed
      // attempt for this email regardless of IP, so rotating the IP
      // cannot reset the lockout. Locks at 20 fails / 15 min.
      const emailFails = Number(emailLock?.fails ?? 0) + 1;
      const emailLockedUntil = emailFails >= 20 ? new Date(Date.now() + 15 * 60 * 1000).toISOString() : null;
      await sql`INSERT INTO upi_login_attempts (lock_key, fails, locked_until) VALUES (${emailLockKey}, ${emailFails}, ${emailLockedUntil})
        ON CONFLICT (lock_key) DO UPDATE SET fails = EXCLUDED.fails, locked_until = EXCLUDED.locked_until, updated_at = NOW()`;
      throw new ApiError(401, "These credentials do not match our records.");
    };
    if (!user) return await fail();
    if (!(await verifyPassword(data.password, String(user.password)))) return await fail();
    // Round 7 (L6): a disabled account with the RIGHT password used to get
    // a distinct 403 ("Your account has been disabled") — an oracle that
    // confirms the password is correct. Disabled accounts now fail exactly
    // like a wrong password: generic 401, same lockout counting.
    // Also fixed here: fail() was `return`ed without await, so its throw
    // rejected the handler promise (500 in production) instead of reaching
    // the try/catch that renders the 401. `return await fail()` keeps the
    // rejection inside the try block.
    if (user.is_active !== true) return await fail();
    await sql`DELETE FROM upi_login_attempts WHERE lock_key = ${lockKey} OR lock_key = ${emailLockKey}`;
    const token = await createSessionToken({ id: Number(user.id), role: String(user.role), password: String(user.password) });
    await setSessionCookie(token);
    return ok({ user: { id: Number(user.id), name: user.name, email: user.email, role: user.role } });
  } catch (e) { return handleError(e); }
}
