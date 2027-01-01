import { expect, it } from "vitest";
import wrangler from "../wrangler.toml?raw";

// Wrangler honours keep_vars only at the top level, before the first [table] header.
const topLevel = wrangler.split(/^\[/m)[0]
  .split("\n")
  .filter((line) => !line.trim().startsWith("#"))
  .join("\n");

it("deploys keep the Clerk settings set in the Cloudflare dashboard", () => {
  expect(topLevel).toMatch(/^keep_vars\s*=\s*true\s*$/m);
});

it("both relays together can't ask Google for more than $25 of speech a month", () => {
  const chars = [...wrangler.matchAll(/^[^#\n]*\bSPEECH_MONTHLY_CHARS = "(\d+)"/gm)].map((m) => Number(m[1]));
  expect(chars).toHaveLength(2);
  // Google's Neural2 price: $16 per million characters.
  expect((chars[0] + chars[1]) * 16).toBeLessThanOrEqual(25_000_000);
});

it("production's file leaves who gets the Google voice to its secret", () => {
  const production = wrangler.slice(wrangler.indexOf("[env.production]"));
  expect(production).toContain('SPEECH_ENABLED = "true"');
  expect(production).not.toContain("SPEECH_ALLOWED_USERS");
});
