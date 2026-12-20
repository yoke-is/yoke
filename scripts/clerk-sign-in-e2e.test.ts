import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error: plain .mjs script without type declarations
import { authorizeUrl, callbackAnswer, checkSecret, checkTokenOut, checkTarget, claims, CLERK_JS_MAJOR, driveHostedPage, landingVerdict, probeVerdict, saveToken, SCOPES, SIGNED_IN_TEXT, signedInPage, signInStart, testingFetch, verdict, waiveCaptcha, withTestingToken } from "./clerk-sign-in-e2e.mjs";

const jwt = (body: string) => ["h", Buffer.from(body).toString("base64url"), "s"].join(".");

describe("clerk sign-in e2e harness", () => {
  it("builds the authorize URL the way auth.rs does", () => {
    const url = new URL(authorizeUrl("https://x.clerk.accounts.dev", "cid", "http://127.0.0.1:5/callback", "ch", "st"));
    expect(url.origin + url.pathname).toBe("https://x.clerk.accounts.dev/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: "cid",
      redirect_uri: "http://127.0.0.1:5/callback",
      scope: SCOPES,
      code_challenge: "ch",
      code_challenge_method: "S256",
      state: "st",
    });
  });

  it("asks for the scopes auth.rs asks for", () => {
    const rs = readFileSync(new URL("../src-tauri/src/auth.rs", import.meta.url), "utf8");
    expect(rs).toMatch(/const SCOPES: &str = "([^"]*)";/);
    expect(rs.match(/const SCOPES: &str = "([^"]*)";/)?.[1]).toBe(SCOPES);
  });

  const ok = { relay: "https://relay-staging.yoke.is", issuer: "https://x.clerk.accounts.dev", email: "a+clerk_test@example.com" };

  it("accepts staging, a dev Clerk instance and a test-mode address", () => {
    expect(() => checkTarget(ok)).not.toThrow();
    expect(() => checkTarget({ ...ok, relay: "http://127.0.0.1:8787" })).not.toThrow();
    expect(() => checkTarget({ ...ok, email: "qa1+clerk_test_s1@example.com" })).not.toThrow();
  });

  it("refuses any other relay, including lookalikes", () => {
    for (const relay of ["https://relay.yoke.is", "https://relay-staging.yoke.is.evil.com", "http://relay-staging.yoke.is", "http://localhost:8787"])
      expect(() => checkTarget({ ...ok, relay })).toThrow(/refusing relay/);
  });

  it("refuses a production Clerk issuer and addresses that are not test-mode", () => {
    expect(() => checkTarget({ ...ok, issuer: "https://clerk.yoke.is" })).toThrow(/development instance/);
    for (const email of ["someone@example.com", "a@x+clerk_test.com", "foo@x.com+clerk_test"])
      expect(() => checkTarget({ ...ok, email })).toThrow(/test-mode/);
  });

  it("probes without a test address, since it signs no one in", () => {
    expect(() => checkTarget({ ...ok, email: undefined }, "probe")).not.toThrow();
    expect(() => checkTarget({ ...ok, email: undefined })).toThrow(/test-mode/);
    expect(() => checkTarget({ ...ok, relay: "https://relay.yoke.is", email: undefined }, "probe")).toThrow(/refusing relay/);
  });

  it("passes a probe only on the relay's own sign-in page with the Clerk JS major the page asks for", () => {
    const page = readFileSync(new URL("../relay/src/sign-in.ts", import.meta.url), "utf8");
    const major = page.match(/@clerk\/clerk-js@(\d+)\//)?.[1];
    expect(CLERK_JS_MAJOR).toBe(Number(major));
    const relay = "https://relay-staging.yoke.is";
    const good = { url: `${relay}/sign-in?redirect_url=x`, relay, title: "Sign up or log in · Yoke", clerk: `${major}.50.1` };
    expect(probeVerdict(good)).toEqual({ pass: true, why: `Yoke sign-in page with clerk-js ${major}.50.1` });
    for (const bad of [
      { ...good, url: "https://accepted-rattler-8017.accounts.dev/sign-in?redirect_url=x" },
      { ...good, url: `${relay}/join/abc` },
      { ...good, title: "Sign in" },
      { ...good, clerk: undefined },
      { ...good, clerk: `${Number(major) - 1}.9.0` },
    ]) expect(probeVerdict(bad).pass, JSON.stringify(bad)).toBe(false);
  });

  it("reads JWT claims and leaves opaque or broken tokens alone", () => {
    expect(claims(jwt('{"org_id":"org_1"}'))).toEqual({ org_id: "org_1" });
    expect(claims("opaque")).toBeNull();
    expect(claims(jwt("not json"))).toBeNull();
  });

  it("verdict passes only a token that names an organization", () => {
    expect(verdict(claims(jwt('{"org_id":"org_1"}'))).pass).toBe(true);
    expect(verdict(claims(jwt('{"sub":"user_1"}')))).toEqual({ pass: false, why: expect.stringMatching(/Project access is not ready yet/) });
    expect(verdict(null).pass).toBe(false);
  });

  it("starts a sharing sign-in at the relay's page with resume=, as auth.rs does, and a join directly", () => {
    const authorize = authorizeUrl("https://x.clerk.accounts.dev", "cid", "http://127.0.0.1:5/callback", "ch", "st");
    const start = new URL(signInStart("app", "https://relay-staging.yoke.is/", authorize));
    expect(start.origin + start.pathname).toBe("https://relay-staging.yoke.is/sign-in");
    expect([...start.searchParams.keys()]).toEqual(["resume"]);
    expect(start.searchParams.get("resume")).toBe(authorize);
    expect(start.search).not.toMatch(/resume=.*[&?=]/);
    expect(signInStart("join", "https://relay-staging.yoke.is", authorize)).toBe(authorize);
    const rs = readFileSync(new URL("../src-tauri/src/auth.rs", import.meta.url), "utf8");
    expect(rs).toContain('"{}/sign-in?resume={}"');
  });

  it("answers the callback as auth.rs does: a 303 to the relay's signed-in page", () => {
    expect(signedInPage("https://relay-staging.yoke.is/")).toBe("https://relay-staging.yoke.is/signed-in");
    expect(callbackAnswer("https://relay-staging.yoke.is")).toEqual({
      status: 303,
      headers: { location: "https://relay-staging.yoke.is/signed-in", "content-length": "0", connection: "close" },
    });
    const rs = readFileSync(new URL("../src-tauri/src/auth.rs", import.meta.url), "utf8");
    expect(rs).toContain('"{}/signed-in"');
    expect(rs).toContain("HTTP/1.1 303 See Other\\r\\nLocation: {url}");
    const relay = readFileSync(new URL("../relay/src/index.ts", import.meta.url), "utf8");
    expect(relay).toContain('pathname === "/signed-in"');
    const page = readFileSync(new URL("../relay/src/sign-in.ts", import.meta.url), "utf8");
    expect(page).toContain(SIGNED_IN_TEXT);
  });

  it("passes the landing only when the browser itself is on the relay's signed-in page", () => {
    const relay = "https://relay-staging.yoke.is";
    const good = { url: `${relay}/signed-in`, relay, text: `${SIGNED_IN_TEXT}\n` };
    expect(landingVerdict(good)).toEqual({ pass: true, why: `landed on ${relay}/signed-in` });
    for (const bad of [
      // The relay's page fetched behind the browser's back, shown under Clerk's address.
      { ...good, url: "https://accepted-rattler-8017.clerk.accounts.dev/v1/me/oauth/consent/cid?x=1" },
      { ...good, url: "http://127.0.0.1:5/callback?code=c&state=s" },
      { ...good, url: `${relay}/sign-in` },
      { ...good, text: "Signed in. Return to Yoke." },
      { ...good, text: undefined },
    ]) expect(landingVerdict(bad).pass, JSON.stringify(bad)).toBe(false);
  });

  it("leaves Clerk's redirects for the browser to follow", () => {
    expect(testingFetch("https://x.clerk.accounts.dev/v1/me/oauth/consent/cid", "tok")).toEqual({
      url: "https://x.clerk.accounts.dev/v1/me/oauth/consent/cid?__clerk_testing_token=tok",
      maxRedirects: 0,
    });
  });

  it("adds a testing token to Frontend API calls, keeping their own parameters", () => {
    const u = new URL(withTestingToken("https://x.clerk.accounts.dev/v1/client/sign_ups?_clerk_js_version=6.0.0", "tok"));
    expect(u.searchParams.get("__clerk_testing_token")).toBe("tok");
    expect(u.searchParams.get("_clerk_js_version")).toBe("6.0.0");
  });

  it("mints testing tokens only with a development secret key", () => {
    expect(() => checkSecret("sk_test_abc")).not.toThrow();
    for (const key of ["sk_live_abc", "", undefined]) expect(() => checkSecret(key)).toThrow(/development instance/);
  });

  it("waives only a refused bot check, in the response or the client, and leaves other text alone", () => {
    expect(JSON.parse(waiveCaptcha('{"response":{"captcha_bypass":false,"id":"x"}}'))).toEqual({ response: { captcha_bypass: true, id: "x" } });
    expect(JSON.parse(waiveCaptcha('{"client":{"captcha_bypass":false}}'))).toEqual({ client: { captcha_bypass: true } });
    const unchanged = ['{"response":{"captcha_bypass":true}}', '{"response":{"id":"x"}}', "not json", "null"];
    for (const body of unchanged) expect(waiveCaptcha(body)).toBe(body);
  });

  const dirs: string[] = [];
  const tempDir = () => {
    const d = mkdtempSync(join(tmpdir(), "clerk-e2e-"));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("saves a passing sign-in's org, access token and expiry to a new file only its owner can read", () => {
    const out = join(tempDir(), "host.json");
    saveToken(out, { org: "org_1", token: "tok", exp: 123 });
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ org: "org_1", token: "tok", exp: 123 });
    expect(statSync(out).mode & 0o777).toBe(0o600);
  });

  it("never writes through an existing file or link", () => {
    const dir = tempDir();
    const target = join(dir, "elsewhere");
    writeFileSync(target, "keep");
    symlinkSync(target, join(dir, "link.json"));
    expect(() => saveToken(join(dir, "link.json"), { org: "o", token: "t" })).toThrow(/already exists/);
    expect(() => saveToken(target, { org: "o", token: "t" })).toThrow(/already exists/);
    expect(readFileSync(target, "utf8")).toBe("keep");
  });

  it("refuses an unusable output path before the sign-in starts", () => {
    const dir = tempDir();
    expect(() => checkTokenOut(join(dir, "new.json"))).not.toThrow();
    writeFileSync(join(dir, "taken.json"), "");
    expect(() => checkTokenOut(join(dir, "taken.json"))).toThrow(/already exists/);
    symlinkSync(join(dir, "nowhere"), join(dir, "dangling.json"));
    expect(() => checkTokenOut(join(dir, "dangling.json"))).toThrow(/already exists/);
    expect(() => checkTokenOut(join(dir, "missing", "host.json"))).toThrow(/missing or not writable/);
    expect(() => checkTokenOut(join(dir, "taken.json", "host.json"))).toThrow(/missing or not writable/);
  });
});

/** The relay's code form, answered `moveAfter` ms after it is submitted with Clerk's consent page,
 *  or held with `alert` under it. Time is the page's own: each poll moves the clock it reports. */
function codePage({ moveAfter, alert = "" }: { moveAfter: number; alert?: string }) {
  const s = { t: Date.now(), sent: null as number | null, finished: false };
  const moved = () => s.sent !== null && !alert && s.t - s.sent >= moveAfter;
  const onForm = () => !moved();
  const loc = (has: () => boolean, extra: Record<string, unknown> = {}) => {
    const l: Record<string, unknown> = { first: () => l, count: async () => (has() ? 1 : 0), isDisabled: async () => false, fill: async () => {}, ...extra };
    return l;
  };
  const page = {
    url: () => (onForm() ? "https://relay-staging.yoke.is/sign-in" : "https://example.accounts.dev/oauth/consent"),
    isClosed: () => false,
    waitForTimeout: async (ms: number) => { s.t += ms; vi.setSystemTime(s.t); },
    locator: (sel: string) => {
      if (sel === "body") return loc(() => true, { innerText: async () => (onForm() ? "Enter the code" : "Allow Yoke") });
      if (sel === '[role="alert"]') return loc(() => !!alert, { innerText: async () => (s.sent === null ? "" : alert) });
      if (sel === 'input[name="code"]') return loc(onForm);
      if (sel.includes('button[type="submit"]')) return loc(onForm, { click: async () => { s.sent ??= s.t; } });
      return loc(() => false);
    },
    getByRole: () => loc(() => !onForm(), { innerText: async () => "Allow", click: async () => { s.finished = true; } }),
    getByLabel: () => loc(() => false),
  };
  return { page, s };
}

describe("driveHostedPage", () => {
  afterEach(() => vi.useRealTimers());
  const drive = (page: unknown, s: { finished: boolean }) =>
    driveHostedPage(page, { relay: "https://relay-staging.yoke.is", email: "a+clerk_test@example.com", shot: async () => {} }, () => s.finished);

  it("waits out a code step the page takes 5 s to answer, with no error shown", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { page, s } = codePage({ moveAfter: 5000 });
    const done = await drive(page, s);
    expect([...done]).toEqual(["code", "consent"]);
    expect(s.finished).toBe(true);
  });

  it("stops at once on a step the page answered with an error", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const { page, s } = codePage({ moveAfter: 5000, alert: "Incorrect code" });
    const done = await drive(page, s);
    expect([...done]).toEqual(["code"]);
    expect(Date.now() - start).toBeLessThan(5000);
  });
});
