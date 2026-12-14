// MOCKED (no DB, no network, no DATABASE_URL).
// Upstream port 243225c/1c221cf: strict checkout redirect-domain
// validation and redirect-param consistency. The old parser silently
// truncated "shop.test/path" to "shop.test" and accepted junk hostnames;
// the strict parser rejects the whole save instead. withRedirectParams
// makes the status-poll redirect carry the same order_id /
// client_order_id / status params the hosted return route sets.
import { describe, it, expect } from "vitest";
import { parseRedirectDomains } from "../lib/validate";
import { withRedirectParams, allowedRedirectForStatus } from "../lib/api-auth";
import { ApiError, isForeignKeyViolation } from "../lib/errors";

describe("parseRedirectDomains — strict hostname validation", () => {
  it("normalizes case, scheme, trailing slash; dedupes; splits on newline/comma", () => {
    expect(parseRedirectDomains("HTTPS://Shop.Test/\napp.shop.test, shop.test"))
      .toEqual(["shop.test", "app.shop.test"]);
  });

  it("empty / whitespace-only input clears the list", () => {
    expect(parseRedirectDomains("")).toEqual([]);
    expect(parseRedirectDomains("  \n , ")).toEqual([]);
  });

  it.each([
    "shop.test/path",        // path must reject, never truncate
    "shop.test:8443",        // port
    "localhost",             // single label
    "-bad-.com",             // label starting/ending with hyphen
    "a..b",                  // empty label
    ".shop.test",            // leading dot
    "shop.test.",            // trailing dot
    "shop_test.example",     // underscore
    "shop.123",              // numeric TLD
    "https://shop.test/x",   // scheme + path
  ])("rejects %s with a 422 field error", (bad) => {
    try {
      parseRedirectDomains(bad);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).status).toBe(422);
      expect((e as ApiError).errors?.redirect_domains?.[0]).toContain("valid hostnames only");
    }
  });

  it("one bad entry rejects the whole save (no partial list)", () => {
    expect(() => parseRedirectDomains("good.example\nbad/path")).toThrow(ApiError);
  });

  it("accepts deep subdomains and hyphenated labels", () => {
    expect(parseRedirectDomains("a-b.c-d.example.co.in")).toEqual(["a-b.c-d.example.co.in"]);
  });
});

describe("withRedirectParams — status redirect carries order params", () => {
  const order = { order_no: "ORDABCDEFGHIJKLMN", client_order_id: "cart-42", status: "paid" };

  it("appends order_id, client_order_id, status", () => {
    const u = new URL(withRedirectParams("https://example.com/done", order));
    expect(u.searchParams.get("order_id")).toBe("ORDABCDEFGHIJKLMN");
    expect(u.searchParams.get("client_order_id")).toBe("cart-42");
    expect(u.searchParams.get("status")).toBe("paid");
  });

  it("preserves existing query params and overwrites stale ones", () => {
    const u = new URL(withRedirectParams("https://example.com/done?src=qr&status=pending", order));
    expect(u.searchParams.get("src")).toBe("qr");
    expect(u.searchParams.get("status")).toBe("paid");
  });

  it("allowlist gate still applies before params are added", () => {
    const o = { status: "paid", redirect_url: "https://evil.example/done" };
    expect(allowedRedirectForStatus(o, ["example.com"])).toBeNull();
    expect(allowedRedirectForStatus(o, [])).toBeNull();
    expect(allowedRedirectForStatus({ ...o, status: "pending" }, ["evil.example"])).toBeNull();
  });
});

describe("isForeignKeyViolation — account-delete backstop mapping", () => {
  it("recognizes Postgres 23503 only", () => {
    expect(isForeignKeyViolation({ code: "23503" })).toBe(true);
    expect(isForeignKeyViolation({ code: "23505" })).toBe(false);
    expect(isForeignKeyViolation(new Error("boom"))).toBe(false);
    expect(isForeignKeyViolation(null)).toBe(false);
  });
});
