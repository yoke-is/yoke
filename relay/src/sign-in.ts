import template from "./sign-in.html";
import script from "./sign-in-client.js";
import logo from "../../src/assets/yoke-logo.svg";
import type { ClerkEnv } from "./clerk";

/** Clerk's bot protection; its hosts also serve on ports other than 443. */
const protect = "https://*.protect.clerk.com";

export interface SignInEnv extends ClerkEnv { CLERK_PUBLISHABLE_KEY?: string }

export function authLogo(): Response {
  return new Response(logo, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" } });
}

/** The hosted page gets public configuration only. Clerk owns credentials and verification. */
export function signInPage(env: SignInEnv): Response {
  const { CLERK_ISSUER: issuer, CLERK_AUDIENCE: client, CLERK_PUBLISHABLE_KEY: publishable } = env;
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
  const config = JSON.stringify({ issuer: origin, client, home: "https://yoke.is/" }).replace(/</g, "\\u003c");
  const start = `window.addEventListener('load', async () => { try { await window.Clerk.load(); if (window.Clerk.user) { mountExistingSession(window.Clerk, ${config}); return; } mountEmailPage(window.Clerk, ${config}); document.querySelector('button[type="submit"]').disabled = false; } catch (failure) { settle(); console.warn('Yoke sign-in:', errorCode(failure)); document.querySelector('[role="alert"]').textContent = 'Sign-in is not available right now. Return to Yoke and try again.'; document.querySelector('button[type="submit"]').disabled = true; } });`;
  const scripts = `<script nonce="${nonce}" defer crossorigin="anonymous" data-clerk-publishable-key="${publishable}" src="${origin}/npm/@clerk/clerk-js@6/dist/clerk.browser.js"></script><script nonce="${nonce}" type="module">${script}\n${start}</script>`;
  const html = template.replaceAll("{{NONCE}}", nonce).replace("{{AUTH_SCRIPTS}}", () => scripts);
  return new Response(html, { headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
    "content-security-policy": `default-src 'self'; script-src 'nonce-${nonce}' ${origin} https://challenges.cloudflare.com ${protect}; connect-src 'self' ${origin} ${protect}:*; worker-src 'self' blob:; style-src 'nonce-${nonce}'; img-src 'self' data:; frame-src https://challenges.cloudflare.com ${protect}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  } });
}
