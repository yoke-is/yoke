import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";

it("tries to reopen Yoke after sign-in and offers a button if the browser blocks it", async () => {
  const res = await SELF.fetch("https://relay-staging.yoke.is/signed-in?next=https://example.invalid");
  expect(res.status).toBe(200);
  const html = await res.text();
  expect(html).toContain("Signed in. Back to Yoke.");
  expect(html).toContain('<meta http-equiv="refresh" content="0; url=yoke://open">');
  expect(html).toMatch(/<a\b[^>]+href="yoke:\/\/open"[^>]*>Open Yoke<\/a>/);
  expect(html).not.toContain("example.invalid");
  expect(html).not.toMatch(/<script/i);
  expect(html).not.toMatch(/127\.0\.0\.1|localhost/);
  const csp = res.headers.get("content-security-policy")!;
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("script-src 'none'");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect((await SELF.fetch("https://relay-staging.yoke.is/signed-in", { method: "POST" })).status).toBe(405);
});
