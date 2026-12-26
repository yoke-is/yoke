import { createHostingCheck } from "../../relay/src/hostingCheck";
import { HourCounts, countsHours, tally, type HourEnv } from "../../relay/src/hourCounts";
import { asksForPage, countView, countsViews, type ViewsEnv } from "./views";

export interface HostingEnv extends ViewsEnv, HourEnv {
  CONTENT_DOMAIN: string;
  HOST_SUFFIX?: string;
  LOGIN_ORIGIN: string;
  CPU_MS?: string;
  SUBREQUESTS?: string;
  ACCESS_CHECK_KEY: string;
  DISPATCHER: { get(name: string, args: Record<string, never>, options: { limits: { cpuMs: number; subRequests: number }; outbound: { tenant: { id: string; domain: string } } }): Fetcher };
}

/** Flat labels stay within the wildcard certificate and never select arbitrary script names. */
export function previewName(host: string, domain: string, suffix = ""): string | null {
  if (!domain || !host.endsWith("." + domain.toLowerCase())) return null;
  if (!["", "--staging"].includes(suffix)) return null;
  let label = host.slice(0, -(domain.length + 1));
  if (suffix) { if (!label.endsWith(suffix)) return null; label = label.slice(0, -suffix.length); }
  return /^[a-z0-9][a-z0-9-]{0,23}--(ydp-[a-f0-9]{20})$/.exec(label)?.[1] ?? null;
}

const positive = (value: string | undefined, fallback: number, max: number) => value && /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= max ? Number(value) : fallback;
const denied = (status: number, text: string) => new Response(text, { status, headers: { "cache-control": "no-store", "x-robots-tag": "noindex", "referrer-policy": "no-referrer" } });
function destination(value: string | null): string {
  try {
    const url = new URL(value ?? "/", "https://preview.invalid");
    return value?.startsWith("/") && url.origin === "https://preview.invalid" && !url.pathname.startsWith("//") && url.pathname !== "/__yoke/access" ? url.pathname + url.search + url.hash : "/";
  } catch { return "/"; }
}

/** `later` keeps work going after the answer (a Worker's waitUntil); without it, views aren't counted.
 *  `note` hears when the answer is the page's own, or a paused page's refusal. */
export async function handle(request: Request, env: HostingEnv, transport: typeof fetch = fetch, later?: (work: Promise<void>) => void, note?: (by: "page" | "paused") => void): Promise<Response> {
    const url = new URL(request.url);
    const name = previewName(url.hostname, env.CONTENT_DOMAIN, env.HOST_SUFFIX);
    if (!name) return denied(404, "Preview not found.");
    const bootstrap = url.pathname === "/__yoke/access";
    const cookieName = "__Host-yoke-preview";
    const token = bootstrap ? url.searchParams.get("grant") ?? "" : (request.headers.get("cookie") ?? "").split(";").map(s => s.trim()).find(s => s.startsWith(cookieName + "="))?.slice(cookieName.length + 1) ?? "";
    if (bootstrap && !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(token)) return denied(403, "Sign up or log in to open this preview.");
    const counting = !bootstrap && !!later && countsViews(env) && asksForPage(request);
    let access: Response;
    try {
      const relay = new URL(env.LOGIN_ORIGIN);
      if (relay.protocol !== "https:" || relay.username || relay.password || relay.pathname !== "/" || relay.search || relay.hash) throw Error("invalid relay origin");
      if ((relay.origin === "https://yoke.is" && env.HOST_SUFFIX) || (relay.origin === "https://relay-staging.yoke.is" && env.HOST_SUFFIX !== "--staging")) throw Error("invalid environment selector");
      if (env.CONTENT_DOMAIN === "yoke-site.com" && ![["https://yoke.is", ""], ["https://relay-staging.yoke.is", "--staging"]].some(([origin, suffix]) => relay.origin === origin && (env.HOST_SUFFIX ?? "") === suffix)) throw Error("invalid hosting authority");
      access = await transport(await createHostingCheck(`${relay.origin}/api/preview-access/${name}${bootstrap ? "?exchange=1" : counting ? "?visitors=1" : ""}`, token, env.ACCESS_CHECK_KEY));
    }
    catch { return denied(503, "Preview access is unavailable. Try again shortly."); }
    if (access.status === 402) { note?.("paused"); return denied(503, "This preview is paused."); }
    if (access.status === 404) return denied(404, "Preview not found.");
    if (access.status >= 500) return denied(503, "Preview access is unavailable. Try again shortly.");
    if (access.status !== 200 && access.status !== 403) return denied(503, "Preview access is unavailable. Try again shortly.");
    if (access.status !== 200) return new Response(`<!doctype html><title>Permissioned preview</title><p>Only people this preview is shared with can open it.</p><a href="${env.LOGIN_ORIGIN}/preview/${name}#return=${encodeURIComponent(bootstrap ? destination(url.searchParams.get("return")) : url.pathname + url.search)}">Sign up or log in to open</a>`, { status: 403, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
    if (bootstrap) {
      const session = await access.json<{ session?: string }>().catch(() => null);
      if (!session?.session || !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(session.session)) return denied(503, "Preview access is unavailable.");
      return new Response(null, { status: 303, headers: { location: destination(url.searchParams.get("return")), "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": `${cookieName}=${session.session}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=28800` } });
    }
    const target = await access.json<{ script?: string; tenant?: string; visitors?: unknown }>().catch(() => null);
    if (!target?.script || !new RegExp(`^${name}-v[a-f0-9]{20}$`).test(target.script) || !/^[a-f0-9]{20}$/.test(target.tenant ?? "")) return denied(503, "Preview is unavailable.");
    const headers = new Headers(request.headers);
    headers.delete("authorization");
    for (const key of [...headers.keys()]) if (key.startsWith("x-yoke-")) headers.delete(key);
    const cookies = (headers.get("cookie") ?? "").split(";").filter(s => !s.trim().startsWith(cookieName + "="));
    if (cookies.some(s => s.trim())) headers.set("cookie", cookies.join(";")); else headers.delete("cookie");
    try {
      const worker = env.DISPATCHER.get(target.script, {}, { limits: { cpuMs: positive(env.CPU_MS, 50, 1000), subRequests: positive(env.SUBREQUESTS, 50, 1000) }, outbound: { tenant: { id: target.tenant!, domain: env.CONTENT_DOMAIN } } });
      const response = await worker.fetch(new Request(request, { headers }));
      note?.("page");
      if (counting) later!(countView(name, target.visitors, request, response, env));
      const result = new Response(response.body, response);
      result.headers.set("cache-control", "private, no-store"); result.headers.set("x-robots-tag", "noindex");
      result.headers.append("link", '<https://yoke.is/support/>; rel="report"');
      if (response.status !== 206 && response.headers.get("content-type")?.startsWith("text/html")) return new HTMLRewriter().onDocument({ end(end) { end.append('<p>Hosted with Yoke · <a href="https://yoke.is/support/" rel="nofollow">Report abuse</a></p>', { html: true }); } }).transform(result);
      return result;
    } catch { return denied(502, "Preview could not answer. Try again shortly."); }
}

export class HostingCounts extends HourCounts { protected source = "hosted" as const; }

/** What an answer adds to the hour's totals: a page served, one refused, or an error, the page's own included.
 *  A page's file, redirect or own 4xx is none of them. */
export function outcome(request: Request, response: Response, by?: "page" | "paused"): "hosting:pages" | "hosting:refusals" | "hosting:errors" | null {
  if (by === "paused") return "hosting:refusals";
  if (response.status >= 500) return "hosting:errors";
  if (by !== "page") return response.status >= 400 ? "hosting:refusals" : null;
  return request.method === "GET" && response.ok && response.headers.get("content-type")?.startsWith("text/html") ? "hosting:pages" : null;
}

export default {
  async fetch(request: Request, env: HostingEnv, ctx?: ExecutionContext): Promise<Response> {
    let by: "page" | "paused" | undefined;
    const response = await handle(request, env, fetch, ctx && (work => ctx.waitUntil(work)), (b) => { by = b; });
    const counted = outcome(request, response, by);
    if (ctx && counted && countsHours(env)) tally(env, ctx, [counted]);
    return response;
  },
};
