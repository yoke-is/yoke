import { describe, expect, it } from "vitest";
import { check, routeDrift } from "./relay-routes-live.mjs";

const toml = (...paths) => [
  `routes = [{ pattern = "relay-staging.yoke.is", custom_domain = true }]`,
  "[env.production]",
  "routes = [",
  ...paths.map((p) => `  { pattern = "yoke.is${p}", zone_name = "yoke.is" },`),
  "]",
].join("\n");
const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("routeDrift", () => {
  it("names routes added to and removed from wrangler.toml since the live commit", () => {
    expect(routeDrift(toml("/api/rooms*", "/join/*"), toml("/api/rooms*", "/api/nodes*"))).toEqual({ added: ["/api/nodes*"], removed: ["/join/*"] });
  });
  it("finds none when only the order changed", () => {
    expect(routeDrift(toml("/a", "/b"), toml("/b", "/a"))).toEqual({ added: [], removed: [] });
  });
});

describe("check", () => {
  const at = (files) => (sha) => files[sha] ?? null;

  it("passes when the live commit lists the same routes", () => {
    const r = check({ commit: SHA }, at({ [SHA]: toml("/a", "/b") }), toml("/b", "/a"));
    expect(r.code).toBe(0);
    expect(r.lines.at(-1)).toBe("Its yoke.is routes match relay/wrangler.toml.");
  });

  it("fails on a route removed from wrangler.toml but still live, and on one not live yet", () => {
    const r = check({ commit: SHA }, at({ [SHA]: toml("/api/rooms*", "/join/*") }), toml("/api/rooms*", "/api/nodes*"));
    expect(r.code).toBe(1);
    expect(r.lines).toEqual([
      `The live relay was deployed from ${SHA}.`,
      "Listed in relay/wrangler.toml but not live yet: /api/nodes*",
      "Removed from relay/wrangler.toml but still live: /join/*",
      "Deploy the production relay from main to bring them in line.",
    ]);
  });

  it("can't tell from a dirty stamp, even when the commit's routes match", () => {
    const r = check({ commit: `${SHA}-dirty` }, at({ [SHA]: toml("/a") }), toml("/a"));
    expect(r.code).toBe(2);
    expect(r.lines[0]).toBe(`The live relay was deployed from ${SHA} with uncommitted changes, so its routes can't be told from that commit.`);
  });

  it("can't tell when the live commit's wrangler.toml lists no yoke.is routes", () => {
    const r = check({ commit: SHA }, at({ [SHA]: 'name = "yoke-relay"\n' }), toml("/a"));
    expect(r.code).toBe(2);
    expect(r.lines[1]).toBe("The routes at that commit can't be read: relay/wrangler.toml: no yoke.is routes in the format this gate reads");
  });

  it("can't tell when the live relay names no commit, or one this clone lacks", () => {
    expect(check({ service: "yoke-relay", commit: null }, at({}), toml("/a")).code).toBe(2);
    expect(check({ commit: "main" }, at({}), toml("/a")).code).toBe(2);
    const missing = check({ commit: SHA }, at({}), toml("/a"));
    expect(missing.code).toBe(2);
    expect(missing.lines[0]).toContain("isn't in this clone's history");
  });
});
