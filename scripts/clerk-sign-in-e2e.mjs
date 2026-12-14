// Live sign-in test against a staging relay and a Clerk development instance, in headless Chrome.
// It plays the desktop app's half of sign-in (src-tauri/src/auth.rs): a one-shot loopback
// listener, the authorize URL built as auth.rs builds it, the PKCE code exchange, and the
// org_id check src/signin.ts makes. No Yoke window is opened.
//
//   YOKE_CLERK_ISSUER=https://<instance>.clerk.accounts.dev YOKE_CLERK_CLIENT_ID=<id> \
//     node scripts/clerk-sign-in-e2e.mjs <mode> <email> <profileDir> <shotPrefix>
//
//   app      sign in from the app's authorize URL; drive the hosted page; exchange the code
//   orgless  sign up <email> in the browser through Clerk JS, without an organization, and stay
//            signed in (then run `app` with the same profileDir: the yoke-49zs case)
//
// Use Clerk test-mode addresses only (an email containing +clerk_test; code 424242).
// YOKE_RELAY defaults to staging; production is refused. CHROME overrides the browser binary.
import http from "node:http";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

export const SCOPES = "openid profile email offline_access user:org:read";
export const TEST_CODE = "424242";

/** The authorize URL exactly as auth.rs builds it. */
export function authorizeUrl(issuer, client, redirect, challenge, state) {
  const enc = encodeURIComponent;
  return `${issuer}/oauth/authorize?response_type=code&client_id=${enc(client)}&redirect_uri=${enc(redirect)}&scope=${enc(SCOPES)}&code_challenge=${challenge}&code_challenge_method=S256&state=${state}`;
}

/** Only a staging or local relay, a Clerk development instance and a test-mode address. */
export function checkTarget({ relay, issuer, email }) {
  const r = new URL(relay);
  if (!(r.origin === "https://relay-staging.yoke.is" || (r.protocol === "http:" && r.hostname === "127.0.0.1")))
    throw new Error(`refusing relay ${r.origin}: staging or 127.0.0.1 only`);
  if (!/^https:\/\/[a-z0-9-]+\.clerk\.accounts\.dev$/.test(issuer))
    throw new Error("YOKE_CLERK_ISSUER must be a Clerk development instance (https://<name>.clerk.accounts.dev)");
  if (!/\+clerk_test/.test(email ?? "")) throw new Error("use a Clerk test-mode address (containing +clerk_test)");
}

/** The JWT's claims, or null for an opaque token. */
export function claims(token) {
  const parts = token.split(".");
  return parts.length === 3 ? JSON.parse(Buffer.from(parts[1], "base64url").toString()) : null;
}

const b64 = (b) => b.toString("base64url");
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const short = (href) => { const u = new URL(href); return `${u.origin}${u.pathname}`; };

async function main([mode, email, profile, prefix]) {
  if (!["app", "orgless"].includes(mode) || !profile || !prefix) {
    console.error("usage: node scripts/clerk-sign-in-e2e.mjs app|orgless <email> <profileDir> <shotPrefix>");
    process.exit(64);
  }
  const issuer = (process.env.YOKE_CLERK_ISSUER ?? "").replace(/\/$/, "");
  const client = process.env.YOKE_CLERK_CLIENT_ID ?? "";
  const relay = process.env.YOKE_RELAY ?? "https://relay-staging.yoke.is";
  checkTarget({ relay, issuer, email });
  if (!client) throw new Error("set YOKE_CLERK_CLIENT_ID");

  const { chromium } = await import("playwright-core");
  const ctx = await chromium.launchPersistentContext(profile, {
    headless: true,
    executablePath: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    viewport: { width: 1000, height: 800 },
  });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  const origins = new Set();
  page.on("framenavigated", (f) => {
    if (f !== page.mainFrame()) return;
    const u = new URL(f.url());
    origins.add(u.origin);
    const next = u.searchParams.get("redirect_url") ?? u.searchParams.get("resume");
    log("NAV", short(u.href), next ? `-> ${short(next)}` : "");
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
        await c.setActive({ session: res.createdSessionId });
        const m = await c.user.getOrganizationMemberships();
        return { status: res.status, user: c.user.id, orgs: m.data.length };
      } catch (e) {
        return { errors: (e.errors ?? []).map((x) => x.code), message: e.message };
      }
    }, [email, TEST_CODE]);
    log("ORGLESS", JSON.stringify(r));
    await page.reload();
    await page.waitForTimeout(3000);
    await shot("relay-signed-in");
    await ctx.close();
    process.exit(r.errors ? 1 : 0);
  }

  // mode app: the loopback listener and authorize URL of auth.rs
  const verifier = b64(crypto.randomBytes(32)), state = b64(crypto.randomBytes(16));
  const challenge = b64(crypto.createHash("sha256").update(verifier).digest());
  let code = null;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname !== "/callback") return void res.writeHead(404).end();
    if (u.searchParams.get("state") !== state) return void res.writeHead(400).end("wrong state");
    code = u.searchParams.get("code");
    log("CALLBACK", code ? "code received" : `error=${u.searchParams.get("error")}`);
    res.writeHead(200, { "content-type": "text/html" }).end("<h1>Signed in. Return to Yoke.</h1>");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const redirect = `http://127.0.0.1:${server.address().port}/callback`;
  log("AUTHORIZE", `${issuer}/oauth/authorize (redirect_uri ${redirect})`);
  await page.goto(authorizeUrl(issuer, client, redirect, challenge, state)).catch((e) => log("goto:", e.message));

  // Act once per form step: resubmitting gets the instance to answer 429.
  const done = new Set();
  const deadline = Date.now() + 120000;
  let last = "";
  const alert = async () => (await page.locator('[role="alert"]').innerText().catch(() => "")).trim();
  while (!code && Date.now() < deadline) {
    await page.waitForTimeout(1500);
    const u = new URL(page.url());
    if (u.hostname === "127.0.0.1") break;
    const text = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
    const key = `${short(u.href)}|${text.slice(0, 60)}`;
    if (key !== last) { last = key; log("PAGE", short(u.href), "::", text.slice(0, 160)); await shot(u.hostname.split(".")[0] + u.pathname.replace(/\//g, "_")); }
    if (u.origin === new URL(relay).origin) {
      const btn = page.locator('button[type="submit"]');
      if (await btn.isDisabled().catch(() => true)) {
        // A disabled button under an error is the page giving up, not the page working.
        const said = await alert();
        if (said) { log("STUCK", said); break; }
        continue;
      }
      const step = async (name, fill) => {
        if (done.has(name)) { log("STUCK", name, "::", await alert()); return "stop"; }
        done.add(name); await fill(); log("ACT", name); await btn.click(); return "acted";
      };
      let r = null;
      if (await page.locator('input[name="email"]').count()) r = await step("email", () => page.locator('input[name="email"]').fill(email));
      else if (await page.locator('input[name="code"]').count()) r = await step("code", () => page.locator('input[name="code"]').fill(TEST_CODE));
      else if (await page.locator('input[name="first_name"]').count())
        r = await step("names", async () => { await page.locator('input[name="first_name"]').fill("QA"); await page.locator('input[name="last_name"]').fill("Tester").catch(() => {}); });
      else if (/Continue as/.test(text)) r = await step("continue", async () => {});
      if (r === "stop") break;
      continue;
    }
    const allow = page.getByRole("button", { name: /^(Allow|Authorize|Continue)$/i });
    if (/\.accounts\.dev$/.test(u.hostname) && (await allow.count()) && !done.has("consent")) {
      done.add("consent"); log("ACT consent:", await allow.first().innerText()); await allow.first().click();
    }
  }
  await shot("final");
  log("ORIGINS", JSON.stringify([...origins]));
  server.close();
  if (!code) { log("RESULT FAIL no callback; final page", short(page.url())); await ctx.close(); process.exit(2); }
  await ctx.close();

  const tok = await fetch(`${issuer}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: client, code_verifier: verifier }),
  }).then((r) => r.json());
  if (!tok.access_token) { log("RESULT FAIL token:", tok.error, tok.error_description ?? ""); process.exit(3); }
  const c = claims(tok.access_token);
  const info = await fetch(`${issuer}/oauth/userinfo`, { headers: { authorization: `Bearer ${tok.access_token}` } }).then((r) => r.json());
  log("PERSON", JSON.stringify({ sub: info.sub, email: info.email, org_id: c?.org_id ?? null, granted_orgs: c?.granted_orgs?.map((o) => o.id) ?? null }));
  if (!c?.org_id) { log("RESULT FAIL no org_id: the app would show 'Project access is not ready yet'"); process.exit(4); }
  log("RESULT PASS signed in with an organization");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
}
