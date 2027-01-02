import { userNames, verifyToken } from "./clerk";
import { creditAccount, noVerifiedEmail } from "./creditAccount";
import type { Env } from "./index";
import { MAX_WAITING, WISH_ID } from "./wishes";
import { DEPLOY_CREDITS_PER_MONTH } from "./deployPrice";
import { DEPLOY_ACCESS, PREVIEW_ACCESS_WORKER, type DeployAccess } from "./deployAccess";
import type { DeployMeter } from "./deployMeter";
import { jsonWithin } from "./body";
import { hostsName } from "./text";

/** Deploying a person's static site to a preview URL. Off unless DEPLOY_ENABLED is "1", and only
 * for the Clerk user ids in DEPLOY_ALLOWED_USERS: until user sites have an account and domain of
 * their own, they share Yoke's Cloudflare account, so who may deploy is named one by one. */
export interface DeployEnv {
  DEPLOY_HOSTING_CHECK_KEY?: string;
  DEPLOY_DISPATCH_NAMESPACE?: string;
  DEPLOY_CONTENT_DOMAIN?: string;
  DEPLOY_HOST_SUFFIX?: string;
  /** Relay service that enforces preview membership; staging unless explicitly configured. */
  DEPLOY_ACCESS_SERVICE?: string;
  DEPLOY_LOGIN_ORIGIN?: string;
  DEPLOY_ENABLED?: string;
  /** Clerk user ids, separated by commas or spaces. */
  DEPLOY_ALLOWED_USERS?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  /** A Workers Scripts token for that account (a Worker secret). */
  CLOUDFLARE_DEPLOY_TOKEN?: string;
  /** Clerk user ids who may block a person's deploys (the kill switch), separated like the allowlist. */
  DEPLOY_ADMIN_USERS?: string;
  /** Optional: a token with URL Scanner edit on that account. Set, each deploy's preview is scanned. */
  URL_SCAN_TOKEN?: string;
  /** Tests point this at a fake; production uses Cloudflare's API. */
  CLOUDFLARE_API_URL?: string;
}

/** Per person: deploys in a UTC day, and previews live at once. */
export const DEPLOYS_PER_DAY = 20;
export const LIVE_PREVIEWS = 10;
export const MAX_FILES = 2000;
/** Namespace uploads a preview may leave behind, besides the served and rollback builds, while
 * Cloudflare can't confirm or delete them. Past this, new uploads wait for the provider. */
export const MAX_RETAINED_UPLOADS = 4;
export const MAX_BUNDLE_BYTES = 10 * 1024 * 1024;
/** A Worker project's built code: at most this many modules, and this many plain-text variables. */
export const MAX_MODULES = 100;
export const MAX_VARS = 50;
const MAX_VAR_CHARS = 1024;
/** The most bytes a Worker secret holds: Cloudflare's own limit. */
const MAX_SECRET_BYTES = 5 * 1024;
/** The request body a full bundle needs: its bytes as base64 (4/3), plus each file's path and JSON
 * around it, each module's name, and each variable escaped at worst six characters to one. */
export const MAX_BODY_BYTES = Math.ceil(MAX_BUNDLE_BYTES / 3) * 4
  + MAX_FILES * (512 + 64)
  + MAX_MODULES * (1024 + 64)
  + MAX_VARS * (64 + MAX_VAR_CHARS * 6 + 16)
  + 4096;
const COMPATIBILITY_DATE = "2026-12-01";
const SCRIPT = /^ydp-[0-9a-f]{20}(?:-v[0-9a-f]{20})?$/;
type HostedEnv = DeployEnv & { DEPLOY_METERS?: DurableObjectNamespace<DeployMeter> };

/** Whether a Worker project's own code can be hosted: only in a configured dispatch namespace. */
export const hostsWorkers = (env: DeployEnv): boolean => !!env.DEPLOY_DISPATCH_NAMESPACE && hostingConfigured(env);

export function hostingConfigured(env: DeployEnv): boolean {
  const namespace = env.DEPLOY_DISPATCH_NAMESPACE, domain = env.DEPLOY_CONTENT_DOMAIN;
  if (!namespace && !domain) return !env.DEPLOY_HOST_SUFFIX;
  return !!namespace && /^[a-z0-9_-]{1,64}$/.test(namespace) && !!domain && domain.length <= 253
    && (env.DEPLOY_HOSTING_CHECK_KEY?.length ?? 0) >= 32
    && ["", "--staging"].includes(env.DEPLOY_HOST_SUFFIX ?? "")
    && (namespace !== "yoke-user-staging" || env.DEPLOY_HOST_SUFFIX === "--staging")
    && (namespace !== "yoke-user-prod" || !env.DEPLOY_HOST_SUFFIX)
    && domain.includes(".") && domain.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    && domain !== "yoke.is" && !domain.endsWith(".yoke.is") && domain !== "workers.dev" && !domain.endsWith(".workers.dev");
}

export function hostedScriptPath(env: DeployEnv, name: string): string {
  if (!SCRIPT.test(name)) throw new Error("refusing a script name outside ydp-*");
  if (env.DEPLOY_DISPATCH_NAMESPACE && !/^[a-z0-9_-]{1,64}$/.test(env.DEPLOY_DISPATCH_NAMESPACE)) throw new Error("invalid dispatch namespace");
  const path = env.DEPLOY_DISPATCH_NAMESPACE ? `dispatch/namespaces/${env.DEPLOY_DISPATCH_NAMESPACE}/scripts` : "scripts";
  return `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/${path}/${name}`;
}

export function hostedUrl(env: DeployEnv, name: string, project: string): string {
  const domain = env.DEPLOY_CONTENT_DOMAIN ?? "";
  if (!hostingConfigured(env) || !domain || !/^ydp-[a-f0-9]{20}$/.test(name)) throw new Error("a separate user-content domain is required");
  const label = project.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "project";
  return `https://${label}--${name}${env.DEPLOY_HOST_SUFFIX ?? ""}.${domain}`;
}

/** Where anyone can report a hosted page; Yoke's support form, read by a person. */
export const REPORT_URL = "https://yoke.is/support/";

// A small line at the end of every HTML page. Each declaration is !important so the site's own
// stylesheet doesn't restyle or hide it by accident; a site's scripts could still remove it, which
// is why every response also carries the Link header.
const css = (rules: string) => rules.split(";").map((r) => `${r} !important`).join(";");
const FOOTER = `<p style="${css("all:initial;display:block;visibility:visible;opacity:1;position:static;margin:24px auto 12px;padding:4px 8px;width:max-content;background:#fff;color:#15140f;font:12px/1.4 system-ui,sans-serif;border-radius:4px")}">Hosted with Yoke &middot; <a href="${REPORT_URL}" rel="nofollow" style="${css("all:initial;display:inline;color:#15140f;font:inherit;text-decoration:underline;cursor:pointer")}">Report abuse</a></p>`;

// Every hosted page is served through this Worker so it can carry what Yoke chooses: previews stay
// out of search engines, and every response says where to report it. The footer goes at the end of
// the document, so a page without a <body> tag gets it too; a partial (206) answer is left alone.
export const WORKER = `${PREVIEW_ACCESS_WORKER}\nconst FOOTER = ${JSON.stringify(FOOTER)};
export default {
  async fetch(request, env) {
    const denied = await guard(request, env);
    if (denied) return denied;
    const res = await env.ASSETS.fetch(request);
    let out = new Response(res.body, res);
    out.headers.set("cache-control", "private, no-store");
    out.headers.set("x-robots-tag", "noindex");
    out.headers.append("link", '<${REPORT_URL}>; rel="report"');
    if (res.status !== 206 && (res.headers.get("content-type") || "").startsWith("text/html")) {
      out = new HTMLRewriter().onDocument({ end(end) { end.append(FOOTER, { html: true }); } }).transform(out);
    }
    return out;
  },
};
`;

const json = (data: unknown, status: number) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store" },
});

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (text: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

/** The Worker that hosts `project` for `user`. Derived, never taken from the request, and always
 * `ydp-` plus hex, so no request can name or overwrite another Worker on the account. */
export async function scriptName(user: string, project: string): Promise<string> {
  return `ydp-${(await sha256(`${user}\n${project}`)).slice(0, 20)}`;
}

export const listed = (list: string | undefined, user: string) => (list ?? "").split(/[\s,]+/).filter(Boolean).includes(user);
const allowed = (env: DeployEnv, user: string) => listed(env.DEPLOY_ALLOWED_USERS, user);

type Account = { liveDeploys(): Promise<string[]>; setDeployLive(project: string, live: boolean): Promise<void> };

/** Takes down every live preview of `user`, one at a time, and returns how many. A failure stops
 * it with the rest still listed, so running it again finishes the job. Each preview's meter is
 * marked down too, so its status stops saying live and its renewal is dropped. */
export async function takeDownAll(env: Env, user: string, account: Account): Promise<number> {
  const live = await account.liveDeploys();
  for (const project of live) {
    const name = await scriptName(user, project);
    await takeDown(env, name);
    // Before leaving the live list, so a failure here leaves it listed for the next run.
    await env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(name)).takenDown();
    await account.setDeployLive(project, false);
  }
  return live.length;
}

/** POST /api/deploys/block/<user> blocks that person's deploys and takes down all their previews;
 * DELETE unblocks them (their previews stay down). Only for DEPLOY_ADMIN_USERS. */
async function block(request: Request, env: Env, user: string): Promise<Response> {
  if (request.method !== "POST" && request.method !== "DELETE") return json({ error: "method_not_allowed" }, 405);
  const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const admin = await verifyToken(bearer, env);
  if (!admin) return json({ error: "unauthorized" }, 401);
  if (!listed(env.DEPLOY_ADMIN_USERS, admin.user)) return json({ error: "not_allowed" }, 403);
  const account = env.CREDITS.get(env.CREDITS.idFromName(user));
  if (request.method === "DELETE") {
    await account.setDeployBlocked(false);
    console.log("deploys unblocked", JSON.stringify({ admin: admin.user, user }));
    return json({ blocked: false }, 200);
  }
  if (!env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_DEPLOY_TOKEN) return json({ error: "deploys_off" }, 503);
  await account.setDeployBlocked(true);
  try {
    const taken = await takeDownAll(env, user, account);
    console.log("deploys blocked", JSON.stringify({ admin: admin.user, user, taken_down: taken }));
    return json({ blocked: true, taken_down: taken }, 200);
  } catch (e) {
    console.error("block takedown failed", e instanceof CloudflareError ? e.message : e);
    return json({ error: "cloudflare_failed", blocked: true }, 502);
  }
}

interface File { path: string; size: number; base64: string; hash: string; type: string }

// Cloudflare serves each asset with the type its upload part carried.
const TYPES: Record<string, string> = {
  html: "text/html", htm: "text/html", css: "text/css", js: "text/javascript", mjs: "text/javascript",
  json: "application/json", map: "application/json", webmanifest: "application/manifest+json",
  txt: "text/plain", xml: "application/xml", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg",
  jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", ico: "image/x-icon",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf", wasm: "application/wasm",
  pdf: "application/pdf", mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg",
};

/** A site path: absolute, plain segments, no `.`/`..`, nothing a URL would rewrite. */
const PATH = /^(\/[A-Za-z0-9._~@+-]+)+$/;
const pathOk = (p: string) => p.length <= 512 && PATH.test(p) && !p.split("/").some((s) => s === "." || s === "..");

/** Canonical, padded base64: what Cloudflare hashes and decodes, so it's checked, never decoded here. */
// A flat character class, not a repeated group: a group recurses per match and overflows the stack on a large file.
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const base64Ok = (b64: string) => b64.length % 4 === 0 && BASE64.test(b64);
const decodedSize = (b64: string) => (b64.length / 4) * 3 - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);

/** The extension of a path's last segment, without the dot; "" when it has none. */
export const extension = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  // As Node's extname: a name that only starts with a dot (".htaccess") has none.
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1) : "";
};
export const typeOf = (ext: string) => {
  const key = ext.toLowerCase();
  return Object.hasOwn(TYPES, key) ? TYPES[key]! : "application/octet-stream";
};

/** A Worker project's code, as `wrangler deploy --dry-run` built it on the Mac. */
export interface WorkerCode {
  main: string;
  modules: { name: string; base64: string; type: string }[];
  compatibility_date: string;
  compatibility_flags: string[];
  assets: { binding?: string; html_handling: string; not_found_handling: string; run_worker_first: boolean };
  vars: [string, string][];
  /** The person's keys, name and value. They go to Cloudflare with the upload and nowhere else: never
   * stored here, logged, or named in an answer. */
  secrets: [string, string][];
}

type Parsed = { files: File[]; worker?: WorkerCode } | { error: string; status: number; path?: string };

// The module types the Workers upload API takes, by extension. ES modules only: a CommonJS or
// service-worker script would need a different upload format.
const MODULE_TYPES: Record<string, string> = {
  js: "application/javascript+module", mjs: "application/javascript+module",
  wasm: "application/wasm", txt: "text/plain", html: "text/plain", bin: "application/octet-stream",
};
/** A module name: plain relative segments, none starting with a dot, so none is `..`. */
const MODULE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}){0,7}$/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HTML_HANDLING = ["auto-trailing-slash", "force-trailing-slash", "drop-trailing-slash", "none"];
const NOT_FOUND_HANDLING = ["none", "404-page", "single-page-application"];
/** The compatibility flags a project may ask for: Node.js APIs, which reach no binding. */
const FLAGS = ["nodejs_compat", "nodejs_compat_v2", "nodejs_als", "no_nodejs_compat_v2"];
/** A real calendar day, no later than today (UTC). */
function dayOk(day: string): boolean {
  const at = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(at.getTime())) return false;
  return at.toISOString().slice(0, 10) === day && day <= new Date().toISOString().slice(0, 10);
}

/** `worker` in the bundle, or why it can't be taken. Its modules count toward the bundle's bytes. */
function parseWorker(raw: unknown, budget: number): { worker: WorkerCode; bytes: number } | { error: string; status: number; path?: string } {
  const bad = { error: "invalid_worker", status: 400 };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad;
  const w = raw as Record<string, unknown>;
  if (!Array.isArray(w.modules) || w.modules.length === 0) return bad;
  if (w.modules.length > MAX_MODULES) return { error: "too_many_modules", status: 413 };
  const modules: WorkerCode["modules"] = [];
  const seen = new Set<string>();
  let bytes = 0;
  for (const m of w.modules) {
    const name = (m as { name?: unknown })?.name, data = (m as { data?: unknown })?.data;
    if (typeof name !== "string") return bad;
    const ext = extension(name);
    const type = Object.hasOwn(MODULE_TYPES, ext) ? MODULE_TYPES[ext] : undefined;
    if (!MODULE.test(name) || name === "metadata" || seen.has(name) || !type) return { error: "invalid_module", status: 400, path: name.slice(0, 512) };
    if (typeof data !== "string" || !base64Ok(data)) return { error: "invalid_data", status: 400, path: name };
    bytes += decodedSize(data);
    if (bytes > budget) return { error: "bundle_too_large", status: 413 };
    seen.add(name);
    modules.push({ name, base64: data, type });
  }
  const main = w.main;
  if (typeof main !== "string" || !seen.has(main) || !/\.m?js$/.test(main)) return bad;
  const date = w.compatibility_date;
  if (typeof date !== "string" || !dayOk(date)) return bad;
  const flags = w.compatibility_flags ?? [];
  if (!Array.isArray(flags) || flags.some(f => typeof f !== "string" || !FLAGS.includes(f)) || new Set(flags).size !== flags.length
    || (flags.includes("nodejs_compat_v2") && flags.includes("no_nodejs_compat_v2"))) return bad;
  const assets = (w.assets ?? {}) as Record<string, unknown>;
  if (typeof assets !== "object" || Array.isArray(assets)) return bad;
  const binding = assets.binding;
  if (binding !== undefined && (typeof binding !== "string" || !IDENTIFIER.test(binding))) return bad;
  const html = assets.html_handling ?? "auto-trailing-slash", notFound = assets.not_found_handling ?? "none", first = assets.run_worker_first ?? false;
  if (typeof html !== "string" || !HTML_HANDLING.includes(html) || typeof notFound !== "string" || !NOT_FOUND_HANDLING.includes(notFound) || typeof first !== "boolean") return bad;
  const rawVars = w.vars ?? {};
  if (!rawVars || typeof rawVars !== "object" || Array.isArray(rawVars)) return bad;
  const vars = Object.entries(rawVars as Record<string, unknown>);
  if (vars.length > MAX_VARS) return { error: "too_many_vars", status: 413 };
  // Plain text only: a binding to anything else could reach past the outbound policy.
  if (vars.some(([k, v]) => !IDENTIFIER.test(k) || k === binding || typeof v !== "string" || v.length > MAX_VAR_CHARS)) return bad;
  // The person's keys. A refusal names neither a key nor its value.
  const rawSecrets = w.secrets ?? {};
  if (!rawSecrets || typeof rawSecrets !== "object" || Array.isArray(rawSecrets)) return bad;
  const secrets = Object.entries(rawSecrets as Record<string, unknown>);
  if (vars.length + secrets.length > MAX_VARS) return { error: "too_many_vars", status: 413 };
  const taken = new Set([binding, ...vars.map(([k]) => k)]);
  if (secrets.some(([k, v]) => !IDENTIFIER.test(k) || taken.has(k) || typeof v !== "string" || !v || new TextEncoder().encode(v).length > MAX_SECRET_BYTES)) return bad;
  return { worker: { main, modules, compatibility_date: date, compatibility_flags: flags as string[], assets: { ...(binding ? { binding } : {}), html_handling: html, not_found_handling: notFound, run_worker_first: first }, vars: vars as [string, string][], secrets: secrets as [string, string][] }, bytes };
}

/** The bundle the app sends: `{ files: [{ path, data }] }` with `data` in base64. A Worker project
 * adds `worker` (its built modules and settings), and its `files` are its static assets, which may
 * be none and need no `index.html`. */
export async function parseBundle(body: unknown): Promise<Parsed> {
  const list = (body as { files?: unknown } | null)?.files;
  const rawWorker = (body as { worker?: unknown } | null)?.worker;
  let worker: WorkerCode | undefined;
  let total = 0;
  if (rawWorker !== undefined) {
    const parsed = parseWorker(rawWorker, MAX_BUNDLE_BYTES);
    if ("error" in parsed) return parsed;
    worker = parsed.worker; total = parsed.bytes;
  }
  if (!Array.isArray(list) || (list.length === 0 && !worker)) return { error: "invalid_bundle", status: 400 };
  if (list.length > MAX_FILES) return { error: "too_many_files", status: 413 };
  const files: File[] = [];
  const seen = new Set<string>();
  for (const f of list) {
    const path = (f as { path?: unknown })?.path, data = (f as { data?: unknown })?.data;
    if (typeof path !== "string") return { error: "invalid_bundle", status: 400 };
    if (!pathOk(path) || seen.has(path)) return { error: "invalid_path", status: 400, path: path.slice(0, 512) };
    if (typeof data !== "string" || !base64Ok(data)) return { error: "invalid_data", status: 400, path };
    total += decodedSize(data);
    if (total > MAX_BUNDLE_BYTES) return { error: "bundle_too_large", status: 413 };
    seen.add(path);
    const ext = extension(path);
    files.push({ path, size: decodedSize(data), base64: data, hash: (await sha256(data + ext)).slice(0, 32), type: typeOf(ext) });
  }
  if (worker) {
    if (worker.assets.binding && files.length === 0) return { error: "invalid_worker", status: 400 };
    return { files, worker };
  }
  if (!seen.has("/index.html")) return { error: "no_index_html", status: 400 };
  return { files };
}

export class CloudflareError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

/** A scan never gates its request: with the Worker's context it runs after the response. */
async function scanAfter(ctx: ExecutionContext | undefined, scan: Promise<void>): Promise<void> {
  if (ctx) ctx.waitUntil(scan);
  else await scan;
}

/** Asks Cloudflare's URL Scanner to scan a published preview, unlisted, and logs the scan's id so
 * an operator can read its report. A refused or slow scan is only logged: it is a record for
 * review, not a gate on publishing. */
async function scanPreview(env: DeployEnv, url: string): Promise<void> {
  if (!env.URL_SCAN_TOKEN) return;
  const base = env.CLOUDFLARE_API_URL ?? "https://api.cloudflare.com/client/v4";
  try {
    const res = await fetch(`${base}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/urlscanner/v2/scan`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.URL_SCAN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ url, visibility: "Unlisted" }),
      signal: AbortSignal.timeout(5000),
    });
    const body = await res.json<{ uuid?: string }>().catch(() => null);
    if (res.ok && body?.uuid) console.log("deploy scan submitted", JSON.stringify({ url, scan: body.uuid }));
    else if (res.ok) console.error("deploy scan answered without an id");
    else console.error("deploy scan refused", `HTTP ${res.status}`);
  } catch (e) {
    console.error("deploy scan failed", e instanceof Error ? e.name : "error");
  }
}

/** One Cloudflare API call; its errors carry only Cloudflare's codes, never the token. */
async function cf<T>(env: DeployEnv, path: string, init: RequestInit & { auth?: string }): Promise<T> {
  const base = env.CLOUDFLARE_API_URL ?? "https://api.cloudflare.com/client/v4";
  const { auth, ...rest } = init;
  const res = await fetch(`${base}${path}`, { ...rest, headers: { ...(rest.headers ?? {}), authorization: `Bearer ${auth ?? env.CLOUDFLARE_DEPLOY_TOKEN}` } });
  const body = await res.json<{ success?: boolean; result?: T; errors?: { code?: number }[] }>().catch(() => null);
  if (!res.ok || !body?.success) throw new CloudflareError(`${path.split("/").slice(3, 6).join("/")}: HTTP ${res.status} ${(body?.errors ?? []).map((e) => e.code).join(",")}`, res.status);
  return body.result as T;
}

/** `made` is set once the script PUT is sent: from then on a failure may leave a Worker behind.
 * `code` is a Worker project's own code, uploaded only into the namespace, whose dispatcher
 * checks access, sets limits and routes its fetches through the outbound policy. */
export async function upload(env: HostedEnv, name: string, files: File[], made: { worker: boolean; script?: string; tenant?: string; uncertain?: boolean } = { worker: false }, identity?: { user: string; project: string; org?: string | null }, code?: WorkerCode): Promise<string> {
  if (!SCRIPT.test(name)) throw new Error("refusing a script name outside ydp-*");
  if (code && !env.DEPLOY_DISPATCH_NAMESPACE) throw new Error("a Worker project needs namespace hosting");
  if (!env.DEPLOY_ACCESS_SERVICE || !env.DEPLOY_LOGIN_ORIGIN) throw new Error("preview access is not configured");
  const account = `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}`;
  const manifest = Object.fromEntries(files.map((f) => [f.path, { hash: f.hash, size: f.size }]));
  const namespace = !!env.DEPLOY_DISPATCH_NAMESPACE;
  if (namespace && !identity) throw new Error("namespace upload needs verified identity");
  const url = namespace ? hostedUrl(env, name, identity!.project) : null;
  const version = Array.from(crypto.getRandomValues(new Uint8Array(10)), b => b.toString(16).padStart(2, "0")).join("");
  const script = namespace ? `${name}-v${version}` : name;
  const path = hostedScriptPath(env, script);
  const tenant = namespace ? (await sha256(identity!.org ?? identity!.user)).slice(0, 20) : undefined;
  // A Worker project may have no static assets: then there is no upload session to open.
  const session = files.length === 0 ? { jwt: "", buckets: [] } : await cf<{ jwt: string; buckets?: string[][] }>(env, `${path}/assets-upload-session`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ manifest }),
  });
  let completion = session.jwt;
  const byHash = new Map(files.map((f) => [f.hash, f]));
  for (const bucket of session.buckets ?? []) {
    const form = new FormData();
    for (const hash of bucket) {
      const f = byHash.get(hash);
      if (f) form.append(hash, new Blob([f.base64], { type: f.type }), hash);
    }
    const done = await cf<{ jwt?: string } | null>(env, `${account}/workers/assets/upload?base64=true`, { method: "POST", body: form, auth: session.jwt });
    if (done?.jwt) completion = done.jwt;
  }
  const form = new FormData();
  if (code) {
    form.append("metadata", JSON.stringify({
      main_module: code.main,
      compatibility_date: code.compatibility_date,
      compatibility_flags: code.compatibility_flags,
      tags: [`org-${tenant}`, `project-${name.slice(4)}`],
      bindings: [...(code.assets.binding ? [{ type: "assets", name: code.assets.binding }] : []),
        ...code.vars.map(([key, text]) => ({ type: "plain_text", name: key, text })),
        ...code.secrets.map(([key, text]) => ({ type: "secret_text", name: key, text }))],
      ...(files.length ? { assets: { jwt: completion, config: { html_handling: code.assets.html_handling, not_found_handling: code.assets.not_found_handling, run_worker_first: code.assets.run_worker_first } } } : {}),
    }));
    for (const m of code.modules) form.append(m.name, new Blob([Uint8Array.from(atob(m.base64), c => c.charCodeAt(0))], { type: m.type }), m.name);
  } else form.append("metadata", JSON.stringify({
    main_module: "index.js",
    compatibility_date: COMPATIBILITY_DATE,
    ...(namespace ? { tags: [`org-${tenant}`, `project-${name.slice(4)}`] } : {}),
    bindings: namespace ? [{ type: "assets", name: "ASSETS" }] : [{ type: "assets", name: "ASSETS" },
      { type: "service", name: "YOKE_ACCESS", service: env.DEPLOY_ACCESS_SERVICE },
      { type: "plain_text", name: "YOKE_PREVIEW", text: name },
      { type: "plain_text", name: "YOKE_LOGIN_ORIGIN", text: env.DEPLOY_LOGIN_ORIGIN }],
    assets: { jwt: completion, config: { html_handling: "auto-trailing-slash", not_found_handling: "404-page", run_worker_first: true } },
  }));
  if (!code) form.append("index.js", new Blob([namespace ? "export default { fetch(request, env) { return env.ASSETS.fetch(request); } };" : WORKER], { type: "application/javascript+module" }), "index.js");
  if (namespace) {
    if (!env.DEPLOY_METERS) throw new Error("namespace upload needs a deploy meter");
    await env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(name)).namespacePending(script, env.DEPLOY_DISPATCH_NAMESPACE!);
  }
  made.worker = true;
  made.script = script; made.tenant = tenant;
  made.uncertain = namespace;
  try {
    await cf(env, path, { method: "PUT", body: form, signal: AbortSignal.timeout(60_000) });
    made.uncertain = false;
  } catch (error) {
    // A 4xx refuses the write, except 408 and 425: those can follow a request the server read.
    if (error instanceof CloudflareError && error.status && error.status >= 400 && error.status < 500
      && error.status !== 408 && error.status !== 425) made.uncertain = false;
    throw error;
  }
  if (url) return url;
  await cf(env, `${account}/workers/scripts/${name}/subdomain`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true, previews_enabled: false }),
  });
  const { subdomain } = await cf<{ subdomain: string }>(env, `${account}/workers/subdomain`, { method: "GET" });
  return `https://${name}.${subdomain}.workers.dev`;
}

// What a preview serves once its credits run out: the same Worker name and address, with the
// site's files gone and a page that says why. Redeploying replaces it.
const PAUSED_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Site paused</title></head><body style="font:16px/1.5 system-ui,sans-serif;color:#15140f;max-width:32em;margin:15vh auto;padding:0 24px"><h1 style="font-size:22px">This site is paused</h1><p>Its owner's Yoke account didn't have enough credits to keep it up. It comes back when they deploy it again.</p>${FOOTER}</body></html>`;
const PAUSED_WORKER = `const PAGE = ${JSON.stringify(PAUSED_PAGE)};
export default {
  async fetch() {
    return new Response(PAGE, { status: 503, headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex", "retry-after": "86400", "link": '<${REPORT_URL}>; rel="report"' } });
  },
};
`;

/** Replaces the Worker `name` with the paused page. Its address stays; its files are dropped. */
export async function pause(env: DeployEnv, name: string): Promise<void> {
  if (!SCRIPT.test(name)) throw new Error("refusing a script name outside ydp-*");
  if (!env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_DEPLOY_TOKEN) throw new Error("deploys are not configured");
  const form = new FormData();
  form.append("metadata", JSON.stringify({ main_module: "index.js", compatibility_date: COMPATIBILITY_DATE, bindings: [] }));
  form.append("index.js", new Blob([PAUSED_WORKER], { type: "application/javascript+module" }), "index.js");
  await cf(env, `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${name}`, { method: "PUT", body: form, signal: AbortSignal.timeout(10_000) });
}

/** Deletes the Worker `name`; one already gone counts as taken down. */
export async function takeDown(env: HostedEnv, name: string): Promise<void> {
  if (!SCRIPT.test(name)) throw new Error("refusing a script name outside ydp-*");
  if (!name.includes("-v") && env.DEPLOY_DISPATCH_NAMESPACE && !env.DEPLOY_METERS) throw new Error("namespace takedown needs a deploy meter");
  if (!name.includes("-v") && env.DEPLOY_METERS) {
    const meter = env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(name));
    const namespace = await meter.namespaceConfig();
    if (namespace) {
      for (const script of await meter.namespaceScripts()) await takeDown({ ...env, DEPLOY_DISPATCH_NAMESPACE: namespace }, script);
      await meter.clearNamespace({ keepPending: true }); return;
    }
    // Meters without a namespace predate the hosting plane and belong to workers.dev.
    env = { ...env, DEPLOY_DISPATCH_NAMESPACE: undefined };
  }
  await cf(env, `${hostedScriptPath(env, name)}?force=true`, { method: "DELETE" }).catch((e) => {
    if (!(e instanceof CloudflareError && / HTTP 404 /.test(`${e.message} `))) throw e;
  });
}

interface Deployment { created_on: string; versions: { version_id: string; percentage: number }[] }

/** The version a deployment sends most traffic to. */
const servedBy = (d: Deployment) => [...d.versions].sort((a, b) => b.percentage - a.percentage)[0]?.version_id;

/** Re-points the Worker at the upload before the one it serves now, and answers its URL; `null`
 * when there is no earlier upload. The newest deployment is what it serves; the target is the
 * newest earlier deployment of a different version, so rolling back again returns to the newer
 * upload. A version carries its own static assets, so the files go back with it. */
export async function rollBack(env: DeployEnv, name: string): Promise<string | null> {
  if (!SCRIPT.test(name)) throw new Error("refusing a script name outside ydp-*");
  const account = `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}`;
  const path = `${account}/workers/scripts/${name}/deployments`;
  const list = await cf<{ deployments?: Deployment[] }>(env, path, { method: "GET" });
  const newest = [...(list?.deployments ?? [])].sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on));
  const current = newest[0] && servedBy(newest[0]);
  const target = newest.slice(1).map(servedBy).find((v) => v && v !== current);
  if (!target) return null;
  const version = await cf<{ resources?: { bindings?: { name: string; type: string; service?: string; text?: string }[] } }>(env, `${account}/workers/scripts/${name}/versions/${encodeURIComponent(target)}`, { method: "GET" });
  const bindings = version?.resources?.bindings ?? [];
  if (!env.DEPLOY_ACCESS_SERVICE || !bindings.some(b => b.name === "YOKE_ACCESS" && b.type === "service" && b.service === env.DEPLOY_ACCESS_SERVICE) || !bindings.some(b => b.name === "YOKE_PREVIEW" && b.type === "plain_text" && b.text === name)) return null;
  await cf(env, path, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ strategy: "percentage", versions: [{ version_id: target, percentage: 100 }], annotations: { "workers/message": "Rolled back from Yoke" } }),
  });
  const { subdomain } = await cf<{ subdomain: string }>(env, `${account}/workers/subdomain`, { method: "GET" });
  return `https://${name}.${subdomain}.workers.dev`;
}

/** /api/deploys/<project>/links: GET lists the links that let people outside the project open the
 * caller's preview, POST makes one, for several people with `{"shared":true}`, and DELETE …/links/<id>
 * takes one back. For one of those, POST …/links/<id>/close lets nobody new in, and DELETE
 * …/links/<id>/people/<person> takes one person off it. `<project>` is the
 * project's own preview, or `<project>.<product>` for a named product's. The preview is named by
 * the caller's own id, so nobody reaches another person's. */
async function links(request: Request, env: Env, project: string, id?: string, close?: string, someone?: string): Promise<Response> {
  if (id ? request.method !== (close ? "POST" : "DELETE") : !["GET", "POST"].includes(request.method)) return json({ error: "method_not_allowed" }, 405);
  const person = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], env);
  if (!person) return json({ error: "unauthorized" }, 401);
  const name = await scriptName(person.user, project);
  const meter = env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(name));
  try {
    // Taking someone's way in back is never held up by the allowlist, the switch or the limiter.
    if (someone) return await meter.removePerson(id!, someone) ? json({ ok: true }, 200) : json({ error: "no_person" }, 404);
    if (id) return await (close ? meter.closeLink(id) : meter.removeLink(id)) ? json({ ok: true }, 200) : json({ error: "no_link" }, 404);
    if (request.method === "GET") {
      const listed = await meter.listLinks();
      const names = await userNames(env, listed.flatMap((l) => (l.people ?? []).map((p) => p.user)));
      return json({ links: listed.map((l) => (l.people ? { ...l, people: l.people.map(({ id, user, at }) => ({ id, at, name: names.has(user) ? hostsName(names.get(user)!) : null })) } : l)) }, 200);
    }
    if (!allowed(env, person.user)) return json({ error: "not_allowed" }, 403);
    if (env.DEPLOY_ENABLED !== "1") return json({ error: "deploys_off" }, 503);
    if (!env.DEPLOY_LOGIN_ORIGIN) return json({ error: "access_not_configured" }, 503);
    if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `preview-link:${person.user}` })).success) return json({ error: "rate_limited" }, 429);
    if (await env.CREDITS.get(env.CREDITS.idFromName(person.user)).deployBlocked()) return json({ error: "blocked" }, 403);
    const read = await jsonWithin<{ shared?: unknown }>(request);
    if (read instanceof Response) return read;
    const several = read.body?.shared === true;
    const made = await meter.makeLink(person.user, several);
    if (!made.ok) return json({ error: made.error }, made.error === "nothing_live" ? 404 : 409);
    // In the fragment, which browsers never send, so the secret is in no request address or log.
    return json({ id: made.id, url: `${env.DEPLOY_LOGIN_ORIGIN}/preview/${name}#link=${made.secret}`, expires: made.expires, ...(several ? { shared: true } : {}) }, 200);
  } catch (e) {
    console.error("preview links failed", e instanceof Error ? e.message : e);
    return json({ error: "links_unavailable" }, 502);
  }
}

const strings = (value: unknown, shape: RegExp): value is string[] => Array.isArray(value) && value.length <= MAX_WAITING && value.every((v) => typeof v === "string" && shape.test(v));

/** /api/deploys/<project>/wishes: GET gives the caller's app what people wished for in the caller's own
 * product, `<project>` as in `links`, and POST …/taken says which of it is saved. PUT …/open turns wishes on
 * or off, and PUT or DELETE …/blocked/<person> stops one person's new ones, or undoes that. */
async function wishes(request: Request, env: Env, project: string, path: string): Promise<Response> {
  const blocked = path.match(/^\/blocked\/(p_[0-9a-f]{16})$/)?.[1];
  const methods = path === "" ? ["GET"] : path === "/open" ? ["PUT"] : path === "/taken" ? ["POST"] : blocked ? ["PUT", "DELETE"] : null;
  if (!methods) return json({ error: "not_found" }, 404);
  if (!methods.includes(request.method)) return json({ error: "method_not_allowed" }, 405);
  const person = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], env);
  if (!person) return json({ error: "unauthorized" }, 401);
  const meter = env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(await scriptName(person.user, project)));
  const done = () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  try {
    if (path === "") return json(await meter.waitingWishes(), 200);
    if (blocked) { await meter.blockWisher(blocked, request.method === "PUT"); return done(); }
    const read = await jsonWithin<{ open?: unknown; ids?: unknown; deleted?: unknown }>(request, 128 * 1024);
    if (read instanceof Response) return read;
    if (path === "/taken") {
      const { ids, deleted } = read.body ?? {};
      if (!strings(ids, WISH_ID) || !strings(deleted, WISH_ID)) return json({ error: "invalid_request" }, 400);
      await meter.wishesTaken(ids, deleted);
      return done();
    }
    const open = read.body?.open;
    if (typeof open !== "boolean") return json({ error: "invalid_request" }, 400);
    // Turning them off is never held up, as with taking a link back.
    if (open) {
      if (!allowed(env, person.user)) return json({ error: "not_allowed" }, 403);
      if (env.DEPLOY_ENABLED !== "1") return json({ error: "deploys_off" }, 503);
      if (await env.CREDITS.get(env.CREDITS.idFromName(person.user)).deployBlocked()) return json({ error: "blocked" }, 403);
    }
    return await meter.openWishes(person.user, open) ? json({ open }, 200) : json({ error: "nothing_live" }, 404);
  } catch (e) {
    console.error("wishes failed", e instanceof Error ? e.name : "error");
    return json({ error: "wishes_unavailable" }, 502);
  }
}

/** GET /api/deploys lists the caller's own previews that are up, each by its id with its address and
 * billing. The relay never has a product's name or folder, so none is listed. A Mac that closed after
 * the relay published a first upload, before it logged it, finds that preview here. */
async function hosted(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
  const person = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], env);
  if (!person) return json({ error: "unauthorized" }, 401);
  try {
    const live = await env.CREDITS.get(env.CREDITS.idFromName(person.user)).liveDeploys();
    // One preview whose meter can't answer is left out, not every other one with it.
    const read = await Promise.allSettled(live.map(async (id) => {
      const meter = env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(await scriptName(person.user, id)));
      return { id, url: await meter.previewUrl(), ...await meter.status() };
    }));
    if (read.some((r) => r.status === "rejected")) console.error("deploy list: a preview's meter failed");
    return json({ previews: read.flatMap((r) => r.status === "fulfilled" ? [r.value] : []) }, 200);
  } catch (e) {
    console.error("deploy list failed", e instanceof Error ? e.message : e);
    return json({ error: "status_unavailable" }, 502);
  }
}

/** POST /api/deploys/<project> deploys a static bundle; DELETE takes it down; GET says whether it
 * is live or paused, until when it is paid for, and the price; POST
 * /api/deploys/<project>/rollback re-points it to the upload before. `<project>` is the project's
 * Yoke id for the project's own preview, or `<project>.<product>` for a named product: a preview
 * of its own, with its own Worker, live place, access and charges. */
export async function deploys(request: Request, env: Env, path: string, ctx?: ExecutionContext): Promise<Response> {
  if (path === "") return hosted(request, env);
  const wished = path.match(/^\/([A-Za-z0-9_-]{1,64}(?:\.[A-Za-z0-9_-]{1,64})?)\/wishes(\/.*)?$/);
  if (wished) return wishes(request, env, wished[1], wished[2] ?? "");
  const blocked = path.match(/^\/block\/(user_[A-Za-z0-9]{1,64})$/)?.[1];
  if (blocked) return block(request, env, blocked);
  const [, shared, id, close, someone] = path.match(/^\/([A-Za-z0-9_-]{1,64}(?:\.[A-Za-z0-9_-]{1,64})?)\/links(?:\/([0-9a-f]{32})(?:\/(close)|\/people\/([0-9a-f]{32}))?)?$/) ?? [];
  if (shared) return links(request, env, shared, id, close, someone);
  const [, project, action] = path.match(/^\/([A-Za-z0-9_-]{1,64}(?:\.[A-Za-z0-9_-]{1,64})?)(\/(?:rollback|access|grant))?$/) ?? [];
  const rollback = action === "/rollback";
  if (!project) return json({ error: "not_found" }, 404);
  if (action === "/access" ? !["GET", "PUT"].includes(request.method) : action ? request.method !== "POST" : !["POST", "DELETE", "GET"].includes(request.method)) return json({ error: "method_not_allowed" }, 405);
  const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const person = await verifyToken(bearer, env);
  if (!person) return json({ error: "unauthorized" }, 401);
  const meterFor = async () => env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(await scriptName(person.user, project)));
  if (action === "/grant") {
    if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `preview-grant:${person.user}` })).success) return json({ error: "rate_limited" }, 429);
    const token = await (await meterFor()).issueGrant(person.user, new URL(request.url).searchParams.get("brief") === "1");
    return token ? json({ token, name: await scriptName(person.user, project), url: await (await meterFor()).previewUrl() }, 200) : json({ error: "nothing_live" }, 404);
  }
  // Only the caller's own preview, so it answers before the allowlist: a paused site's owner can
  // always read why, and the price shows before a first deploy.
  if (request.method === "GET") {
    try {
      if (action === "/access") { const meter = await meterFor(); return json({ access: await meter.guarded() ? await meter.access() : null }, 200); }
      // `workers` says whether this relay takes a Worker project's code, so the Mac knows before
      // building whether to send one or the project's static site. `worker_secrets` says it also
      // takes that Worker's keys: a relay from before them would drop them without a word.
      return json({ ...(await (await meterFor()).status()), workers: hostsWorkers(env), worker_secrets: hostsWorkers(env) }, 200);
    } catch (e) {
      console.error("deploy status failed", e instanceof Error ? e.message : e);
      return json({ error: "status_unavailable" }, 502);
    }
  }
  // The allowlist comes before the switch, so a person can be added from the log line of their
  // first refused try, even while deploys are off. The id goes only to the Worker's log.
  if (!allowed(env, person.user)) {
    console.log("deploy refused: not on the allowlist", JSON.stringify({ user: person.user }));
    return json({ error: "not_allowed" }, 403);
  }
  if (env.DEPLOY_ENABLED !== "1" || !env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_DEPLOY_TOKEN) return json({ error: "deploys_off" }, 503);
  if (request.method === "POST" && (!env.DEPLOY_ACCESS_SERVICE || !env.DEPLOY_LOGIN_ORIGIN)) return json({ error: "access_not_configured" }, 503);
  if (request.method === "POST" && !hostingConfigured(env)) return json({ error: "hosting_not_configured" }, 503);
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `deploy:${person.user}` })).success) return json({ error: "rate_limited" }, 429);

  const name = await scriptName(person.user, project);
  try {
    const account = await creditAccount(env, person);
    if (action === "/access") {
      if (await account.deployBlocked()) return json({ error: "blocked" }, 403);
      if (!await (await meterFor()).guarded()) return json({ error: "redeploy_required" }, 409);
      const readBody = await jsonWithin<{ access?: unknown; room?: unknown }>(request);
      if (readBody instanceof Response) return readBody;
      const body = readBody.body;
      if (!body || !DEPLOY_ACCESS.includes(body.access as DeployAccess) || (body.room !== undefined && (typeof body.room !== "string" || !/^[0-9a-f]{32}$/.test(body.room)))) return json({ error: "invalid_access" }, 400);
      const meter = await meterFor();
      const result = await meter.changeAccess(person.user, body.access as DeployAccess, body.room as string | undefined);
      if (!result.ok) return json({ error: "not_project_owner" }, 403);
      if (body.access === "public" && result.before !== "public") {
        const url = await meter.previewUrl();
        if (url) await scanAfter(ctx, scanPreview(env, url));
      }
      return json({ access: body.access, before: result.before }, 200);
    }
    if (rollback) {
      // A rollback republishes earlier files, so a block refuses it as it does a deploy. It makes
      // no new upload, so it isn't counted against the day's deploys.
      if (await account.deployBlocked()) return json({ error: "blocked" }, 403);
      if (!(await account.liveDeploys()).includes(project)) return json({ error: "nothing_live" }, 404);
      // Through the preview's meter: the upload before a paused page is the site it stopped
      // serving, so a paused or taken-down preview is never rolled back onto it unpaid.
      const back = await (await meterFor()).rollBack(name);
      if (!back.ok) return json({ error: back.error, price_credits: DEPLOY_CREDITS_PER_MONTH }, 402);
      return back.url ? json({ url: back.url }, 200) : json({ error: "no_previous" }, 409);
    }
    if (request.method === "DELETE") {
      await takeDown(env, name);
      await account.setDeployLive(project, false);
      await (await meterFor()).takenDown();
      return json({ ok: true }, 200);
    }
    // Refused before the body is read, so an oversized upload never fills the Worker's memory.
    const header = request.headers.get("content-length") ?? "";
    if (!/^\d{1,12}$/.test(header)) return json({ error: "length_required" }, 411);
    const length = Number(header);
    if (length > MAX_BODY_BYTES) return json({ error: "bundle_too_large" }, 413);
    const readBody = await jsonWithin<{ room?: unknown }>(request, MAX_BODY_BYTES);
    // The same answer as the declared-length check above, which the Mac explains.
    if (readBody instanceof Response) return json({ error: "bundle_too_large" }, 413);
    const body = readBody.body;
    const room = body?.room;
    if (room !== undefined && (typeof room !== "string" || !/^[0-9a-f]{32}$/.test(room))) return json({ error: "invalid_room" }, 400);
    if (typeof room === "string" && !await env.ROOMS.get(env.ROOMS.idFromName(room)).canViewDeploy(person.user, person.user)) return json({ error: "not_project_owner" }, 403);
    const parsed = await parseBundle(body);
    if ("error" in parsed) return json({ error: parsed.error, ...(parsed.path ? { path: parsed.path } : {}) }, parsed.status);
    // A project's own code runs only where the dispatcher limits it and checks its egress.
    if (parsed.worker && !hostsWorkers(env)) return json({ error: "workers_not_hosted" }, 409);
    const meter = await meterFor();
    const storedNamespace = await meter.namespaceConfig();
    const existingState = (await meter.status()).state;
    if (storedNamespace !== (env.DEPLOY_DISPATCH_NAMESPACE ?? null)
      && (existingState === "live" || existingState === "paused" || (await meter.namespaceScripts()).length > 0)) {
      return json({ error: "take_down_before_hosting_change" }, 409);
    }
    if (env.DEPLOY_DISPATCH_NAMESPACE) {
      // Before anything is charged: delete what earlier failed uploads left past their lease, and
      // stop adding more while an outage keeps Cloudflare from confirming or deleting them. Two
      // overlapping deploys can both pass this check; the Mac sends one at a time, so that is accepted.
      for (const script of (await meter.namespaceLeftovers()).expired) {
        try { await takeDown(env, script); await meter.namespaceDeleted(script); }
        catch { console.error("leftover namespace upload cleanup failed"); }
      }
      const left = await meter.namespaceLeftovers();
      if (left.expired.length + left.leased.length >= MAX_RETAINED_UPLOADS) {
        console.error("deploy refused: too many unconfirmed namespace uploads");
        return json({ error: "cloudflare_failed" }, 502);
      }
    }
    const quota = await account.reserveDeploy(project, new Date().toISOString().slice(0, 10));
    if (!quota.ok) return json({ error: quota.error }, quota.error === "blocked" ? 403 : 429);
    let paid;
    try {
      paid = await meter.beforeDeploy(person.user, project, name, Date.now(), room as string | undefined);
    } catch (e) {
      if (!quota.was_live) await account.setDeployLive(project, false);
      console.error("deploy charge failed", e instanceof Error ? e.message : e);
      return json({ error: "credits_unavailable" }, 502);
    }
    if (!paid.ok) {
      if (!quota.was_live) await account.setDeployLive(project, false);
      return json({ error: paid.error, price_credits: DEPLOY_CREDITS_PER_MONTH }, paid.error === "not_project_owner" ? 403 : paid.error === "billing_hold" ? 409 : 402);
    }
    let url: string;
    const made: { worker: boolean; script?: string; tenant?: string; uncertain?: boolean } = { worker: false };
    try {
      const org = env.DEPLOY_DISPATCH_NAMESPACE && typeof room === "string" ? await env.ROOMS.get(env.ROOMS.idFromName(room)).deployOrganization(person.user) : null;
      url = await upload(env, name, parsed.files, made, { user: person.user, project, org }, parsed.worker);
      if (env.DEPLOY_DISPATCH_NAMESPACE) {
        const retired = await meter.namespaceUploaded(made.script!, made.tenant!, env.DEPLOY_DISPATCH_NAMESPACE, room as string | undefined);
        if (!retired) throw new Error("namespace upload expired");
        for (const script of retired) {
          try { await takeDown(env, script); await meter.namespaceDeleted(script); }
          catch { console.error("retired namespace version cleanup failed"); }
        }
      } else await meter.commitRoom(room as string | undefined);
      await meter.markGuarded(url);
    } catch (e) {
      const uncertainUpload = made.uncertain === true;
      // A first upload can fail after Cloudflare made the Worker. Take that down before giving the
      // place back; if the takedown fails too, the place stays taken rather than uncounted. Two
      // overlapping deploys of one new project could take down the other's Worker: the Mac sends
      // one at a time, so that race is accepted.
      // The meter goes back to its state before only when Cloudflare is known to serve what it
      // did before: the upload stopped before the Worker was written, or the half-made one is gone.
      // Otherwise it stays live with its renewal armed, so whatever is up is paid for or paused.
      const revert = async () => {
        try {
          await meter.uploadFailed(paid.was);
        } catch (failed) {
          console.error("deploy meter revert failed", failed instanceof Error ? failed.message : failed);
        }
      };
      // A redeploy keeps its place, unless a block landed during the upload: the sweep may have
      // run before this upload re-created the Worker.
      if (made.script && env.DEPLOY_DISPATCH_NAMESPACE && !uncertainUpload) {
        try { await meter.namespaceAbandoned(made.script); }
        catch { console.error("namespace abandonment recording failed"); }
      }
      try {
        const blocked = quota.was_live && await account.deployBlocked();
        if (blocked) {
          await meter.takenDown();
          await account.setDeployLive(project, false);
        }
        // An immutable upload that never became current can be deleted without touching
        // the serving build. A failed PUT may still have created the new script.
        if (env.DEPLOY_DISPATCH_NAMESPACE && made.worker && made.script
          && (await meter.namespaceTarget())?.script !== made.script) {
          await takeDown(env, made.script);
          // An aborted PUT can finish at Cloudflare after this delete. Keep its lease
          // and listing so a later sweep deletes it again after that uncertainty window.
          if (!uncertainUpload) await meter.namespaceDeleted(made.script);
          made.worker = false;
        }
        if (!quota.was_live || blocked) {
          // A blocked redeploy's Worker is taken down whether or not this upload rewrote it.
          if (made.worker || blocked) await takeDown(env, blocked ? name : made.script ?? name);
          await account.setDeployLive(project, false);
          if (!quota.was_live) await revert();
        } else if (!made.worker) await revert();
      } catch (cleanup) {
        console.error("deploy cleanup failed", cleanup instanceof CloudflareError ? cleanup.message : cleanup);
      }
      throw e;
    }
    // A block that landed while this upload ran: its sweep may have missed this Worker.
    if (await account.deployBlocked()) {
      await takeDown(env, name);
      await meter.takenDown();
      await account.setDeployLive(project, false);
      return json({ error: "blocked" }, 403);
    }
    // A Permissioned preview shows an anonymous scanner only its sign-in refusal: it is scanned
    // when it is made Public instead.
    if (await meter.access() === "public") await scanAfter(ctx, scanPreview(env, url));
    return json({ url }, 200);
  } catch (e) {
    const unverified = noVerifiedEmail(e);
    if (unverified) return unverified;
    console.error("deploy failed", e instanceof CloudflareError ? e.message : e);
    return json({ error: "cloudflare_failed" }, 502);
  }
}
