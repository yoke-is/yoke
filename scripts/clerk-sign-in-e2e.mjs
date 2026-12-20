// Live sign-in test against a staging relay and a Clerk development instance, in headless Chrome.
// It plays the desktop app's half of sign-in (src-tauri/src/auth.rs): a one-shot loopback
// listener, the authorize URL built as auth.rs builds it, the PKCE code exchange, and the
// org_id check src/signin.ts makes. No Yoke window is opened.
//
//   YOKE_CLERK_ISSUER=https://<instance>.clerk.accounts.dev YOKE_CLERK_CLIENT_ID=<id> \
//     node scripts/clerk-sign-in-e2e.mjs <mode> <email> <profileDir> <shotPrefix>
//
//   app      a sharing sign-in, as auth.rs starts it since #621: the relay's /sign-in?resume=<the
//            app's authorize URL>; drive the hosted page; exchange the code
//   join     a room-join sign-in, which still opens the authorize URL directly
//   orgless  sign up <email> in the browser through Clerk JS, without an organization, and stay
//            signed in (then run `app` with the same profileDir: the yoke-49zs case)
//   probe    no <email>: open the app's authorize URL and check that Clerk hands the browser to the
//            relay's own sign-in page with the Clerk JS it asks for. A quick check after a deploy:
//            the bare /sign-in can render while the real flow lands somewhere else.
//
// Use Clerk test-mode addresses only (name+clerk_test@domain; code 424242).
// YOKE_E2E_TEAM=<team name> (app): when the page asks a person in several teams which one, pick it.
// YOKE_RELAY defaults to staging; production is refused. CHROME overrides the browser binary.
// CLERK_SECRET_KEY (the development instance's sk_test_ key; pass it through `op run`, never on
// the command line) turns on Clerk Testing Tokens, which let automated Chrome past Clerk's bot
// check. Without it, a sign-up from headless Chrome may be refused as suspicious.
// YOKE_TOKEN_OUT=<new file> (app and join): on a pass, save {"org", "token", "exp"} there, readable
// only by you, for relay/scripts/smoke.mjs (YOKE_ORG, YOKE_HOST_TOKEN, YOKE_GUEST_TOKEN). The token is
// never printed; the path is checked before the browser starts, the file must not exist yet, and
// you delete it when done. Access tokens are short-lived: run the smoke before "exp".
// app and join answer the callback as auth.rs does, with a 303 to the relay's /signed-in, and check
// that the browser lands there on its own.
// Exit: 0 pass, 1 error, 2 no callback, 3 token refused, 4 signed in without an organization,
// 5 probe did not reach the Yoke page, 6 the browser did not land on the relay's /signed-in page.
import http from "node:http";
import { accessSync, constants, lstatSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

/** Must match SCOPES in src-tauri/src/auth.rs (the test checks). */
export const SCOPES = "openid profile email offline_access user:org:read";
export const TEST_CODE = "424242";

/** The authorize URL exactly as auth.rs builds it. */
export function authorizeUrl(issuer, client, redirect, challenge, state) {
  const enc = encodeURIComponent;
  return `${issuer}/oauth/authorize?response_type=code&client_id=${enc(client)}&redirect_uri=${enc(redirect)}&scope=${enc(SCOPES)}&code_challenge=${challenge}&code_challenge_method=S256&state=${state}`;
}

/** Where the browser starts, as auth.rs sign_in_page: the relay's page for a sharing sign-in. */
export function signInStart(mode, relay, authorize) {
  return mode === "join" ? authorize : `${relay.replace(/\/$/, "")}/sign-in?resume=${encodeURIComponent(authorize)}`;
}

/** Where auth.rs signed_in_page sends the browser once the callback has its code. */
export function signedInPage(relay) {
  return `${relay.replace(/\/$/, "")}/signed-in`;
}

/** What relay/src/sign-in.ts shows there (the test checks). */
export const SIGNED_IN_TEXT = "Signed in. Back to Yoke.";

/** The loopback's answer to a callback with a code, as auth.rs writes it: 303 to the signed-in page. */
export function callbackAnswer(relay) {
  return { status: 303, headers: { location: signedInPage(relay), "content-length": "0", connection: "close" } };
}

/** Whether the browser itself ended on the relay's signed-in page, showing its text. A page fetched by
 *  something else and shown under another address doesn't count. */
export function landingVerdict({ url, relay, text }) {
  const want = signedInPage(relay);
  if (url !== want) return { pass: false, why: `ended on ${url}, not ${want}` };
  if (!(text ?? "").includes(SIGNED_IN_TEXT)) return { pass: false, why: `the page doesn't say "${SIGNED_IN_TEXT}"` };
  return { pass: true, why: `landed on ${want}` };
}

/** Only a staging or local relay, a Clerk development instance and, unless it only probes, a test-mode address. */
export function checkTarget({ relay, issuer, email }, mode) {
  const r = new URL(relay);
  if (!(r.origin === "https://relay-staging.yoke.is" || (r.protocol === "http:" && r.hostname === "127.0.0.1")))
    throw new Error(`refusing relay ${r.origin}: staging or 127.0.0.1 only`);
  if (!/^https:\/\/[a-z0-9-]+\.clerk\.accounts\.dev$/.test(issuer ?? ""))
    throw new Error("YOKE_CLERK_ISSUER must be a Clerk development instance (https://<name>.clerk.accounts.dev)");
  if (mode !== "probe" && !/^[^@\s]+\+clerk_test[^@\s]*@[^@\s]+$/.test(email ?? ""))
    throw new Error("use a Clerk test-mode address (name+clerk_test@domain)");
}

/** How to send a Frontend API request with a Testing Token: as is, redirects included, so the browser
 *  follows Clerk's redirect to the loopback and on to the relay itself. */
export function testingFetch(url, token) {
  return { url: withTestingToken(url, token), maxRedirects: 0 };
}

/** A Frontend API request URL carrying a Clerk Testing Token. */
export function withTestingToken(url, token) {
  const u = new URL(url);
  u.searchParams.set("__clerk_testing_token", token);
  return u.href;
}

/** A Frontend API answer with Clerk's bot check waived, as @clerk/testing does; other text as is. */
export function waiveCaptcha(body) {
  let json;
  try { json = JSON.parse(body); } catch { return body; }
  let changed = false;
  for (const k of ["response", "client"])
    if (json?.[k]?.captcha_bypass === false) { json[k].captcha_bypass = true; changed = true; }
  return changed ? JSON.stringify(json) : body;
}

/** Only a development instance's secret key may mint testing tokens here. */
export function checkSecret(key) {
  if (!/^sk_test_/.test(key ?? "")) throw new Error("CLERK_SECRET_KEY must be a development instance key (sk_test_...)");
}

/** Must match the clerk-js@N the relay's sign-in page loads (the test checks). */
export const CLERK_JS_MAJOR = 6;

/** Whether a probe ended on the relay's own sign-in page, titled for Yoke, with the Clerk JS major
 *  relay/src/sign-in.ts loads. */
export function probeVerdict({ url, relay, title, clerk }) {
  let u;
  try { u = new URL(url); } catch { return { pass: false, why: "unreadable final URL" }; }
  if (u.origin !== new URL(relay).origin || u.pathname !== "/sign-in") return { pass: false, why: `ended on ${u.origin}${u.pathname}, not the relay's /sign-in` };
  if (!/Yoke/.test(title ?? "")) return { pass: false, why: `page title "${title}" is not Yoke's` };
  if (Number(String(clerk ?? "").split(".")[0]) !== CLERK_JS_MAJOR) return { pass: false, why: `clerk-js ${clerk ?? "never loaded"}, expected ${CLERK_JS_MAJOR}.x` };
  return { pass: true, why: `Yoke sign-in page with clerk-js ${clerk}` };
}

/** The JWT's claims, or null for an opaque or unreadable token. */
export function claims(token) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try { return JSON.parse(Buffer.from(parts[1], "base64url").toString()); } catch { return null; }
}

/** What src/signin.ts decides for a sign-in that requires an organization. */
export function verdict(c) {
  return c?.org_id
    ? { pass: true, why: "signed in with an organization" }
    : { pass: false, why: "no org_id: the app would show 'Project access is not ready yet'" };
}

/** Refuse an output path that saveToken would refuse, before any sign-in work is spent on it. */
export function checkTokenOut(path) {
  let exists = true;
  try { lstatSync(path); } catch (e) { if (e?.code === "ENOENT" || e?.code === "ENOTDIR") exists = false; else throw e; }
  if (exists) throw new Error(`${path} already exists: delete it first`);
  try {
    if (!statSync(dirname(path)).isDirectory()) throw new Error("not a folder");
    accessSync(dirname(path), constants.W_OK | constants.X_OK);
  } catch { throw new Error(`cannot create ${path}: its folder is missing or not writable`); }
}

/** Write {org, token, exp} to a file that must not exist yet ("wx" never follows a link), mode 0600. */
export function saveToken(path, { org, token, exp }) {
  try {
    writeFileSync(path, JSON.stringify({ org, token, exp }) + "\n", { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (e?.code === "EEXIST") throw new Error(`${path} already exists: delete it first`);
    throw e;
  }
}

const b64 = (b) => b.toString("base64url");
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const short = (href, base) => {
  try { const u = new URL(href, base); return `${u.origin}${u.pathname}`; } catch { return "(unreadable url)"; }
};
const getJson = async (url, init) => {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
  const text = await r.text();
  try { return JSON.parse(text); } catch { return { error: `HTTP ${r.status}`, error_description: "non-JSON answer" }; }
};

/** Send every Frontend API call of `ctx` with a Clerk Testing Token, and waive the bot check in
 *  the answers, as @clerk/testing does. */
export async function useTestingTokens(ctx, issuer, secret) {
  checkSecret(secret);
  // Testing tokens are short-lived: mint one, and a fresh one when it is within 20 s of expiring.
  let t = null, minting = null;
  const mint = async () => {
    const next = await getJson("https://api.clerk.com/v1/testing_tokens", { method: "POST", headers: { authorization: `Bearer ${secret}` } });
    if (!next.token) throw new Error(`testing token refused: ${next.errors?.[0]?.code ?? next.error ?? "no token"}`);
    const now = Date.now() / 1000;
    // A missing expiry counts as a minute; single-flight minting keeps skew from minting per request.
    t = { token: next.token, expires_at: Number.isFinite(next.expires_at) ? next.expires_at : now + 60 };
    log("TESTING TOKEN minted");
    return t.token;
  };
  const token = async () => {
    if (t && Date.now() / 1000 < t.expires_at - 20) return t.token;
    return (minting ??= mint().finally(() => (minting = null)));
  };
  const redact = (e) => String(e?.message ?? e).split("\n")[0].replace(/__clerk_testing_token=[^&\s]*/g, "__clerk_testing_token=…").slice(0, 120);
  await token();
  // Every Frontend API call carries the token, and the bot check is waived in the answers.
  await ctx.route(`${issuer}/v1/**`, async (route) => {
    let tok, res;
    try { tok = await token(); } catch (e) {
      // Nothing was sent: let the request go as the page made it.
      log("TESTING TOKEN not added:", redact(e));
      return void (await route.continue().catch(() => {}));
    }
    // A page load goes on with the token, and the browser follows its redirects itself: WebKit
    // can't fulfill a redirect, and a page needs no captcha waiver.
    if (route.request().isNavigationRequest())
      return void (await route.continue({ url: withTestingToken(route.request().url(), tok) }).catch(() => {}));
    try { res = await route.fetch(testingFetch(route.request().url(), tok)); } catch (e) {
      // It may have reached Clerk: fail it rather than send it twice.
      log("TESTING TOKEN request failed:", redact(e));
      return void (await route.abort().catch(() => {}));
    }
    // Sent once already: never resend; answer with Clerk's response, rewritten if possible.
    try {
      const json = /json/.test(res.headers()["content-type"] ?? "");
      await route.fulfill(json ? { response: res, body: waiveCaptcha(await res.text()) } : { response: res });
    } catch (e) {
      log("TESTING TOKEN rewrite failed:", redact(e));
      await route.fulfill({ response: res }).catch((e2) => log("TESTING TOKEN answer lost:", redact(e2)));
    }
  });
}

/** Fill in the relay's hosted page as a person would (email, code, names, team, Continue as, consent)
 *  until `finished()` or two minutes pass. `team` names the team to pick when the page asks; without
 *  it the page's own choice stays. Gives the steps it took. */
export async function driveHostedPage(page, { relay, email, shot, team }, finished) {
  // Act once per form step: resubmitting gets the instance to answer 429.
  const done = new Set();
  const waited = new Set();
  const deadline = Date.now() + 120000;
  let last = "";
  const alert = async () => (await page.locator('[role="alert"]').first().innerText().catch(() => "")).trim();
  while (!finished() && Date.now() < deadline) {
    await page.waitForTimeout(1500);
    const u = new URL(page.url());
    const text = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
    const key = `${short(u.href)}|${text.slice(0, 60)}`;
    if (key !== last) { last = key; log("PAGE", short(u.href), "::", text.slice(0, 160)); await shot(u.hostname.split(".")[0] + u.pathname.replace(/\//g, "_")); }
    if (u.origin === new URL(relay).origin) try {
      let btn = page.locator('form button[type="submit"]').first();
      if (!(await btn.count())) btn = page.locator('button[type="submit"]').first();
      if (!(await btn.count())) { if (!done.has("nobutton")) { done.add("nobutton"); log("WAIT no submit button on", short(u.href)); } continue; }
      if (await btn.isDisabled({ timeout: 1000 })) {
        // A disabled button under an error is the page giving up, not the page working.
        const said = await alert();
        if (said) { log("STUCK", said); break; }
        continue;
      }
      const step = async (name, fill) => {
        // A step still on screen after its submit is stuck only under an error: with none, the
        // page is still answering (WebKit can take seconds), so poll on until the deadline.
        if (done.has(name)) {
          const said = await alert();
          if (said) { log("STUCK", name, "::", said); return "stop"; }
          if (!waited.has(name)) { waited.add(name); log("WAIT", name, "still on screen, no error"); }
          return "wait";
        }
        await fill(); await btn.click({ timeout: 5000 }); done.add(name); log("ACT", name); return "acted";
      };
      let r = null;
      if (await page.locator('input[name="email"]').count()) r = await step("email", () => page.locator('input[name="email"]').fill(email));
      else if (await page.locator('input[name="code"]').count()) r = await step("code", () => page.locator('input[name="code"]').fill(TEST_CODE));
      else if (await page.locator('input[name="first_name"]').count())
        r = await step("names", async () => { await page.locator('input[name="first_name"]').fill("QA"); await page.locator('input[name="last_name"]').fill("Tester").catch(() => {}); });
      else if (await page.locator('input[name="team"]').count())
        r = await step("team", async () => { if (team) await page.getByLabel(team, { exact: true }).check(); });
      else if (/Continue as/.test(text)) r = await step("continue", async () => {});
      if (r === "stop") break;
      continue;
    } catch (e) {
      // The page re-rendered under us (navigation between steps): poll again.
      if (page.isClosed()) throw e;
      log("RETRY", String(e?.message ?? e).split("\n")[0].slice(0, 120));
      continue;
    }
    const allow = page.getByRole("button", { name: /^(Allow|Authorize|Continue)$/i });
    if (/\.accounts\.dev$/.test(u.hostname) && (await allow.count()) && !done.has("consent")) {
      done.add("consent"); log("ACT consent:", await allow.first().innerText()); await allow.first().click();
    }
  }
  return done;
}

async function main([mode, ...rest]) {
  const [email, profile, prefix] = mode === "probe" ? [undefined, ...rest] : rest;
  if (!["app", "join", "orgless", "probe"].includes(mode) || !profile || !prefix) {
    console.error("usage: node scripts/clerk-sign-in-e2e.mjs app|join|orgless <email> <profileDir> <shotPrefix>\n       node scripts/clerk-sign-in-e2e.mjs probe <profileDir> <shotPrefix>");
    return 64;
  }
  const issuer = (process.env.YOKE_CLERK_ISSUER ?? "").replace(/\/$/, "");
  const client = process.env.YOKE_CLERK_CLIENT_ID ?? "";
  const relay = process.env.YOKE_RELAY ?? "https://relay-staging.yoke.is";
  checkTarget({ relay, issuer, email }, mode);
  if (!client) throw new Error("set YOKE_CLERK_CLIENT_ID");
  const tokenOut = process.env.YOKE_TOKEN_OUT;
  if (tokenOut && mode !== "app" && mode !== "join") throw new Error(`YOKE_TOKEN_OUT is for app and join runs, not ${mode}`);
  if (tokenOut) checkTokenOut(tokenOut);

  const { chromium } = await import("playwright-core");
  const ctx = await chromium.launchPersistentContext(profile, {
    headless: true,
    executablePath: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    viewport: { width: 1000, height: 800 },
  });
  let server = null;
  try {
    const secret = process.env.CLERK_SECRET_KEY;
    if (secret) await useTestingTokens(ctx, issuer, secret);
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    const origins = new Set();
    page.on("framenavigated", (f) => {
      if (f !== page.mainFrame()) return;
      try {
        const u = new URL(f.url());
        origins.add(u.origin);
        const next = u.searchParams.get("redirect_url") ?? u.searchParams.get("resume");
        log("NAV", short(u.href), next ? `-> ${short(next, u.href)}` : "");
      } catch {}
    });
    page.on("console", (m) => m.type() === "error" && log("CONSOLE", m.text().slice(0, 160)));
    let n = 0;
    const shot = async (what) => {
      const p = `${prefix}-${String(++n).padStart(2, "0")}-${what}.png`;
      await page.screenshot({ path: p, fullPage: true }).catch(() => {});
      log("SHOT", p);
    };

    if (mode === "orgless") {
      await page.goto(`${relay}/sign-in`);
      await page.waitForFunction(() => window.Clerk?.loaded, null, { timeout: 30000 });
      const r = await page.evaluate(async ([email, code]) => {
        const c = window.Clerk;
        try {
          const su = await c.client.signUp.create({ emailAddress: email });
          await su.prepareEmailAddressVerification({ strategy: "email_code" });
          let res = await su.attemptEmailAddressVerification({ code });
          if (res.status !== "complete") res = await res.update({ firstName: "Orgless", lastName: "Tester" });
          if (res.status !== "complete" || !res.createdSessionId) return { errors: [`sign_up_${res.status}`] };
          await c.setActive({ session: res.createdSessionId });
          const m = await c.user.getOrganizationMemberships();
          return { user: c.user.id, orgs: m.data.length, ...(m.data.length ? { errors: ["org_present"] } : {}) };
        } catch (e) {
          return { errors: (e.errors ?? []).map((x) => x.code), message: e.message };
        }
      }, [email, TEST_CODE]);
      log("ORGLESS", JSON.stringify(r));
      await page.reload();
      await page.waitForTimeout(3000);
      await shot("relay-signed-in");
      log("RESULT", r.errors ? `FAIL ${[...r.errors, r.message].filter(Boolean).join(", ") || "sign-up failed"}` : "PASS signed in with no organization");
      return r.errors ? 1 : 0;
    }

    if (mode === "probe") {
      // A port nothing listens on: the probe never gets as far as the callback.
      const url = authorizeUrl(issuer, client, "http://127.0.0.1:9/callback", b64(crypto.randomBytes(32)), b64(crypto.randomBytes(16)));
      await page.goto(url).catch((e) => log("goto:", e.message));
      // Read the page only once the browser has settled on the relay; one that never gets there fails.
      await page.waitForURL((u) => u.origin === new URL(relay).origin, { timeout: 30000 }).catch(() => {});
      await page.waitForFunction(() => window.Clerk?.loaded, null, { timeout: 30000 }).catch(() => {});
      const seen = { url: page.url(), relay, title: await page.title().catch(() => ""), clerk: await page.evaluate(() => window.Clerk?.version).catch(() => undefined) };
      await shot("probe");
      const v = probeVerdict(seen);
      log(v.pass ? "RESULT PASS" : "RESULT FAIL", v.why);
      return v.pass ? 0 : 5;
    }

    // mode app: the loopback listener and authorize URL of auth.rs
    const verifier = b64(crypto.randomBytes(32)), state = b64(crypto.randomBytes(16));
    const challenge = b64(crypto.createHash("sha256").update(verifier).digest());
    let callback = null; // the first callback with the right state: { code } or { error }
    server = http.createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      if (u.pathname !== "/callback") return void res.writeHead(404).end();
      if (u.searchParams.get("state") !== state) { log("CALLBACK wrong state (ignored)"); return void res.writeHead(400).end("wrong state"); }
      if (!callback) {
        const code = u.searchParams.get("code");
        callback = code ? { code } : { error: `${u.searchParams.get("error") ?? "missing code"} ${u.searchParams.get("error_description") ?? ""}`.trim() };
        log("CALLBACK", code ? "code received" : `error=${callback.error}`);
      }
      if (u.searchParams.get("code")) {
        const a = callbackAnswer(relay);
        return void res.writeHead(a.status, a.headers).end();
      }
      res.writeHead(400, { "content-type": "text/html" }).end("<h1>Sign-in didn't finish.</h1>");
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const redirect = `http://127.0.0.1:${server.address().port}/callback`;
    log("AUTHORIZE", `${issuer}/oauth/authorize (redirect_uri ${redirect})`);
    await page.goto(signInStart(mode, relay, authorizeUrl(issuer, client, redirect, challenge, state))).catch((e) => log("goto:", e.message));

    await driveHostedPage(page, { relay, email, shot, team: process.env.YOKE_E2E_TEAM }, () => !!callback);
    // After the callback the browser goes on to the relay's signed-in page, as it does for the app.
    if (callback?.code) await page.waitForURL(signedInPage(relay), { timeout: 30000 }).catch(() => {});
    await shot("final");
    log("ORIGINS", JSON.stringify([...origins]));
    if (!callback?.code) {
      log("RESULT FAIL", callback ? `callback error: ${callback.error}` : `no callback; final page ${short(page.url())}`);
      return 2;
    }
    const landed = landingVerdict({ url: page.url(), relay, text: await page.locator("body").innerText().catch(() => "") });
    log(landed.pass ? "LANDED" : "RESULT FAIL", landed.why);
    if (!landed.pass) return 6;

    const tok = await getJson(`${issuer}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: callback.code, redirect_uri: redirect, client_id: client, code_verifier: verifier }),
    });
    if (!tok.access_token) { log("RESULT FAIL token:", tok.error, tok.error_description ?? ""); return 3; }
    const c = claims(tok.access_token);
    const info = await getJson(`${issuer}/oauth/userinfo`, { headers: { authorization: `Bearer ${tok.access_token}` } });
    log("PERSON", JSON.stringify({ sub: info.sub, email: info.email, org_id: c?.org_id ?? null, granted_orgs: c?.granted_orgs?.map((o) => o.id) ?? null }));
    const v = verdict(c);
    log(v.pass ? "RESULT PASS" : "RESULT FAIL", v.why);
    if (v.pass && tokenOut) {
      saveToken(tokenOut, { org: c.org_id, token: tok.access_token, exp: c.exp ?? null });
      log("TOKEN saved to", tokenOut);
    }
    return v.pass ? 0 : 4;
  } finally {
    server?.close();
    await ctx.close().catch(() => {});
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(e.message); process.exit(1); });
}
