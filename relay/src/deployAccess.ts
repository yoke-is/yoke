import { APP_KEY, matchable, MAX_APP_VALUE_BYTES, type AppDataAsk } from "./appData";
import { jsonWithin, MAX_JSON_BYTES, textWithin } from "./body";
import { verifyToken, verifyPreviewSession } from "./clerk";
import { verifyHostingCheck } from "./hostingCheck";
import type { Env } from "./index";
import { signInPage } from "./sign-in";
import { WISH_ID, wishWords, type WishAsk } from "./wishes";
import previewScript from "./preview-open-client.js";

/** `permissioned` is the project's people; `admins` only its owner and Admins (the stored role `owner`). */
export const DEPLOY_ACCESS = ["public", "permissioned", "admins"] as const;
export type DeployAccess = (typeof DEPLOY_ACCESS)[number];
export const GRANT_MS = 5 * 60 * 1000;
export const PREVIEW_SESSION_MS = 8 * 60 * 60 * 1000;
/** How long a link for one person can wait to be used; once used, it lasts until it is removed. */
export const LINK_MS = 7 * 24 * 60 * 60 * 1000;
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
      const asked = new URL(request.url);
      if (asked.searchParams.get("exchange") === "1") {
        const session = await meter.exchangeGrant(token, asked.searchParams.get("state") ?? undefined);
        return session ? reply({ ok: true, session, expires_in: PREVIEW_SESSION_MS / 1000 }, 200) : reply({ error: "sign_in_required" }, 403);
      }
      const counting = asked.hostname !== "relay.internal" && asked.searchParams.get("visitors") === "1";
      const { status, ...target } = await meter.resolveAccess(token, counting).catch(e => {
        if (!counting) throw e;
        // A write can also fail after the meter's code has finished, which resets the object: only
        // the caller can ask again, on a new stub.
        console.error("preview check failed while counting:", e instanceof Error ? e.name : "error");
        return env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(name)).resolveAccess(token);
      });
      return status === 200 ? reply({ ok: true, ...target }, 200) : reply({ error: status === 402 ? "paused" : "sign_in_required" }, status);
    }
    const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
    const person = await verifyToken(bearer, env) ?? (env.DEPLOY_LOGIN_ORIGIN ? await verifyPreviewSession(bearer, env, env.DEPLOY_LOGIN_ORIGIN) : null);
    if (!person) return reply({ error: "unauthorized" }, 401);
    if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `preview-grant:${person.user}` })).success) return reply({ error: "rate_limited" }, 429);
    const read = await jsonWithin<{ link?: unknown; state?: unknown }>(request);
    if (read instanceof Response) return read;
    const link = read.body?.link, state = read.body?.state;
    const token = await meter.issueGrant(person.user, false, typeof link === "string" ? link : undefined, typeof state === "string" && /^[a-f0-9]{64}$/.test(state) ? state : undefined);
    if (token) return reply({ token, url: await meter.previewUrl(), expires_in: GRANT_MS / 1000 }, 200);
    // A link that was refused gets the same answer whatever was wrong with it. Only a 403 says no to
    // the person or their link, so the sign-in page forgets a link on that alone.
    const status = await meter.refusal();
    return reply({ error: status === 402 ? "paused" : status === 404 ? "nothing_live" : "not_member" }, status);
  } catch {
    return reply({ error: "access_unavailable" }, 503);
  }
}

const DATA_STATUS = { sign_in_required: 403, private_only: 403, paused: 402, not_found: 404, no_value: 404, changed: 412, full: 409 } as const;

/** `/api/preview-data/<name>[/<key>]`, for the hosting dispatcher alone: what the hosted app `name` keeps for
 * the person whose session the request carries. The app never says who that is. */
export async function previewData(request: Request, env: Env, name: string, key?: string): Promise<Response> {
  const reply = (body: unknown, status: number, version?: string) => Response.json(body, { status, headers: { "cache-control": "no-store", ...(version ? { "x-yoke-version": version } : {}) } });
  const read = request.method === "PUT" ? await textWithin(request, MAX_APP_VALUE_BYTES) : null;
  if (read instanceof Response) return read;
  if (!await verifyHostingCheck(request, env.DEPLOY_HOSTING_CHECK_KEY, Date.now(), read ? read.text ?? "" : undefined)) return reply({ error: "not_found" }, 404);
  const match = new URL(request.url).searchParams.get("match") ?? undefined;
  if ((key !== undefined && !APP_KEY.test(key)) || (match !== undefined && !matchable(match))) return reply({ error: "invalid_request" }, 400);
  let ask: AppDataAsk;
  if (key === undefined && (request.method === "GET" || request.method === "DELETE")) ask = request.method === "GET" ? { op: "list" } : { op: "clear" };
  else if (key !== undefined && request.method === "GET") ask = { op: "get", key };
  else if (key !== undefined && request.method === "DELETE") ask = { op: "delete", key, match };
  else if (key !== undefined && read) {
    try { JSON.parse(read.text ?? ""); } catch { return reply({ error: "invalid_json" }, 400); }
    ask = { op: "put", key, text: read.text!, match };
  } else return reply({ error: "method_not_allowed" }, 405);
  const token = request.headers.get("x-yoke-preview-grant") ?? "";
  try {
    if (env.LINK_RL && !(await env.LINK_RL.limit({ key: `app-data:${token ? await accessHash(token) : name}` })).success) return reply({ error: "rate_limited" }, 429);
    const answer = await env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(name)).appData(token, ask);
    if (!answer.ok) return reply({ error: answer.error }, DATA_STATUS[answer.error], answer.version);
    if (answer.text !== undefined) return new Response(answer.text, { headers: { "content-type": "application/json", "cache-control": "no-store", "x-yoke-version": answer.version! } });
    return reply(answer.entries ? { entries: answer.entries } : { ok: true }, 200, answer.version);
  } catch (e) {
    console.error("app data failed:", e instanceof Error ? e.name : "error");
    return reply({ error: "unavailable" }, 503);
  }
}

const WISH_STATUS = { sign_in_required: 403, private_only: 403, blocked: 403, paused: 402, not_found: 404, wishes_off: 404, id_used: 409, full: 409, too_many: 429 } as const;

/** `/api/preview-wishes/<name>[/<id>]`, for the hosting dispatcher alone: the wishes the person whose session
 * the request carries sent from the hosted app `name`. */
export async function previewWishes(request: Request, env: Env, name: string, id?: string): Promise<Response> {
  const reply = (body: unknown, status: number) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  const sent = request.method === "POST" ? await textWithin(request, MAX_JSON_BYTES) : null;
  if (sent instanceof Response) return sent;
  if (!await verifyHostingCheck(request, env.DEPLOY_HOSTING_CHECK_KEY, Date.now(), sent ? sent.text ?? "" : undefined)) return reply({ error: "not_found" }, 404);
  let ask: WishAsk;
  if (id === undefined && request.method === "GET") ask = { op: "list" };
  else if (id !== undefined && request.method === "DELETE") ask = { op: "take_back", id };
  else if (id === undefined && sent) {
    let said: { id?: unknown; wish?: unknown } | null = null;
    try { said = JSON.parse(sent.text ?? ""); } catch { /* Refused below. */ }
    const words = wishWords(said?.wish);
    if (words === null || typeof said?.id !== "string" || !WISH_ID.test(said.id)) return reply({ error: "invalid_wish" }, 400);
    ask = { op: "send", id: said.id, wish: words };
  } else return reply({ error: "method_not_allowed" }, 405);
  const token = request.headers.get("x-yoke-preview-grant") ?? "";
  try {
    if (ask.op === "send" && env.LINK_RL && !(await env.LINK_RL.limit({ key: `app-wish:${token ? await accessHash(token) : name}` })).success) return reply({ error: "too_many" }, 429);
    const answer = await env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(name)).wish(token, ask);
    if (!answer.ok) return reply({ error: answer.error }, WISH_STATUS[answer.error]);
    if (ask.op === "take_back") return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    return ask.op === "send" ? reply({ status: "kept" }, answer.fresh ? 201 : 200) : reply(answer.mine, 200);
  } catch (e) {
    console.error("wishes failed:", e instanceof Error ? e.name : "error");
    return reply({ error: "unavailable" }, 503);
  }
}

/** Sign-in stays on the relay's origin; hosted content receives only its own short-lived grant. */
export function previewReturn(value: string | null): string {
  try {
    const url = new URL(value ?? "/", "https://preview.invalid");
    return value?.startsWith("/") && url.origin === "https://preview.invalid" && !url.pathname.startsWith("//") && url.pathname !== "/__yoke/access" ? url.pathname + url.search + url.hash : "/";
  } catch { return "/"; }
}

interface PreviewWindow {
  location: { hash: string; pathname: string; search: string };
  history: { replaceState(data: unknown, unused: string, url: string): void };
  sessionStorage: { setItem(key: string, value: string): void };
  addEventListener(type: "hashchange", listener: () => void): void;
}

/** Runs in the browser before Clerk's script; it is embedded in the sign-in page with
 * Function.prototype.toString. It moves the path to return to, a link's secret and the mark
 * of the browser that asked out of the address into this tab's storage, so none is ever in the address
 * of a relay or Clerk request. */
export function keepFragment(w: PreviewWindow, name: string): void {
  const keep = () => {
    const sent = new URLSearchParams(w.location.hash.slice(1));
    for (const key of ["return", "link", "state"]) {
      const value = sent.get(key);
      if (!value) continue;
      // With storage off the value is lost, but it still leaves the address.
      try { w.sessionStorage.setItem("yoke-preview-" + key + ":" + name, value); } catch {}
      w.history.replaceState(null, "", w.location.pathname + w.location.search);
    }
  };
  keep();
  // A link pasted into a tab that is already on this page doesn't load it again.
  w.addEventListener("hashchange", keep);
}

/** The sign-in page's look, for the page that follows it. */
const OPEN_STYLE = ':root{font:15px/1.5 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#15140f;background:#f7f6f2}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px}main{width:min(100%,390px);padding:32px;background:#fff;border:1px solid #dddacf;border-radius:8px}img{width:112px;height:auto}p{margin:20px 0 0}a{color:inherit}button{margin-top:20px;width:100%;background:#ffb200;color:#15140f;border:0;border-radius:6px;padding:11px 14px;font:inherit;font-weight:600;cursor:pointer}button:disabled{opacity:.6;cursor:default}';

export function previewLogin(env: Env, name: string, open: boolean): Response {
  const origin = env.DEPLOY_LOGIN_ORIGIN;
  if (!origin) return new Response("Preview sign-in is unavailable.", { status: 503 });
  if (!open) {
    const page = signInPage(env, { home: `${origin}/preview-open/${name}` });
    if (page.status !== 200) return page;
    const nonce = /'nonce-([^']+)'/.exec(page.headers.get("content-security-policy") ?? "")?.[1];
    if (!nonce) return new Response("Preview sign-in is unavailable.", { status: 503 });
    const remember = `<script nonce="${nonce}">(${keepFragment.toString()})(window, ${JSON.stringify(name)});</script>`;
    return new HTMLRewriter().on("head", { element(head) { head.prepend(remember, { html: true }); } }).transform(page);
  }
  const page = signInPage(env);
  if (page.status !== 200) return page;
  const policy = page.headers.get("content-security-policy");
  if (!policy || !/'nonce-[^']+'/.test(policy)) return new Response("Preview sign-in is unavailable.", { status: 503 });
  const issuer = new URL(env.CLERK_ISSUER!).origin;
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
  const config = JSON.stringify({ name, origin, issuer, publishable: env.CLERK_PUBLISHABLE_KEY }).replace(/</g, "\\u003c");
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Open preview</title><style nonce="${nonce}">${OPEN_STYLE}</style><main><img src="/auth-logo.svg" alt="Yoke"><p role="status">Opening your preview…</p></main><script nonce="${nonce}" defer crossorigin="anonymous" data-clerk-publishable-key="${env.CLERK_PUBLISHABLE_KEY}" src="${issuer}/npm/@clerk/clerk-js@6/dist/clerk.browser.js"></script><script nonce="${nonce}" type="module">${previewScript}\nwindow.addEventListener("load", () => openPreview(window.Clerk, ${config}));</script>`;
  const headers = new Headers(page.headers);
  headers.set("content-security-policy", policy.replace(/'nonce-[^']+'/g, `'nonce-${nonce}'`));
  return new Response(html, { headers });
}

/** Runs ahead of every asset, including cache hits and non-HTML responses. */
export const PREVIEW_ACCESS_WORKER = `
const COOKIE = "__Host-yoke-preview";
async function permitted(env, token, exchange = false) {
  const headers = token ? { "x-yoke-preview-grant": token } : {};
  try {
    const response = await env.YOKE_ACCESS.fetch("https://relay.internal/api/preview-access/" + env.YOKE_PREVIEW + (exchange ? "?exchange=1" : ""), { headers });
    return response.status === 200 ? await response.json() : null;
  } catch { return null; }
}
const destination = ${previewReturn.toString()};
async function guard(request, env) {
  const url = new URL(request.url);
  if (url.pathname === "/__yoke/access") {
    const token = url.searchParams.get("grant") || "";
    const access = /^[a-f0-9]{64}\\.[a-f0-9]{64}$/.test(token) ? await permitted(env, token, true) : null;
    if (!access?.session || !/^[a-f0-9]{64}\\.[a-f0-9]{64}$/.test(access.session)) return new Response("Sign up or log in to Yoke to open this preview.", { status: 403, headers: { "cache-control": "no-store" } });
    return new Response(null, { status: 303, headers: { location: destination(url.searchParams.get("return")), "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": COOKIE + "=" + access.session + "; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=${PREVIEW_SESSION_MS / 1000}" } });
  }
  const token = (request.headers.get("cookie") || "").split(";").map(s => s.trim()).find(s => s.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1) || "";
  if (!((await permitted(env, token))?.ok)) return new Response('<!doctype html><title>Permissioned preview</title><p>Only people this preview is shared with can open it.</p><a href="' + env.YOKE_LOGIN_ORIGIN + '/preview/' + env.YOKE_PREVIEW + '#return=' + encodeURIComponent(url.pathname + url.search) + '">Sign up or log in to open</a>', { status: 403, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex", "referrer-policy": "no-referrer" } });
  return null;
}
`;
