import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import readme from "../README.md?raw";
import wrangler from "../wrangler.toml?raw";
import worker from "../src/index";
import source from "../src/index.ts?raw";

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
    "https://yoke.is/s/0123456789abcdef0123456789abcdef/abcdef0123456789abcdef0123456789",
    "https://yoke.is/s/auth/0123456789abcdef0123456789abcdef/token",
    "https://yoke.is/m/01M9HVYV5NYG2WAZ2W2D2HCSFV/01MAB89KXCXZPW1PS1HE3E6YJK",
    "https://yoke.is/api/orgs/org_9",
    "https://yoke.is/api/memory/moments",
    "https://yoke.is/api/health",
    "https://yoke.is/api/account",
    "https://yoke.is/api/account/photo",
    "https://yoke.is/api/deploys",
    "https://yoke.is/api/deploys/test-project",
    "https://yoke.is/api/deploys/test-project/access",
    "https://yoke.is/api/deploys/test-project/grant",
    "https://yoke.is/sign-in",
    "https://yoke.is/sign-in?resume=abc",
    "https://yoke.is/sign-up",
    "https://yoke.is/sign-up?__clerk_status=verified",
    "https://yoke.is/signed-in",
    "https://yoke.is/signed-in?code=x",
    "https://yoke.is/signed-in/iphone?code=x&state=y",
    "https://yoke.is/.well-known/apple-app-site-association",
    "https://yoke.is/auth-logo.svg",
    "https://yoke.is/api/account/projects",
    "https://yoke.is/api/link",
    "https://yoke.is/api/link?side=new&after=0",
    "https://yoke.is/api/link/transfer/abc?after=0&place=0",
    "https://yoke.is/api/link/transfer/abc/open",
  ])("sends %s to the relay", (url) => {
    expect(routed(url)).toBe(true);
  });

  it("leaves the rest of the site alone", () => {
    expect(routed("https://yoke.is/")).toBe(false);
    expect(routed("https://yoke.is/changelog")).toBe(false);
    // The site Worker serves the join page, so an altered relay can't read links opened there.
    expect(routed("https://yoke.is/join/0123456789abcdef0123456789abcdef")).toBe(false);
    expect(routed("https://yoke.is/api/other")).toBe(false);
    expect(routed("https://yoke.is/apix")).toBe(false);
    expect(routed("https://yoke.is/signin")).toBe(false);
    expect(routed("https://yoke.is/auth-logo.png")).toBe(false);
    expect(routed("https://yoke.is/.well-known/security.txt")).toBe(false);
  });

  it("reserves the /api/credits prefix for the relay, which answers unknown paths with 404", () => {
    expect(routed("https://yoke.is/api/credits-foo")).toBe(true);
  });

  // Staging serves its whole host, so a path the relay answers there can still miss every
  // production pattern and reach the site instead. Paths matched by a regex are listed above.
  it("routes every literal path the relay answers", () => {
    const notDeployed = new Set(["/api/mail/"]);
    const exact = [...source.matchAll(/pathname === "([^"]+)"/g)].map((m) => m[1]);
    const prefixes = [...source.matchAll(/pathname\.startsWith\("([^"]+)"\)/g)].map((m) => m[1]);
    expect(exact.length + prefixes.length).toBeGreaterThan(10);
    const missing = [...exact.map((p) => p), ...prefixes.map((p) => `${p}x`)]
      .filter((p) => ![...notDeployed].some((n) => p.startsWith(n)))
      .filter((p) => !routed(`https://yoke.is${p}`));
    expect(missing).toEqual([]);
  });
});

// Adding a production route ships that API on the next production deploy, so the README's deploy
// line must say so; #303 and #321 added routes while the README still listed the old four.
it("the README's production deploy comment names every production route", () => {
  const lines = readme.split("\n");
  const start = lines.findIndex((line) => line.includes("npm run deploy:production"));
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = lines.slice(start + 1);
  const more = rest.slice(0, rest.findIndex((line) => !/^\s+#/.test(line)));
  const comment = [lines[start], ...more].map((line) => line.slice(line.indexOf("#") + 1)).join(" ");
  for (const p of patterns) expect(comment, `README deploy comment is missing ${p}`).toContain(p.replace(/^yoke\.is/, ""));
});


describe("shared item page routing", () => {
  const id = "0123456789abcdef0123456789abcdef";
  const issuer = "https://clerk.yoke.test";
  const origin = "https://yoke.is";
  const configured = {
    ...env,
    CLERK_PUBLISHABLE_KEY: "pk_test_" + btoa(new URL(issuer).hostname + "$").replace(/=+$/, ""),
    DEPLOY_LOGIN_ORIGIN: origin,
  };

  it("serves the item shell without loading Clerk or allowing indexing", async () => {
    const page = await worker.fetch(new Request(`${origin}/s/${id}/${id}`), {
      ...configured, WEB_JOIN_RELAY: undefined, WEB_STAGING_INVITES: "true",
    });
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("x-robots-tag")).toContain("noindex");
    expect(page.headers.get("content-security-policy")).not.toContain(issuer);
    const html = await page.text();
    expect(html).toContain(`/api/rooms/${id}/shares/${id}`);
    expect(html).toContain('data-web-app=""');
  });

  it("gives chat apps a Yoke card for the link that says why it can't quote the item", async () => {
    const html = await (await worker.fetch(new Request(`${origin}/s/${id}/${id}`), configured)).text();
    const head = /<head>([\s\S]*?)<\/head>/.exec(html)![1];
    expect(head).toContain('<meta property="og:site_name" content="Yoke">');
    expect(head).toContain('<meta property="og:title" content="Shared with you on Yoke">');
    expect(head).toContain('<meta property="og:image" content="https://yoke.is/og.png">');
    expect(head).toMatch(/<meta property="og:description" content="[^"]*encrypted[^"]*">/);
    // The sign-in page is no link anyone shares.
    const signIn = await (await worker.fetch(new Request(`${origin}/s/auth/${id}`), configured)).text();
    expect(signIn).not.toContain("og:title");
  });

  it("keeps the item's code readable in dark mode", async () => {
    const html = await (await worker.fetch(new Request(`${origin}/s/${id}/${id}`), configured)).text();
    const dark = /@media\(prefers-color-scheme:dark\)\{([^\n]*)\}/.exec(html)![1];
    expect(dark).toContain("article code,article pre{background:#2e2b26}");
  });

  it("bundles each agent kind's mark, as markup without its title, for the page's mention pills", async () => {
    const html = await (await worker.fetch(new Request(`${origin}/s/${id}/${id}`), configured)).text();
    const kinds = /<template id="kinds">([\s\S]*?)<\/template>/.exec(html)![1];
    for (const kind of ["claude", "codex", "gemini", "antigravity", "grok"]) {
      expect(kinds).toMatch(new RegExp(`<span class="kind" data-kind="${kind}" data-label="[^"]+"><svg[^>]*>`));
    }
    expect(kinds).not.toContain("<title>");
    expect(kinds).not.toContain("style=");
  });

  it("advertises the browser handoff only for an enabled web app origin", async () => {
    const request = () => new Request(`${origin}/s/${id}/${id}`);
    const read = async (WEB_JOIN_RELAY: string) => (await worker.fetch(request(), { ...configured, WEB_JOIN_RELAY })).text();
    expect(await read(origin)).toContain('data-web-app="https://app.yoke.is"');
    expect(await read("https://relay-staging.yoke.is")).toContain('data-web-app="https://app-staging.yoke.is"');
    expect(await read("https://other.example")).toContain('data-web-app=""');
  });

  it("pins the Clerk completion URL to the configured relay origin", async () => {
    const page = await worker.fetch(new Request(`http://relay.yoke.test/s/auth/${id}`), configured);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(`${origin}/s/auth/${id}/token`);
    expect(html).not.toContain("http://relay.yoke.test");
  });

  it("finishes sign-in by offering where the item tab can open it", async () => {
    const token = (WEB_JOIN_RELAY: string) =>
      worker.fetch(new Request(`${origin}/s/auth/${id}/token`), { ...configured, WEB_JOIN_RELAY }).then((page) => page.text());
    const production = await token(origin);
    expect(production).toContain('<nav aria-label="Open in Yoke"></nav>');
    expect(production).toContain("postMessage({ token, name: user?.fullName || user?.firstName || user?.username || '' })");
    expect(production).toContain("function itemDestinations(");
    expect(production).toContain('const webApp = "https://app.yoke.is";');
    expect(production).not.toContain("Signed in. Return to the shared item tab.");
    expect(await token("https://other.example")).toContain('const webApp = "";');
  });
});
