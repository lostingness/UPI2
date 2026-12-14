import { z } from "zod";
import { parseBody } from "@/lib/validate";
import { getSql } from "@/lib/db";
import { createContactMessage } from "@/lib/saas";
import { ok, handleError, readJson, json } from "@/lib/http";
import { checkTwoLayerRateLimit, getClientIp, rateLimitHeaders } from "@/lib/rate-limit";
export const dynamic = "force-dynamic";

const schema = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(254),
  subject: z.string().trim().min(1).max(160),
  message: z.string().trim().min(1).max(5000),
});

// POST /api/contact — public contact form. Rate-limited to 5 submissions
// per 10 minutes per IP (two-layer limiter: per-instance memory + durable
// DB bucket, best effort on serverless). Missing SaaS schema surfaces as
// the lib's 503.
export async function POST(req: Request) {
  try {
    const rl = await checkTwoLayerRateLimit(`contact:ip:${getClientIp(req)}`, 5, 600);
    if (!rl.allowed) return json({ message: "Too many requests. Try again later." }, 429, rateLimitHeaders(rl));
    const data = parseBody(schema, await readJson(req));
    const sql = getSql();
    await createContactMessage(sql, data);
    return ok({ received: true }, 201);
  } catch (e) { return handleError(e); }
}
