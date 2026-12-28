// Live check of the web app's sign-in (src/web/auth.ts) against a staging relay and a Clerk
// development instance, in a headless browser. It serves auth.ts on a loopback origin with the web
// app's production headers (CSP, COOP same-origin, no referrer), so the whole redirect chain runs
// as it will on app.yoke.is: authorize, the relay's hosted page, resume, the callback. Then it
// records what Clerk does with refresh tokens. Token values stay in the page and are never printed.
//
//   node scripts/web-sign-in-e2e.mjs <chromium|webkit|firefox> <email> <shotPrefix>
//
// CLERK_SECRET_KEY, read from the environment: the Clerk development instance's sk_test_ key, which
// turns on Testing Tokens. Set it in the environment, never on the command line.
// YOKE_CLERK_ISSUER, YOKE_CLERK_CLIENT_ID and YOKE_RELAY as for clerk-sign-in-e2e.mjs (staging only).
// Exit: 0 pass, 1 error, 2 a step failed.
import http from "node:http";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { checkTarget, driveHostedPage, useTestingTokens } from "./clerk-sign-in-e2e.mjs";

/** The web app's production headers (spec §5), for a page whose only other origins are Clerk and the relay. */
export function webHeaders(issuer, relay) {
  return {
    "content-security-policy": `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ${new URL(relay).origin} ${issuer}; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    "cross-origin-opener-policy": "same-origin",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  };
}

/** In-page glue: the app's sign-in, its state on <body>, and raw OAuth calls for the probe. */
const glue = (cfg) => `import { browserEnv, createWebAuth } from "/auth.js";
const cfg = ${JSON.stringify(cfg)};
const auth = createWebAuth({ ...cfg, redirect: location.origin + "/callback" }, browserEnv());
const mark = (s) => { document.body.dataset.state = s; document.body.textContent = s; };
auth.onSignedOut(() => mark("signed-out"));
const KEY = "yoke.refresh";
const token = async (form) => {
  const r = await fetch(cfg.issuer + "/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: cfg.clientId, ...form }) });
  const b = await r.json().catch(() => ({}));
  return { ok: r.ok, error: b.error ?? null, rt: b.refresh_token ?? null };
};
const refresh = (rt) => token({ grant_type: "refresh_token", refresh_token: rt });
window.yoke = {
  auth,
  async lifetime() { const c = JSON.parse(atob((await auth.getAccessToken()).split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); return c.exp - c.iat; },
  async refreshOk() { const r = await refresh(sessionStorage.getItem(KEY)); if (r.rt) sessionStorage.setItem(KEY, r.rt); return { ok: r.ok, error: r.error }; },
  async revoke() { const r = await fetch(cfg.issuer + "/oauth/token/revoke", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: cfg.clientId, token: sessionStorage.getItem(KEY), token_type_hint: "refresh_token" }) }); return r.status; },
  async rotation() {
    const rt0 = sessionStorage.getItem(KEY);
    const first = await refresh(rt0);
    const rotated = !!first.rt && first.rt !== rt0;
    const reuse = await refresh(rt0);
    const after = rotated ? await refresh(first.rt) : null;
    const newest = after?.ok ? after.rt ?? first.rt : reuse.ok ? reuse.rt ?? rt0 : null;
    newest ? sessionStorage.setItem(KEY, newest) : sessionStorage.removeItem(KEY);
    return { rotated, oldTokenReusable: reuse.ok, reuseError: reuse.error, newTokenAfterReuse: after && (after.ok ? "works" : after.error) };
  },
  session() { return JSON.stringify(Object.fromEntries(Object.entries(sessionStorage))); },
  adopt(s) { for (const [k, v] of Object.entries(JSON.parse(s))) sessionStorage.setItem(k, v); },
};
if (location.pathname === "/callback")
  auth.finishSignIn(new URL(location.href)).then(() => { history.replaceState(null, "", "/"); mark("signed-in"); }, (e) => mark("error:" + e.kind + ":" + e.message));
else if (location.search === "?go") auth.beginSignIn();
else auth.answer("auth_person").then((p) => mark(p ? "signed-in" : "signed-out"), (e) => mark("error:" + e.kind));
`;

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function main([browser, email, prefix]) {
  if (!["chromium", "webkit", "firefox"].includes(browser) || !email || !prefix) {
    console.error("usage: node scripts/web-sign-in-e2e.mjs chromium|webkit|firefox <email> <shotPrefix>");
    return 64;
  }
  const issuer = (process.env.YOKE_CLERK_ISSUER ?? "").replace(/\/$/, "");
  const clientId = process.env.YOKE_CLERK_CLIENT_ID ?? "";
  const relay = process.env.YOKE_RELAY ?? "https://relay-staging.yoke.is";
  checkTarget({ relay, issuer, email }, "web");
  if (!clientId) throw new Error("set YOKE_CLERK_CLIENT_ID");

  const { transformWithEsbuild } = await import("vite");
  const auth = (await transformWithEsbuild(readFileSync(new URL("../src/web/auth.ts", import.meta.url), "utf8"), "auth.ts", { format: "esm" })).code;
  const files = { "/auth.js": auth, "/glue.js": glue({ issuer, clientId, relay }) };
  const page = '<!doctype html><meta charset="utf-8"><title>Yoke web sign-in check</title><body data-state="loading"><script type="module" src="/glue.js"></script>';
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    const js = files[path];
    if (!js && path !== "/" && path !== "/callback") return void res.writeHead(404).end();
    res.writeHead(200, { ...webHeaders(issuer, relay), "content-type": js ? "text/javascript" : "text/html; charset=utf-8" }).end(js ?? page);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const pw = await import("playwright-core");
  const b = await pw[browser].launch({ headless: true });
  const failures = [];
  const check = (ok, what) => { log(ok ? "PASS" : "FAIL", what); if (!ok) failures.push(what); };
  try {
    const ctx = await b.newContext({ viewport: { width: 1000, height: 800 } });
    if (process.env.CLERK_SECRET_KEY) await useTestingTokens(ctx, issuer, process.env.CLERK_SECRET_KEY);
    const violations = [];
    let n = 0;
    const state = (p) => p.locator("body").getAttribute("data-state").catch(() => null);
    /** A new tab signs in through the hosted page; gives the steps it took there. */
    const signIn = async (name) => {
      const p = await ctx.newPage();
      p.on("console", (m) => /Content Security Policy|Refused to/.test(m.text()) && new URL(p.url()).origin === origin && violations.push(m.text().slice(0, 160)));
      const shot = async (what) => { await p.screenshot({ path: `${prefix}-${browser}-${String(++n).padStart(2, "0")}-${name}-${what}.png` }).catch(() => {}); };
      await p.goto(`${origin}/?go`);
      const steps = await driveHostedPage(p, { relay, email, shot }, () => p.url().startsWith(origin + "/") && !p.url().includes("?go"));
      await p.waitForFunction(() => document.body?.dataset.state && document.body.dataset.state !== "loading", null, { timeout: 30000 }).catch(() => {});
      await shot("done");
      const s = await state(p);
      check(s === "signed-in", `${name}: the chain ends signed in with state intact (${s})`);
      return { p, steps };
    };

    const a = await signIn("tab-a");
    const who = await a.p.evaluate(() => window.yoke.auth.answer("auth_person"));
    check(!!who?.user_id && !!(who.name || who.email), `auth_person names the person (${who?.name ? "name" : who?.email ? "email only: this test user has no name" : "nothing"})`);
    log("ACCESS TOKEN LIFETIME s", await a.p.evaluate(() => window.yoke.lifetime()));

    const t2 = await signIn("tab-b");
    check(t2.steps.has("continue") || !t2.steps.has("email"), `a fresh tab signs in without typing the email again (steps: ${[...t2.steps].join(",")})`);
    await t2.p.evaluate(() => window.yoke.auth.answer("auth_sign_out"));
    await a.p.waitForFunction(() => document.body.dataset.state === "signed-out", null, { timeout: 2000 }).catch(() => {});
    check((await state(a.p)) === "signed-out", "signing out in one tab signs the other out at once");

    const c = await signIn("tab-c");
    await c.p.reload();
    await c.p.waitForFunction(() => document.body.dataset.state !== "loading", null, { timeout: 15000 }).catch(() => {});
    check((await state(c.p)) === "signed-in", "a reloaded tab stays signed in");
    const d = await signIn("tab-d");
    check((await state(c.p)) === "signed-in", "a second tab signing in leaves the first signed in");

    log("REVOKE status", await c.p.evaluate(() => window.yoke.revoke()));
    log("REVOKE SCOPE other grant after revoking one:", JSON.stringify(await d.p.evaluate(() => window.yoke.refreshOk())));
    const rot = await d.p.evaluate(() => window.yoke.rotation());
    log("ROTATION", JSON.stringify(rot));

    // A duplicated tab: E starts from a copy of D's sessionStorage, then both refresh. With rotation,
    // one refresh token outlives the other, so one tab stays signed in and the other ends on the sign-in.
    const e = await ctx.newPage();
    await e.goto(`${origin}/`);
    await e.evaluate((s) => window.yoke.adopt(s), await d.p.evaluate(() => window.yoke.session()));
    await d.p.evaluate(() => window.yoke.refreshOk());
    for (const p of [e, d.p]) {
      await p.reload();
      await p.waitForFunction(() => document.body.dataset.state !== "loading", null, { timeout: 15000 }).catch(() => {});
    }
    const dup = [await state(d.p), await state(e)];
    log("DUPLICATED TAB original, copy:", dup.join(", "));
    check(dup.every((x) => x === "signed-in" || x === "signed-out") && (!rot.rotated || dup.includes("signed-out")), "a duplicated tab whose token was rotated leaves no tab stuck, and one on the sign-in");
    check(violations.length === 0, `no CSP violation on the app's origin${violations.length ? `: ${violations[0]}` : ""}`);
  } finally {
    await b.close().catch(() => {});
    server.close();
  }
  log("RESULT", failures.length ? `FAIL ${failures.length}` : "PASS", browser);
  return failures.length ? 2 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(e.message); process.exit(1); });
}
