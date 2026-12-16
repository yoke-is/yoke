import { describe, expect, it } from "vitest";
import readme from "../README.md?raw";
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
    "https://yoke.is/sign-in",
    "https://yoke.is/sign-in?resume=abc",
    "https://yoke.is/sign-up",
    "https://yoke.is/sign-up?__clerk_status=verified",
    "https://yoke.is/signed-in",
    "https://yoke.is/signed-in?code=x",
    "https://yoke.is/auth-logo.svg",
    "https://yoke.is/api/deploys/proj_1",
    "https://yoke.is/api/deploys/proj_1/rollback",
    "https://yoke.is/api/mail/device_1",
  ])("sends %s to the relay", (url) => {
    expect(routed(url)).toBe(true);
  });

  it("leaves the rest of the site alone", () => {
    expect(routed("https://yoke.is/")).toBe(false);
    expect(routed("https://yoke.is/changelog")).toBe(false);
    expect(routed("https://yoke.is/api/other")).toBe(false);
    expect(routed("https://yoke.is/apix")).toBe(false);
    expect(routed("https://yoke.is/signin")).toBe(false);
    expect(routed("https://yoke.is/auth-logo.png")).toBe(false);
    expect(routed("https://yoke.is/api/mailing")).toBe(false);
    expect(routed("https://yoke.is/api/deploysx")).toBe(false);
  });

  it("reserves the /api/credits prefix for the relay, which answers unknown paths with 404", () => {
    expect(routed("https://yoke.is/api/credits-foo")).toBe(true);
  });
});

// Adding a production route ships that API on the next production deploy, so the README's deploy
// line must say so; #303 and #321 added routes while the README still listed the old four.
it("the README's production deploy comment names every production route", () => {
  const lines = readme.split("\n");
  const start = lines.findIndex((line) => line.includes("wrangler deploy --env production"));
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = lines.slice(start + 1);
  const more = rest.slice(0, rest.findIndex((line) => !/^\s+#/.test(line)));
  const comment = [lines[start], ...more].map((line) => line.slice(line.indexOf("#") + 1)).join(" ");
  for (const p of patterns) expect(comment, `README deploy comment is missing ${p}`).toContain(p.replace(/^yoke\.is/, ""));
});
