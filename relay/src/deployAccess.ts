import { verifyToken, verifyPreviewSession } from "./clerk";
import type { Env } from "./index";
import { signInPage } from "./sign-in";

export type DeployAccess = "public" | "permissioned";
export const GRANT_MS = 5 * 60 * 1000;
export const accessHash = async (value: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))), b => b.toString(16).padStart(2, "0")).join("");

/** The hosting Worker uses this route too: an opaque grant is scoped by the meter's identity,
 * never by a user or room supplied by the page. No Clerk credentials reach hosted content. */
export async function previewAccess(request: Request, env: Env, name: string, grant: boolean): Promise<Response> {
  const reply = (body: unknown, status: number) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  if (!/^ydp-[0-9a-f]{20}$/.test(name)) return reply({ error: "not_found" }, 404);
  if (request.method !== (grant ? "POST" : "GET")) return reply({ error: "method_not_allowed" }, 405);
  const meter = env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(name));
  try {
    if (!grant) {
      const token = request.headers.get("x-yoke-preview-grant") ?? "";
      return await meter.checkAccess(token) ? reply({ ok: true }, 200) : reply({ error: "sign_in_required" }, 403);
    }
    const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
    const person = await verifyToken(bearer, env) ?? (env.DEPLOY_LOGIN_ORIGIN ? await verifyPreviewSession(bearer, env, env.DEPLOY_LOGIN_ORIGIN) : null);
    if (!person) return reply({ error: "unauthorized" }, 401);
    if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `preview-grant:${person.user}` })).success) return reply({ error: "rate_limited" }, 429);
    const token = await meter.issueGrant(person.user);
    return token ? reply({ token, url: await meter.previewUrl(), expires_in: GRANT_MS / 1000 }, 200) : reply({ error: "not_member" }, 403);
  } catch {
    return reply({ error: "access_unavailable" }, 503);
  }
}

/** Sign-in stays on the relay's origin; hosted content receives only its own short-lived grant. */
export function previewLogin(env: Env, name: string, open: boolean): Response {
  const origin = env.DEPLOY_LOGIN_ORIGIN;
  if (!origin) return new Response("Preview sign-in is unavailable.", { status: 503 });
  if (!open) return signInPage(env, `${origin}/preview-open/${name}`);
  const page = signInPage(env);
  if (page.status !== 200) return page;
  const issuer = new URL(env.CLERK_ISSUER!).origin;
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
  const config = JSON.stringify({ name, origin, issuer, publishable: env.CLERK_PUBLISHABLE_KEY }).replace(/</g, "\\u003c");
  const html = `<!doctype html><meta charset="utf-8"><title>Open preview</title><p role="status">Opening your preview…</p><script nonce="${nonce}" defer crossorigin="anonymous" data-clerk-publishable-key="${env.CLERK_PUBLISHABLE_KEY}" src="${issuer}/npm/@clerk/clerk-js@6/dist/clerk.browser.js"></script><script nonce="${nonce}">window.addEventListener('load', async () => { const c=${config}; try { await window.Clerk.load(); if(!window.Clerk.session) { const key='yoke-preview-login:'+c.name; if(sessionStorage.getItem(key)) throw Error(); sessionStorage.setItem(key,'1'); location.replace(c.origin+'/preview/'+c.name); return; } sessionStorage.removeItem('yoke-preview-login:'+c.name); const token=await window.Clerk.session.getToken(); const r=await fetch('/api/preview-grants/'+c.name,{method:'POST',headers:{authorization:'Bearer '+token}}); if(!r.ok) throw Error(); const grant=await r.json(); const u=new URL(grant.url); if(u.protocol!=='https:') throw Error(); u.pathname='/__yoke/access'; u.search='';u.hash='';u.searchParams.set('grant',grant.token); location.replace(u.href); } catch { document.querySelector('[role=status]').textContent='This preview is unavailable, or you are not a current project member.'; } });</script>`;
  const headers = new Headers(page.headers);
  headers.set("content-security-policy", page.headers.get("content-security-policy")!.replace(/'nonce-[^']+'/g, `'nonce-${nonce}'`));
  return new Response(html, { headers });
}

/** Runs ahead of every asset, including cache hits and non-HTML responses. */
export const PREVIEW_ACCESS_WORKER = `
const COOKIE = "__Host-yoke-preview";
async function permitted(env, token) {
  const headers = token ? { "x-yoke-preview-grant": token } : {};
  try { return (await env.YOKE_ACCESS.fetch("https://relay.internal/api/preview-access/" + env.YOKE_PREVIEW, { headers })).status === 200; }
  catch { return false; }
}
async function guard(request, env) {
  const url = new URL(request.url);
  if (url.pathname === "/__yoke/access") {
    const token = url.searchParams.get("grant") || "";
    if (!/^[a-f0-9]{64}\\.[a-f0-9]{64}$/.test(token) || !(await permitted(env, token))) return new Response("Sign in to Yoke to open this preview.", { status: 403, headers: { "cache-control": "no-store" } });
    return new Response(null, { status: 303, headers: { location: "/", "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": COOKIE + "=" + token + "; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=300" } });
  }
  const token = (request.headers.get("cookie") || "").split(";").map(s => s.trim()).find(s => s.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1) || "";
  if (!(await permitted(env, token))) return new Response('<!doctype html><title>Permissioned preview</title><p>This preview is for signed-in project members.</p><a href="' + env.YOKE_LOGIN_ORIGIN + '/preview/' + env.YOKE_PREVIEW + '">Sign in to open</a>', { status: 403, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex", "referrer-policy": "no-referrer" } });
  return null;
}
`;
