import template from "./sign-in.html";
import script from "./sign-in-client.js";
import logo from "../../src/assets/yoke-logo.svg";
import type { ClerkEnv } from "./clerk";

/** Clerk's bot protection; its hosts also serve on ports other than 443. */
const protect = "https://*.protect.clerk.com";

export interface SignInEnv extends ClerkEnv { CLERK_PUBLISHABLE_KEY?: string; CLERK_ALT_PUBLISHABLE_KEY?: string }

/** Clerk's account portal for an issuer, as `accountPortal` in sign-in-client.js works it out. */
function portal(issuer: URL): string | null {
  const dev = /^([a-z0-9-]+)\.clerk\.accounts\.dev$/.exec(issuer.hostname);
  if (dev) return `https://${dev[1]}.accounts.dev`;
  return issuer.hostname.startsWith("clerk.") ? `https://accounts.${issuer.hostname.slice("clerk.".length)}` : null;
}

/** The second Clerk instance's settings when the authorization being resumed (`resume`, or the
 *  `redirect_url` a development instance adds) is on its issuer or account portal; else the first's. */
function instanceFor(env: SignInEnv, search: string): { issuer?: string; client?: string; mac?: string; web?: string; publishable?: string } {
  const first = { issuer: env.CLERK_ISSUER, client: env.CLERK_AUDIENCE, mac: env.CLERK_MAC_AUDIENCE, web: env.CLERK_WEB_AUDIENCE, publishable: env.CLERK_PUBLISHABLE_KEY };
  if (!env.CLERK_ALT_ISSUER || !env.CLERK_ALT_AUDIENCE || !env.CLERK_ALT_PUBLISHABLE_KEY) return first;
  const query = new URLSearchParams(search);
  try {
    const at = new URL(query.get("resume") ?? query.get("redirect_url") ?? "").origin;
    const alt = new URL(env.CLERK_ALT_ISSUER);
    if (at === alt.origin || at === portal(alt))
      return { issuer: env.CLERK_ALT_ISSUER, client: env.CLERK_ALT_AUDIENCE, mac: env.CLERK_ALT_MAC_AUDIENCE, web: env.CLERK_ALT_WEB_AUDIENCE, publishable: env.CLERK_ALT_PUBLISHABLE_KEY };
  } catch { /* not an address: the first instance's page */ }
  return first;
}

export function authLogo(): Response {
  return new Response(logo, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" } });
}

/** Links a GitHub account to the one signed in here, asking for a sign-in first. `?from=admin` offers the
 *  way back to this host's admin page; nothing else in the address picks where it leads. */
export function connectGithubPage(env: SignInEnv, origin: string, search: string): Response {
  const admin = new URLSearchParams(search).get("from") === "admin";
  return signInPage(env, { home: `${origin}/sign-in/connect-github${admin ? "?from=admin" : ""}`, connect: { back: admin ? `${origin}/admin` : null } });
}

/** The hosted page gets public configuration only. Clerk owns credentials and verification. */
/** `webHome`: `home` is the web app, whose sign-in uses the relay's own client.
 *  `connect`: the page that links a GitHub account (`mountConnectGithub`), served at `home`.
 *  `verify`: the page that verifies an address on an account instead (`mountVerifyEmail`). */
export function signInPage(env: SignInEnv, { home = "https://yoke.is/", search = "", webHome = false, connect, verify = false }: { home?: string; search?: string; webHome?: boolean; connect?: { back: string | null }; verify?: boolean } = {}): Response {
  const { issuer, client, mac, web, publishable } = instanceFor(env, search);
  let origin: string;
  try {
    const url = new URL(issuer ?? "");
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/") throw new Error();
    origin = url.origin;
  } catch { return new Response("Sign-in is not available right now.", { status: 503 }); }
  if (!client || !publishable || !/^pk_(live|test)_[A-Za-z0-9_-]+$/.test(publishable))
    return new Response("Sign-in is not available right now.", { status: 503 });
  try {
    const encoded = publishable.replace(/^pk_(live|test)_/, "").replace(/-/g, "+").replace(/_/g, "/");
    if (atob(encoded) !== new URL(origin).hostname + "$") throw new Error();
  } catch { return new Response("Sign-in is not available right now.", { status: 503 }); }
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
  const config = JSON.stringify({ issuer: origin, client, mac, web, home, ...(webHome ? { homeClient: client } : {}), ...connect }).replace(/</g, "\\u003c");
  const start = verify ? `window.addEventListener('load', async () => { try { await window.Clerk.load(); mountVerifyEmail(window.Clerk, accountParam(location.hash)); } catch (failure) { settle(); console.warn('Yoke verify email:', errorCode(failure)); document.querySelector('[role="alert"]').textContent = 'This page is not available right now. Try again shortly.'; } });` : `window.addEventListener('load', async () => { try { await window.Clerk.load(); if (window.Clerk.user && !backFromGithub()) { ${connect ? "mountConnectGithub" : "mountExistingSession"}(window.Clerk, ${config}); return; } mountEmailPage(window.Clerk, ${config}); document.querySelector('button[type="submit"]').disabled = false; } catch (failure) { settle(); console.warn('Yoke sign-in:', errorCode(failure)); document.querySelector('[role="alert"]').textContent = 'Sign-in is not available right now. Return to Yoke and try again.'; document.querySelector('button[type="submit"]').disabled = true; } });`;
  const scripts = `<script nonce="${nonce}" defer crossorigin="anonymous" data-clerk-publishable-key="${publishable}" src="${origin}/npm/@clerk/clerk-js@6/dist/clerk.browser.js"></script><script nonce="${nonce}" type="module">${script}\n${start}</script>`;
  const page = connect ? template.replaceAll("Sign up or log in", "Connect GitHub").replace("Signing you in…", "One moment…")
    : verify ? template.replaceAll("Sign up or log in", "Verify your email address")
      .replace(/<form>.*?<\/form>/s, "<form></form>").replace(/<a class="switch".*?<\/a>/s, '<a class="switch" href="#" hidden></a>').replace("Signing you in…", "One moment…")
    : template;
  const html = page.replaceAll("{{NONCE}}", nonce).replace("{{AUTH_SCRIPTS}}", () => scripts);
  return new Response(html, { headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
    "content-security-policy": `default-src 'self'; script-src 'nonce-${nonce}' ${origin} https://challenges.cloudflare.com ${protect}; connect-src 'self' ${origin} ${protect}:*; worker-src 'self' blob:; style-src 'nonce-${nonce}'; img-src 'self' data:; frame-src https://challenges.cloudflare.com ${protect}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  } });
}

/** Return to the Mac app after the loopback callback hands it the code. */
export function signedInPage(): Response {
  const app = "yoke://open";
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0; url=${app}">
<title>Signed in to Yoke</title>
<style>
  body { font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif; margin: 0; background: #faf9f6; color: #1d1d1b; }
  main { max-width: 34rem; margin: 20vh auto; padding: 0 1.5rem; display: flex; align-items: flex-start; gap: .75rem; font-size: 1.2rem; }
  img { height: 2rem; width: auto; }
  p { margin: 0; }
  a { display: inline-block; margin-top: .75rem; padding: .5rem .9rem; border-radius: 6px; background: #ffb200; color: #15140f; font-size: 1rem; font-weight: 600; text-decoration: none; }
</style>
</head>
<body>
<main><img src="/auth-logo.svg" alt=""><div><p>Signed in. Back to Yoke.</p><a href="${app}">Open Yoke</a></div></main>
</body>
</html>
`;
  return new Response(html, { headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  } });
}
