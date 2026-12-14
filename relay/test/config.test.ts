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
