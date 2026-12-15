import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";

it("serves the one-line page the app sends the browser to after sign-in, with no script", async () => {
  const res = await SELF.fetch("https://relay-staging.yoke.is/signed-in");
  expect(res.status).toBe(200);
  const html = await res.text();
  expect(html).toContain("Signed in. Back to Yoke.");
  expect(html).not.toMatch(/<script/i);
  expect(html).not.toMatch(/127\.0\.0\.1|localhost/);
  const csp = res.headers.get("content-security-policy")!;
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("script-src 'none'");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect((await SELF.fetch("https://relay-staging.yoke.is/signed-in", { method: "POST" })).status).toBe(405);
});
