import { describe, expect, it } from "vitest";
import wrangler from "../wrangler.toml?raw";

// Production patterns from [env.production], up to the next table header.
const section = wrangler.split(/^\[env\.production\]$/m)[1]?.split(/^\[(?!\s*\{)/m)[0] ?? "";
const patterns = section.split("\n").filter((line) => !line.trim().startsWith("#")).flatMap((line) => [...line.matchAll(/pattern = "([^"]+)"/g)].map((m) => m[1]));

// A model of Cloudflare's documented matching (developers.cloudflare.com/workers/configuration/routing/routes):
// the pattern is matched against the whole URL without its scheme, query included, and `*` matches any
// run of characters and is the only operator.
const routed = (url: string): boolean => {
  const u = new URL(url);
  const target = u.host + u.pathname + u.search;
  return patterns.some((p) => new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(target));
};

describe("production routes on yoke.is", () => {
  it("reads the production patterns", () => {
    expect(patterns.length).toBeGreaterThan(0);
  });

  it.each([
    "https://yoke.is/api/credits",
    "https://yoke.is/api/credits?before=1",
    "https://yoke.is/api/credits?before=9007199254740991",
    "https://yoke.is/api/rooms",
    "https://yoke.is/api/orgs/org_9",
    "https://yoke.is/api/memory/moments",
    "https://yoke.is/api/health",
    "https://yoke.is/api/account",
  ])("sends %s to the relay", (url) => {
    expect(routed(url)).toBe(true);
  });

  it("leaves the rest of the site alone", () => {
    expect(routed("https://yoke.is/")).toBe(false);
    expect(routed("https://yoke.is/changelog")).toBe(false);
    expect(routed("https://yoke.is/api/other")).toBe(false);
    expect(routed("https://yoke.is/apix")).toBe(false);
  });

  it("reserves the /api/credits prefix for the relay, which answers unknown paths with 404", () => {
    expect(routed("https://yoke.is/api/credits-foo")).toBe(true);
  });
});
