import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { importPKCS8, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";
import { pacificDayEnd } from "../src/visitorDay";
import { DEPLOY_CREDITS_PER_MONTH, DEPLOY_PERIOD_MS, RENEW_RETRY_MS } from "../src/deployMeter";
import { UNITS_PER_CREDIT } from "../src/credits";
import { previewName } from "../../hosting/src/dispatcher";
import { DEPLOYS_PER_DAY, LIVE_PREVIEWS, MAX_RETAINED_UPLOADS, REPORT_URL, MAX_BODY_BYTES, MAX_BUNDLE_BYTES, MAX_FILES, extension, parseBundle, scriptName, takeDownAll, typeOf, upload } from "../src/deploy";
import { signedUp } from "./signedUp";

const API = "https://cf.test/client/v4";
const ACCOUNT = "acct123";
let settings: Env;
let subject: string;
let bearer: string;
let user = 0;
let calls: { method: string; path: string; auth: string; body: unknown }[];
let fail: ((path: string, method: string) => number | null) | null;
let buckets: ((hashes: string[]) => string[][]) | null;
let limited: string[];
let allow: boolean;
let during: ((path: string) => Promise<void>) | null = null;
let deployments: { id: string; created_on: string; versions: { version_id: string; percentage: number }[] }[];
let scanAnswer: unknown;
let parts: { key: string; type: string; text: string }[];

const b64 = (s: string) => btoa(s);
const site = (extra: { path: string; data: string }[] = []) => ({ files: [{ path: "/index.html", data: b64("<h1>hi</h1>") }, ...extra] });

beforeEach(async () => {
  calls = [];
  parts = [];
  deployments = [];
  scanAnswer = { uuid: "scan-1", visibility: "unlisted", message: "Submission successful" };
  fail = null;
  buckets = null;
  limited = [];
  allow = true;
  subject = `user_deploy${user++}`;
  settings = {
    ...env,
    DEPLOY_ENABLED: "1",
    DEPLOY_HOSTING_CHECK_KEY: "local-only-test-key-not-a-real-secret",
    DEPLOY_ALLOWED_USERS: `user_other, ${subject}`,
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    CLOUDFLARE_DEPLOY_TOKEN: "cf_test_token",
    CLOUDFLARE_API_URL: API,
    ROOMS_RL: { limit: async ({ key }: { key: string }) => { limited.push(key); return { success: allow }; } },
  } as Env;
  await signedUp(subject);
  bearer = await new SignJWT({ client_id: env.CLERK_AUDIENCE })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
    .setSubject(subject).setIssuer(env.CLERK_ISSUER).setExpirationTime("1h")
    .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(typeof input === "string" ? input : (input as Request).url);
    const path = url.pathname.replace("/client/v4", "") + url.search;
    const method = init?.method ?? "GET";
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    let body: unknown = init?.body;
    if (typeof body === "string") body = JSON.parse(body);
    else if (body instanceof FormData) {
      const form = body;
      if (path.includes("/scripts/")) for (const [key, v] of form.entries()) if (key !== "metadata" && (v as unknown) instanceof Blob) { const part = v as unknown as Blob; parts.push({ key, type: part.type, text: await part.text() }); }
      body = Object.fromEntries([...form.keys()].map((k) => {
        const v = form.get(k);
        return [k, k === "metadata" ? JSON.parse(String(v)) : path.includes("/workers/assets/upload") ? (v as unknown as Blob).type : k === "index.js" ? v : true];
      }));
    }
    calls.push({ method, path, auth, body });
    if (during) await during(path);
    const status = fail?.(path, method);
    if (status) return Response.json({ success: false, errors: [{ code: 10007 }] }, { status });
    const ok = (result: unknown) => Response.json({ success: true, result });
    if (path.endsWith("/assets-upload-session")) {
      const manifest = (body as { manifest: Record<string, { hash: string }> }).manifest;
      const hashes = Object.values(manifest).map((m) => m.hash);
      return ok({ jwt: "upload-jwt", buckets: buckets ? buckets(hashes) : [hashes] });
    }
    if (path.includes("/workers/assets/upload")) {
      // Cloudflare answers the completion token only for the upload that finishes the set.
      const last = calls.filter((c) => c.path.includes("/workers/assets/upload")).length === (buckets ? buckets(["a", "b"]).length : 1);
      return ok(last ? { jwt: "completion-jwt" } : null);
    }
    if (path === `/accounts/${ACCOUNT}/workers/subdomain`) return ok({ subdomain: "yoke-acct" });
    if (path.endsWith("/deployments") && method === "GET") return ok({ deployments });
    if (path.includes("/versions/")) {
      const name = path.split("/scripts/")[1]!.split("/")[0]!;
      return ok({ resources: { bindings: [{ name: "YOKE_ACCESS", type: "service", service: "yoke-relay-staging" }, { name: "YOKE_PREVIEW", type: "plain_text", text: name }] } });
    }
    if (path.endsWith("/urlscanner/v2/scan")) return Response.json(scanAnswer);
    return ok(null);
  });
});

afterEach(() => { during = null; vi.restoreAllMocks(); });

function call(method: string, project: string, body?: unknown, auth: string | null = bearer, length?: string | null) {
  const text = body === undefined ? undefined : JSON.stringify(body);
  const headers: Record<string, string> = { ...(auth === null ? {} : { authorization: `Bearer ${auth}` }), "content-type": "application/json" };
  if (text !== undefined && length !== null) headers["content-length"] = length ?? String(new TextEncoder().encode(text).length);
  return worker.fetch(new Request(`https://relay.test/api/deploys/${project}`, { method, headers, ...(text === undefined ? {} : { body: text }) }), settings);
}

const metadataOf = () => (calls.find((c) => c.method === "PUT")!.body as { metadata: { assets: { jwt: string } } }).metadata;

describe("access routes", () => {
  it("keeps the old room and grants after a failed upload, then closes sharing on a successful redeploy", async () => {
    const room = "a".repeat(32), next = "b".repeat(32);
    for (const id of [room, next]) await settings.ROOMS.get(settings.ROOMS.idFromName(id)).init("org_deploy", subject, { role: "org:admin", name: "Owner", email: "" }, "project", id, true);
    expect((await call("POST", "scope", { ...site(), room: 42 })).status).toBe(400);
    expect(calls).toHaveLength(0);
    expect((await call("POST", "scope", { ...site(), room })).status).toBe(200);
    const name = await scriptName(subject, "scope");
    const meter = settings.DEPLOY_METERS.get(settings.DEPLOY_METERS.idFromName(name));
    const grant = await meter.issueGrant(subject);
    const session = await meter.exchangeGrant(grant!);
    fail = path => path.endsWith("/assets-upload-session") ? 500 : null;
    expect((await call("POST", "scope", { ...site(), room: next })).status).toBe(502);
    await runInDurableObject(meter, async (_, state) => { expect(await state.storage.get("access_room")).toBe(room); });
    expect(await meter.checkAccess(session!)).toBe(true);
    fail = null;
    expect((await call("POST", "scope", site())).status).toBe(200);
    await runInDurableObject(meter, async (_, state) => { expect(await state.storage.get("access_room")).toBeUndefined(); });
    expect(await meter.checkAccess(session!)).toBe(false);
  });
  it("reads and switches access, validates input, issues an owner grant, and respects a block", async () => {
    expect((await call("POST", "access-site", site())).status).toBe(200);
    expect(await (await call("GET", "access-site/access")).json()).toEqual({ access: "permissioned" });
    expect(await (await call("PUT", "access-site/access", { access: "public" })).json()).toEqual({ access: "public", before: "permissioned" });
    expect(await (await call("GET", "access-site/access")).json()).toEqual({ access: "public" });
    expect((await call("PUT", "access-site/access", { access: ["public"] })).status).toBe(400);
    expect((await call("PUT", "access-site/access", { access: "permissioned", room: "f".repeat(32) })).status).toBe(403);
    expect((await call("POST", "access-site/grant")).status).toBe(200);
    expect((await call("POST", "access-site/grant?brief=1")).status).toBe(200);
    const meter = settings.DEPLOY_METERS.get(settings.DEPLOY_METERS.idFromName(await scriptName(subject, "access-site")));
    await runInDurableObject(meter, async (_, state) => {
      expect((await state.storage.get<{ brief?: boolean }[]>("access_grants"))!.map(g => g.brief)).toEqual([false, true]);
    });
    allow = false;
    expect((await call("POST", "access-site/grant")).status).toBe(429);
    expect((await worker.fetch(new Request(`https://relay.test/api/preview-grants/${await scriptName(subject, "access-site")}`, { method: "POST", headers: { authorization: `Bearer ${bearer}` } }), settings)).status).toBe(429);
    allow = true;
    expect((await call("POST", "access-site/grant", undefined, null)).status).toBe(401);
    await settings.CREDITS.get(settings.CREDITS.idFromName(subject)).setDeployBlocked(true);
    expect((await call("PUT", "access-site/access", { access: "permissioned" })).status).toBe(403);
  });

  it("refuses access switches on legacy previews until redeployed and fails closed on missing access config", async () => {
    expect((await call("PUT", "legacy/access", { access: "public" })).status).toBe(409);
    expect(await (await call("GET", "legacy/access")).json()).toEqual({ access: null });
    settings.DEPLOY_ACCESS_SERVICE = undefined;
    const account = settings.CREDITS.get(settings.CREDITS.idFromName(subject));
    await account.open(true);
    const before = (await account.account()).balance_units;
    expect((await call("POST", "missing-config", site())).status).toBe(503);
    expect((await account.account()).balance_units).toBe(before);
    expect(calls).toHaveLength(0);
  });
});

describe("namespace hosting", () => {
  it("removes all namespace versions when a failed redeploy races with a block", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    expect((await call("POST", "blocked-race", site())).status).toBe(200);
    expect((await call("POST", "blocked-race", site())).status).toBe(200);
    const name = await scriptName(subject, "blocked-race");
    const meter = settings.DEPLOY_METERS.get(settings.DEPLOY_METERS.idFromName(name));
    const previous = await meter.namespaceScripts(); expect(previous).toHaveLength(2);
    const account = settings.CREDITS.get(settings.CREDITS.idFromName(subject));
    during = async () => { if (calls.at(-1)?.method === "PUT") await account.setDeployBlocked(true); };
    fail = (_, method) => method === "PUT" ? 400 : null;
    calls = [];
    expect((await call("POST", "blocked-race", site())).status).toBe(502);
    for (const script of previous) expect(calls.some(c => c.method === "DELETE" && c.path.includes(script))).toBe(true);
    expect(await meter.namespaceScripts()).toEqual([]); expect(await meter.namespaceConfig()).toBeNull();
    expect((await meter.status()).state).toBe("down"); expect(await account.liveDeploys()).toEqual([]);
  });
  it.each(["timeout", "gateway"])("retains the cleanup lease for a blocked uncertain %s upload", async kind => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects"; settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    expect((await call("POST", "blocked-uncertain", site())).status).toBe(200);
    const meter = settings.DEPLOY_METERS.get(settings.DEPLOY_METERS.idFromName(await scriptName(subject, "blocked-uncertain")));
    const account = settings.CREDITS.get(settings.CREDITS.idFromName(subject));
    during = async () => { if (calls.at(-1)?.method === "PUT") { await account.setDeployBlocked(true); if (kind === "timeout") throw new DOMException("timed out", "TimeoutError"); } };
    fail = (_, method) => method === "PUT" ? 500 : null; calls = [];
    expect((await call("POST", "blocked-uncertain", site())).status).toBe(502);
    const attempted = calls.find(c => c.method === "PUT")!.path.split("/").pop()!;
    expect(await meter.namespaceScripts()).toEqual([attempted]); expect(await meter.namespaceConfig()).toBe("projects");
    expect((await meter.status()).state).toBe("down"); expect(await account.liveDeploys()).toEqual([]);
    await runInDurableObject(meter, async (_, state) => {
      expect(await state.storage.get("namespace_pending")).toEqual([{ script: attempted, expires: expect.any(Number) }]);
      expect(await state.storage.getAlarm()).toBeNull();
      await state.storage.put("namespace_pending", [{ script: attempted, expires: Date.now() - 1 }]);
    });
    during = null; fail = null; calls = [];
    expect((await call("DELETE", "blocked-uncertain")).status).toBe(200);
    expect(calls.some(c => c.method === "DELETE" && c.path.includes(attempted))).toBe(true);
    expect(await meter.namespaceScripts()).toEqual([]); expect(await meter.namespaceConfig()).toBeNull();
  });
  it("stops a blocked preview's renewal even when failed-upload cleanup cannot delete", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects"; settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    expect((await call("POST", "blocked-delete-fails", site())).status).toBe(200);
    const meter = settings.DEPLOY_METERS.get(settings.DEPLOY_METERS.idFromName(await scriptName(subject, "blocked-delete-fails")));
    const account = settings.CREDITS.get(settings.CREDITS.idFromName(subject));
    during = async () => { if (calls.at(-1)?.method === "PUT") await account.setDeployBlocked(true); };
    fail = (_, method) => method === "PUT" ? 400 : method === "DELETE" ? 503 : null;
    expect((await call("POST", "blocked-delete-fails", site())).status).toBe(502);
    expect((await meter.status()).state).toBe("down"); expect(await account.liveDeploys()).toEqual([]);
    await runInDurableObject(meter, async (_, state) => { expect(await state.storage.getAlarm()).toBeNull(); });
    expect((await meter.namespaceScripts()).length).toBeGreaterThan(0);
    during = null; fail = null;
    expect((await call("DELETE", "blocked-delete-fails")).status).toBe(200);
    expect(await meter.namespaceScripts()).toEqual([]);
  });
  it("requires the staging suffix and returns a flat hostname covered by the domain wildcard", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "yoke-user-staging";
    settings.DEPLOY_CONTENT_DOMAIN = "yoke-site.com";
    const account = settings.CREDITS.get(settings.CREDITS.idFromName(subject));
    await account.open(true);
    const before = (await account.account()).balance_units;
    expect((await call("POST", "flat-stage", site())).status).toBe(503);
    expect((await account.account()).balance_units).toBe(before); expect(calls).toHaveLength(0);
    settings.DEPLOY_HOST_SUFFIX = "--staging";
    const response = await call("POST", "flat-stage", site());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ url: `https://flat-stage--${await scriptName(subject, "flat-stage")}--staging.yoke-site.com` });
  });
  it("gives a named product an address the dispatcher routes", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    const { url } = await (await call("POST", "site.3f2a9c41d07be5a1", site())).json<{ url: string }>();
    expect(previewName(new URL(url).host, "users.example.test")).toBe(await scriptName(subject, "site.3f2a9c41d07be5a1"));
  });
  it.each(["timeout", "abort", "network", "gateway", "truncated", "408", "425"])("retains an uncertain %s PUT for cleanup after its lease", async kind => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    during = async () => {
      if (calls.at(-1)?.method !== "PUT") return;
      if (kind === "network") throw new TypeError("connection lost");
      if (kind === "timeout") throw new DOMException("timed out", "TimeoutError");
      if (kind === "abort") throw new DOMException("aborted", "AbortError");
    };
    if (kind === "gateway") fail = (_, method) => method === "PUT" ? 504 : null;
    if (/^\d+$/.test(kind)) fail = (_, method) => method === "PUT" ? Number(kind) : null;
    let truncate = kind === "truncated";
    // Cloudflare answered 200 but the body was cut off, so whether it took the script is unknown.
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const res = await answer(input, init);
      return truncate && init?.method === "PUT" ? new Response('{"success":tr', { status: 200 }) : res;
    });
    expect((await call("POST", "timeout-upload", site())).status).toBe(502);
    const name = await scriptName(subject, "timeout-upload");
    const meter = settings.DEPLOY_METERS.get(settings.DEPLOY_METERS.idFromName(name));
    const attempted = calls.find(c => c.method === "PUT")!.path.split("/").pop()!;
    expect(await meter.namespaceScripts()).toContain(attempted);
    expect(calls.some(c => c.method === "DELETE" && c.path.endsWith(attempted + "?force=true"))).toBe(true);
    during = null;
    fail = null;
    truncate = false;
    await runInDurableObject(meter, async (_, state) => {
      expect(await state.storage.get("namespace_pending")).toEqual([{ script: attempted, expires: expect.any(Number) }]);
      await state.storage.put("namespace_pending", [{ script: attempted, expires: Date.now() - 1 }]);
    });
    calls = [];
    expect((await call("POST", "timeout-upload", site())).status).toBe(200);
    expect(calls.some(c => c.method === "DELETE" && c.path.includes(attempted))).toBe(true);
  });
  it("treats a refused 4xx PUT as certain and forgets its script at once", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects"; settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    expect((await call("POST", "refused-put", site())).status).toBe(200);
    const meter = settings.DEPLOY_METERS.get(settings.DEPLOY_METERS.idFromName(await scriptName(subject, "refused-put")));
    const serving = await meter.namespaceScripts();
    fail = (_, method) => method === "PUT" ? 429 : null;
    expect((await call("POST", "refused-put", site())).status).toBe(502);
    expect(await meter.namespaceScripts()).toEqual(serving);
    await runInDurableObject(meter, async (_, state) => { expect(await state.storage.get("namespace_pending")).toEqual([]); });
  });
  it("deletes an uncertain upload whose lease ran out before the next upload starts", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects"; settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    expect((await call("POST", "sweep-first", site())).status).toBe(200);
    const meter = settings.DEPLOY_METERS.get(settings.DEPLOY_METERS.idFromName(await scriptName(subject, "sweep-first")));
    fail = (_, method) => method === "PUT" ? 504 : method === "DELETE" ? 503 : null; calls = [];
    expect((await call("POST", "sweep-first", site())).status).toBe(502);
    const attempted = calls.find(c => c.method === "PUT")!.path.split("/").pop()!;
    await runInDurableObject(meter, async (_, state) => { await state.storage.put("namespace_pending", [{ script: attempted, expires: Date.now() - 1 }]); });
    fail = null; calls = [];
    expect((await call("POST", "sweep-first", site())).status).toBe(200);
    const swept = calls.findIndex(c => c.method === "DELETE" && c.path.includes(attempted));
    expect(swept).toBeGreaterThanOrEqual(0);
    expect(swept).toBeLessThan(calls.findIndex(c => c.path.endsWith("/assets-upload-session")));
    expect(await meter.namespaceScripts()).not.toContain(attempted);
  });
  it("leaves a leftover upload alone while its lease may still cover a request in flight", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects"; settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    expect((await call("POST", "sweep-leased", site())).status).toBe(200);
    const meter = settings.DEPLOY_METERS.get(settings.DEPLOY_METERS.idFromName(await scriptName(subject, "sweep-leased")));
    fail = (_, method) => method === "PUT" ? 504 : method === "DELETE" ? 503 : null; calls = [];
    expect((await call("POST", "sweep-leased", site())).status).toBe(502);
    const attempted = calls.find(c => c.method === "PUT")!.path.split("/").pop()!;
    fail = null; calls = [];
    expect((await call("POST", "sweep-leased", site())).status).toBe(200);
    expect(calls.some(c => c.method === "DELETE" && c.path.includes(attempted))).toBe(false);
    expect(await meter.namespaceScripts()).toContain(attempted);
  });
  it("stops uploading when retired builds can't be deleted", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects"; settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    fail = (_, method) => method === "DELETE" ? 503 : null;
    for (let i = 0; i < MAX_RETAINED_UPLOADS + 2; i++) expect((await call("POST", "delete-outage", site())).status).toBe(200);
    const meter = settings.DEPLOY_METERS.get(settings.DEPLOY_METERS.idFromName(await scriptName(subject, "delete-outage")));
    expect(await meter.namespaceScripts()).toHaveLength(MAX_RETAINED_UPLOADS + 2);
    calls = [];
    expect((await call("POST", "delete-outage", site())).status).toBe(502);
    expect(calls.some(c => c.method === "PUT")).toBe(false);
    fail = null;
    expect((await call("POST", "delete-outage", site())).status).toBe(200);
    expect(await meter.namespaceScripts()).toHaveLength(2);
  });
  it("stops uploading while a sustained outage leaves too many uncertain uploads, then recovers", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects"; settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    expect((await call("POST", "outage", site())).status).toBe(200);
    const meter = settings.DEPLOY_METERS.get(settings.DEPLOY_METERS.idFromName(await scriptName(subject, "outage")));
    const serving = (await meter.namespaceTarget())!.script;
    const expire = () => runInDurableObject(meter, async (_, state) => {
      const pending = await state.storage.get<{ script: string; expires: number }[]>("namespace_pending") ?? [];
      await state.storage.put("namespace_pending", pending.map(p => ({ ...p, expires: Date.now() - 1 })));
    });
    fail = (_, method) => method === "PUT" ? 504 : method === "DELETE" ? 503 : null;
    for (let i = 0; i < MAX_RETAINED_UPLOADS; i++) {
      expect((await call("POST", "outage", site())).status).toBe(502);
      await expire();
    }
    expect(await meter.namespaceScripts()).toHaveLength(MAX_RETAINED_UPLOADS + 1);
    const account = settings.CREDITS.get(settings.CREDITS.idFromName(subject));
    await account.open(true);
    const before = (await account.account()).balance_units;
    calls = [];
    const refused = await call("POST", "outage", site());
    expect(refused.status).toBe(502);
    expect(await refused.json()).toEqual({ error: "cloudflare_failed" });
    expect(calls.some(c => c.method === "PUT" || c.path.endsWith("/assets-upload-session"))).toBe(false);
    expect(await meter.namespaceScripts()).toHaveLength(MAX_RETAINED_UPLOADS + 1);
    expect((await account.account()).balance_units).toBe(before);
    fail = null; calls = [];
    expect((await call("POST", "outage", site())).status).toBe(200);
    const current = (await meter.namespaceTarget())!.script;
    expect((await meter.namespaceScripts()).sort()).toEqual([serving, current].sort());
  });
  it("clears an empty failed namespace before a later legacy deploy and takedown", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    fail = (_, method) => method === "PUT" ? 400 : null;
    expect((await call("POST", "empty-plane", site())).status).toBe(502);
    fail = null;
    settings.DEPLOY_DISPATCH_NAMESPACE = undefined;
    settings.DEPLOY_CONTENT_DOMAIN = undefined;
    expect((await call("POST", "empty-plane", site())).status).toBe(200);
    calls = [];
    expect((await call("DELETE", "empty-plane")).status).toBe(200);
    expect(calls.find(c => c.method === "DELETE")?.path).toContain("/workers/scripts/");
  });
  it("rejects an expired pending publisher and reclaims its abandoned script", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    expect((await call("POST", "expired-upload", site())).status).toBe(200);
    const name = await scriptName(subject, "expired-upload");
    const meter = settings.DEPLOY_METERS.get(settings.DEPLOY_METERS.idFromName(name));
    const pending = name + "-v" + "f".repeat(20);
    await meter.namespacePending(pending, "projects");
    await runInDurableObject(meter, async (_, state) => {
      await state.storage.put("namespace_pending", [{ script: pending, expires: Date.now() - 1 }]);
    });
    await expect(meter.namespaceUploaded(pending, "a".repeat(20), "projects")).resolves.toBeNull();
    calls = [];
    expect((await call("POST", "expired-upload", site())).status).toBe(200);
    expect(calls.some(c => c.method === "DELETE" && c.path.includes(pending))).toBe(true);
  });
  it("requires takedown before switching a live legacy preview to a namespace", async () => {
    expect((await call("POST", "switch-plane", site())).status).toBe(200);
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    calls = [];
    expect((await call("POST", "switch-plane", site())).status).toBe(409);
    expect(calls).toHaveLength(0);
    expect((await call("DELETE", "switch-plane")).status).toBe(200);
    expect(calls.find(c => c.method === "DELETE")?.path).toContain("/workers/scripts/");
    expect((await call("POST", "switch-plane", site())).status).toBe(200);
  });
  it("does not retire another deploy's in-flight namespace upload", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    expect((await call("POST", "overlap", site())).status).toBe(200);
    const name = await scriptName(subject, "overlap");
    const meter = settings.DEPLOY_METERS.get(settings.DEPLOY_METERS.idFromName(name));
    const pending = name + "-v" + "f".repeat(20);
    await meter.namespacePending(pending, "projects");
    calls = [];
    expect((await call("POST", "overlap", site())).status).toBe(200);
    expect(calls.some(c => c.method === "DELETE" && c.path.includes(pending))).toBe(false);
    expect(await meter.namespaceScripts()).toContain(pending);
    await meter.namespaceUploaded(pending, "a".repeat(20), "projects");
    expect((await meter.namespaceTarget())?.script).toBe(pending);
  });
  it("tracks failed upload cleanup and retries every retired version", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    expect((await call("POST", "retry-cleanup", site())).status).toBe(200);
    const name = await scriptName(subject, "retry-cleanup");
    const meter = settings.DEPLOY_METERS.get(settings.DEPLOY_METERS.idFromName(name));
    fail = (_, method) => method === "PUT" ? 400 : method === "DELETE" ? 500 : null;
    expect((await call("POST", "retry-cleanup", site())).status).toBe(502);
    const pending = calls.filter(c => c.method === "PUT").at(-1)!.path.split("/").pop()!;
    expect(await meter.namespaceScripts()).toContain(pending);
    fail = (_, method) => method === "DELETE" ? 500 : null;
    expect((await call("POST", "retry-cleanup", site())).status).toBe(200);
    expect(await meter.namespaceScripts()).toContain(pending);
    fail = null;
    calls = [];
    expect((await call("POST", "retry-cleanup", site())).status).toBe(200);
    expect(calls.some(c => c.method === "DELETE" && c.path.includes(pending))).toBe(true);
    expect(await meter.namespaceScripts()).not.toContain(pending);
    expect(await meter.namespaceScripts()).toHaveLength(2);
  });
  it("requires a hosting check key before charging", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    settings.DEPLOY_HOSTING_CHECK_KEY = undefined;
    const account = settings.CREDITS.get(settings.CREDITS.idFromName(subject));
    await account.open(true);
    const before = (await account.account()).balance_units;
    expect((await call("POST", "no-key", site())).status).toBe(503);
    expect((await account.account()).balance_units).toBe(before);
    expect(calls).toHaveLength(0);
  });
  it("takes a legacy preview down by its stored plane after namespace configuration changes", async () => {
    expect((await call("POST", "legacy-plane", site())).status).toBe(200);
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    calls = [];
    expect((await call("DELETE", "legacy-plane")).status).toBe(200);
    expect(calls.find(c => c.method === "DELETE")?.path).toBe(`/accounts/${ACCOUNT}/workers/scripts/${await scriptName(subject, "legacy-plane")}?force=true`);
  });
  it("removes a failed immutable redeploy without deleting the serving build", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    expect((await call("POST", "failed-version", site())).status).toBe(200);
    const name = await scriptName(subject, "failed-version");
    const meter = settings.DEPLOY_METERS.get(settings.DEPLOY_METERS.idFromName(name));
    const serving = await meter.namespaceTarget();
    calls = [];
    fail = (_, method) => method === "PUT" ? 400 : null;
    expect((await call("POST", "failed-version", site())).status).toBe(502);
    const attempted = calls.find(c => c.method === "PUT")!.path;
    expect(calls.some(c => c.method === "DELETE" && c.path === attempted + "?force=true")).toBe(true);
    expect(await meter.namespaceTarget()).toEqual(serving);
  });
  it("uploads only assets in the namespace, tags verified tenancy and keeps two versions for rollback", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    const response = await call("POST", "namespace-site", site());
    expect(response.status).toBe(200);
    const name = await scriptName(subject, "namespace-site");
    const url = `https://namespace-site--${name}.users.example.test`;
    expect(await response.json()).toEqual({ url });
    const firstUpload = calls.find(c => c.method === "PUT")!;
    expect(firstUpload.path).toMatch(new RegExp(`/dispatch/namespaces/projects/scripts/${name}-v[a-f0-9]{20}$`));
    const metadata = (firstUpload.body as { metadata: { bindings: unknown[]; tags: string[] } }).metadata;
    expect(metadata.bindings).toEqual([{ type: "assets", name: "ASSETS" }]);
    expect(metadata.tags).toEqual([expect.stringMatching(/^org-[a-f0-9]{20}$/), `project-${name.slice(4)}`]);
    expect(calls.some(c => c.path.endsWith("/subdomain"))).toBe(false);
    const meter = settings.DEPLOY_METERS.get(settings.DEPLOY_METERS.idFromName(name));
    const first = await meter.namespaceTarget();
    expect(first?.script).toMatch(new RegExp(`^${name}-v[a-f0-9]{20}$`));
    expect((await call("POST", "namespace-site", site())).status).toBe(200);
    const second = await meter.namespaceTarget();
    expect(second?.script).not.toBe(first?.script);
    expect(await (await call("POST", "namespace-site/rollback")).json()).toEqual({ url });
    expect((await meter.namespaceTarget())?.script).toBe(first?.script);
    expect((await call("POST", "namespace-site/rollback")).status).toBe(200);
    expect((await meter.namespaceTarget())?.script).toBe(second?.script);
    expect((await call("POST", "namespace-site", site())).status).toBe(200);
    expect(await meter.namespaceScripts()).toHaveLength(2);
    expect(calls.some(c => c.method === "DELETE" && c.path.includes(first!.script))).toBe(true);
    expect((await call("DELETE", "namespace-site")).status).toBe(200);
    expect(await meter.namespaceScripts()).toHaveLength(0);
    expect((await worker.fetch(new Request(`https://relay.internal/api/preview-access/${name}`), settings)).status).toBe(404);
  });

  it("uploads a Worker project's own modules, settings, variables and assets binding into the namespace", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    const response = await call("POST", "worker-app", { files: [{ path: "/logo.svg", data: b64("<svg/>") }], worker: workerCode() });
    expect(response.status).toBe(200);
    const name = await scriptName(subject, "worker-app");
    expect(await response.json()).toEqual({ url: `https://worker-app--${name}.users.example.test` });
    const put = calls.find(c => c.method === "PUT")!;
    expect(put.path).toMatch(new RegExp(`/dispatch/namespaces/projects/scripts/${name}-v[a-f0-9]{20}$`));
    expect((put.body as { metadata: unknown }).metadata).toEqual({
      main_module: "worker.js",
      compatibility_date: "2026-11-01",
      compatibility_flags: ["nodejs_compat"],
      tags: [expect.stringMatching(/^org-[a-f0-9]{20}$/), `project-${name.slice(4)}`],
      bindings: [{ type: "assets", name: "STATIC" }, { type: "plain_text", name: "GREETING", text: "hi" }],
      assets: { jwt: "completion-jwt", config: { html_handling: "auto-trailing-slash", not_found_handling: "single-page-application", run_worker_first: false } },
    });
    expect(parts).toEqual([
      { key: "worker.js", type: "application/javascript+module", text: "export default { fetch() { return new Response('hi'); } };" },
      { key: "chunks/lib.js", type: "application/javascript+module", text: "export const x = 1;" },
      { key: "add.wasm", type: "application/wasm", text: "\u0000asm" },
    ]);
    expect(parts.some(p => p.key === "index.js")).toBe(false);
  });

  it("uploads a Worker's keys as Cloudflare secrets, and keeps, logs and answers with none of them", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    const key = "sk_test_only-the-worker-reads-this";
    const logged: unknown[] = [];
    for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...said) => { logged.push(...said); });
    const worker = workerCode({ assets: {}, secrets: { API_KEY: key } });
    const response = await call("POST", "keyed", { files: [], worker });
    expect(response.status).toBe(200);
    const answers = [await response.text(), await (await call("GET", "keyed")).text()];
    const put = calls.find(c => c.method === "PUT")!;
    expect((put.body as { metadata: { bindings: unknown } }).metadata.bindings).toEqual([
      { type: "plain_text", name: "GREETING", text: "hi" }, { type: "secret_text", name: "API_KEY", text: key },
    ]);
    // Only that request carries it.
    expect(JSON.stringify(calls.filter(c => c !== put))).not.toContain(key);
    fail = (_path, method) => method === "PUT" ? 400 : null;
    const refused = await call("POST", "keyed", { files: [], worker });
    expect(refused.status).toBe(502);
    answers.push(await refused.text());
    fail = null;
    const clash = await call("POST", "keyed", { files: [], worker: { ...worker, vars: { API_KEY: "x" } } });
    expect(clash.status).toBe(400);
    answers.push(await clash.text());
    expect(answers.join()).not.toContain(key);
    expect(logged.map(String).join()).toContain("deploy failed");
    expect(logged.map(l => typeof l === "string" ? l : JSON.stringify(l) + String(l)).join()).not.toContain(key);
    for (const [space, id] of [[settings.DEPLOY_METERS, await scriptName(subject, "keyed")], [settings.CREDITS, subject]] as const) {
      const kept = await runInDurableObject(space.get(space.idFromName(id)) as DurableObjectStub, async (_object, state) => {
        const tables = [...state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'")];
        return JSON.stringify([[...await state.storage.list()], tables.map(t => [...state.storage.sql.exec(`SELECT * FROM "${t.name}"`)])]);
      });
      expect(kept.length).toBeGreaterThan(20);
      expect(kept).not.toContain(key);
    }
  });

  it("uploads a Worker project with no static files without opening an assets session", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    const code = workerCode({ assets: {}, vars: {} });
    expect((await call("POST", "api-only", { files: [], worker: code })).status).toBe(200);
    expect(calls.some(c => c.path.includes("assets"))).toBe(false);
    const metadata = (calls.find(c => c.method === "PUT")!.body as { metadata: Record<string, unknown> }).metadata;
    expect(metadata.bindings).toEqual([]);
    expect("assets" in metadata).toBe(false);
  });

  it("says in a preview's status whether this relay hosts Worker projects", async () => {
    const workers = async () => {
      const said = await (await call("GET", "w")).json<{ workers: boolean; worker_secrets: boolean }>();
      expect(said.worker_secrets).toBe(said.workers);
      return said.workers;
    };
    expect(await workers()).toBe(false);
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    expect(await workers()).toBe(false);
    // Hosting half set up: the deploy route takes no Worker project either, before reading it.
    const account = settings.CREDITS.get(settings.CREDITS.idFromName(subject));
    await account.open(true);
    const before = (await account.account()).balance_units;
    const seen = calls.length;
    const half = await call("POST", "w-half", { files: [], worker: workerCode({ assets: {} }) });
    expect(half.status).toBe(503);
    expect(await half.json()).toEqual({ error: "hosting_not_configured" });
    expect(calls).toHaveLength(seen);
    expect((await account.account()).balance_units).toBe(before);
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    expect(await workers()).toBe(true);
    // The deploy route takes a Worker project exactly when the status says so.
    expect((await call("POST", "w", { files: [], worker: workerCode({ assets: {} }) })).status).toBe(200);
    settings.DEPLOY_DISPATCH_NAMESPACE = undefined; settings.DEPLOY_CONTENT_DOMAIN = undefined;
    expect(await workers()).toBe(false);
    expect((await call("POST", "w2", { files: [], worker: workerCode({ assets: {} }) })).status).toBe(409);
  });

  it("refuses a Worker project where previews aren't isolated in a namespace, before charging", async () => {
    const account = settings.CREDITS.get(settings.CREDITS.idFromName(subject));
    await account.open(true);
    const before = (await account.account()).balance_units;
    const response = await call("POST", "legacy-worker", { files: [], worker: workerCode({ assets: {} }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "workers_not_hosted" });
    expect(calls).toHaveLength(0);
    expect((await account.account()).balance_units).toBe(before);
  });

  it("refuses a same-origin user-content domain and malformed namespace before publishing", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    settings.DEPLOY_CONTENT_DOMAIN = "users.yoke.is";
    const account = settings.CREDITS.get(settings.CREDITS.idFromName(subject));
    await account.open(true);
    const before = (await account.account()).balance_units;
    expect((await call("POST", "bad-domain", site())).status).toBe(503);
    expect(calls).toHaveLength(0);
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    settings.DEPLOY_DISPATCH_NAMESPACE = "../other";
    expect((await call("POST", "bad-namespace", site())).status).toBe(503);
    expect(calls).toHaveLength(0);
    settings.DEPLOY_DISPATCH_NAMESPACE = undefined;
    expect((await call("POST", "incomplete-config", site())).status).toBe(503);
    expect((await account.account()).balance_units).toBe(before);
  });
});

function workerCode(over: Record<string, unknown> = {}) {
  return {
    main: "worker.js",
    modules: [
      { name: "worker.js", data: b64("export default { fetch() { return new Response('hi'); } };") },
      { name: "chunks/lib.js", data: b64("export const x = 1;") },
      { name: "add.wasm", data: b64("\u0000asm") },
    ],
    compatibility_date: "2026-11-01",
    compatibility_flags: ["nodejs_compat"],
    assets: { binding: "STATIC", not_found_handling: "single-page-application" },
    vars: { GREETING: "hi" },
    ...over,
  };
}

describe("Worker project bundles", () => {
  const files = [{ path: "/logo.svg", data: b64("<svg/>") }];
  const refused = async (worker: unknown, list = files) => { const r = await parseBundle({ files: list, worker }); return "error" in r ? [r.error, r.path] : "taken"; };
  it("takes keys a Worker can read, and none that clash, are empty, too long or too many", async () => {
    const secrets = (over: unknown, more = {}) => refused(workerCode({ secrets: over, ...more }));
    expect(await secrets({ API_KEY: "a", _B2: "é".repeat(2560) })).toBe("taken");
    for (const none of [{}, null]) expect(await secrets(none)).toBe("taken");
    for (const bad of [[], "API_KEY", { "API-KEY": "a" }, { API_KEY: "" }, { API_KEY: 1 }, { API_KEY: { text: "a" } },
      { GREETING: "a" }, { STATIC: "a" }, { API_KEY: "é".repeat(2561) }]) expect(await secrets(bad)).toEqual(["invalid_worker", undefined]);
    const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`K${i}`, "a"]));
    expect(await secrets(many)).toEqual(["too_many_vars", undefined]);
    expect(await secrets(many, { vars: {} })).toBe("taken");
  });

  it("takes a Worker project without an index.html, and with no static files when it binds none", async () => {
    expect(await refused(workerCode())).toBe("taken");
    expect(await refused(workerCode({ assets: {} }), [])).toBe("taken");
  });
  it("refuses module names that leave the bundle or types the upload can't run", async () => {
    const named = (name: string) => workerCode({ main: "worker.js", modules: [{ name: "worker.js", data: b64("x") }, { name, data: b64("y") }] });
    expect(await refused(named("../up.js"))).toEqual(["invalid_module", "../up.js"]);
    expect(await refused(named("a/../b.js"))).toEqual(["invalid_module", "a/../b.js"]);
    expect(await refused(named(".hidden.js"))).toEqual(["invalid_module", ".hidden.js"]);
    expect(await refused(named("/abs.js"))).toEqual(["invalid_module", "/abs.js"]);
    expect(await refused(named("old.cjs"))).toEqual(["invalid_module", "old.cjs"]);
    expect(await refused(named("worker.js.map"))).toEqual(["invalid_module", "worker.js.map"]);
    expect(await refused(named("worker.js"))).toEqual(["invalid_module", "worker.js"]);
    expect(await refused(named("a.constructor"))).toEqual(["invalid_module", "a.constructor"]);
    expect(await refused(named("a.__proto__"))).toEqual(["invalid_module", "a.__proto__"]);
    expect(await refused(named("a.toString"))).toEqual(["invalid_module", "a.toString"]);
    expect(await refused(workerCode({ modules: [{ name: "worker.js", data: "not base64!" }] }))).toEqual(["invalid_data", "worker.js"]);
  });
  it("refuses a main module that isn't one of its JavaScript modules", async () => {
    expect(await refused(workerCode({ main: "other.js" }))).toEqual(["invalid_worker", undefined]);
    expect(await refused(workerCode({ main: "add.wasm" }))).toEqual(["invalid_worker", undefined]);
    expect(await refused(workerCode({ modules: [] }))).toEqual(["invalid_worker", undefined]);
  });
  it("takes plain-text variables only, never a binding to something else", async () => {
    expect(await refused(workerCode({ vars: { KV: { type: "kv_namespace", id: "x" } } }))).toEqual(["invalid_worker", undefined]);
    expect(await refused(workerCode({ vars: { "bad-name": "x" } }))).toEqual(["invalid_worker", undefined]);
    expect(await refused(workerCode({ vars: { STATIC: "clash with the assets binding" } }))).toEqual(["invalid_worker", undefined]);
    expect(await refused(workerCode({ vars: { LONG: "x".repeat(1025) } }))).toEqual(["invalid_worker", undefined]);
    expect(await refused(workerCode({ vars: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`V${i}`, "x"])) }))).toEqual(["too_many_vars", undefined]);
  });
  it("refuses bad settings, an assets binding with no assets, and too many modules", async () => {
    expect(await refused(workerCode({ compatibility_date: "tomorrow" }))).toEqual(["invalid_worker", undefined]);
    expect(await refused(workerCode({ compatibility_date: "2026-19-39" }))).toEqual(["invalid_worker", undefined]);
    expect(await refused(workerCode({ compatibility_date: "2026-02-30" }))).toEqual(["invalid_worker", undefined]);
    expect(await refused(workerCode({ compatibility_date: "2099-01-01" }))).toEqual(["invalid_worker", undefined]);
    expect(await refused(workerCode({ compatibility_flags: ["Bad Flag"] }))).toEqual(["invalid_worker", undefined]);
    expect(await refused(workerCode({ compatibility_flags: ["experimental"] }))).toEqual(["invalid_worker", undefined]);
    expect(await refused(workerCode({ compatibility_flags: ["nodejs_compat_v2", "nodejs_als"] }))).toBe("taken");
    expect(await refused(workerCode({ compatibility_flags: ["nodejs_compat", "nodejs_compat"] }))).toEqual(["invalid_worker", undefined]);
    expect(await refused(workerCode({ compatibility_flags: ["nodejs_compat_v2", "no_nodejs_compat_v2"] }))).toEqual(["invalid_worker", undefined]);
    expect(await refused(workerCode({ assets: { not_found_handling: "everything" } }))).toEqual(["invalid_worker", undefined]);
    expect(await refused(workerCode({ assets: { binding: "env.ASSETS" } }))).toEqual(["invalid_worker", undefined]);
    expect(await refused(workerCode(), [])).toEqual(["invalid_worker", undefined]);
    expect(await refused(workerCode({ modules: Array.from({ length: 101 }, (_, i) => ({ name: `m${i}.js`, data: b64("x") })) }))).toEqual(["too_many_modules", undefined]);
  });
  it("never uploads a Worker project's code outside the namespace, even when called directly", async () => {
    const parsed = await parseBundle({ files: [], worker: workerCode({ assets: {} }) });
    if ("error" in parsed) throw new Error(parsed.error);
    const legacy = { ...settings, DEPLOY_DISPATCH_NAMESPACE: undefined, DEPLOY_ACCESS_SERVICE: "yoke-relay-staging", DEPLOY_LOGIN_ORIGIN: "https://relay.test" };
    await expect(upload(legacy, "ydp-0123456789abcdef0123", parsed.files, undefined, { user: subject, project: "p" }, parsed.worker)).rejects.toThrow("a Worker project needs namespace hosting");
    expect(calls).toHaveLength(0);
  });
  it("counts its modules toward the bundle's 10 MB", async () => {
    const half = "A".repeat(Math.ceil(MAX_BUNDLE_BYTES / 2 / 3) * 4);
    const big = workerCode({ modules: [{ name: "worker.js", data: half }] });
    expect(await refused(big, [{ path: "/a.bin", data: half }])).toEqual(["bundle_too_large", undefined]);
    expect(await refused(big, [{ path: "/a.bin", data: b64("small") }])).toBe("taken");
  });
});

describe("POST /api/deploys/<project>", () => {
  it("uploads the site as a ydp- Worker with its assets and answers its workers.dev URL", async () => {
    const res = await call("POST", "proj_1", site([{ path: "/app.js", data: b64("console.log(1)") }]));
    expect(res.status).toBe(200);
    const name = await scriptName(subject, "proj_1");
    expect(name).toMatch(/^ydp-[0-9a-f]{20}$/);
    expect(await res.json()).toEqual({ url: `https://${name}.yoke-acct.workers.dev` });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST /accounts/${ACCOUNT}/workers/scripts/${name}/assets-upload-session`,
      `POST /accounts/${ACCOUNT}/workers/assets/upload?base64=true`,
      `PUT /accounts/${ACCOUNT}/workers/scripts/${name}`,
      `POST /accounts/${ACCOUNT}/workers/scripts/${name}/subdomain`,
      `GET /accounts/${ACCOUNT}/workers/subdomain`,
    ]);
    // The upload is authorized by the session's JWT; every other call by the account token.
    expect(calls.map((c) => c.auth)).toEqual(["Bearer cf_test_token", "Bearer upload-jwt", "Bearer cf_test_token", "Bearer cf_test_token", "Bearer cf_test_token"]);
    const manifest = (calls[0]!.body as { manifest: Record<string, { size: number }> }).manifest;
    expect(Object.keys(manifest).sort()).toEqual(["/app.js", "/index.html"]);
    expect(manifest["/index.html"]!.size).toBe(11);
    const { metadata } = calls[2]!.body as { metadata: Record<string, unknown> };
    expect(Object.keys(calls[2]!.body as object)).toEqual(["metadata", "index.js"]);
    expect(metadata).toMatchObject({
      main_module: "index.js",
      bindings: [{ type: "assets", name: "ASSETS" },
        { type: "service", name: "YOKE_ACCESS", service: "yoke-relay-staging" },
        { type: "plain_text", name: "YOKE_PREVIEW", text: name },
        { type: "plain_text", name: "YOKE_LOGIN_ORIGIN", text: "https://relay-staging.yoke.is" }],
      // The Worker runs before assets are served, so every page carries Yoke's headers.
      assets: { jwt: "completion-jwt", config: { run_worker_first: true } },
    });
    // The hosting Worker keeps pages out of search and says where to report them.
    const put = calls.find((c) => c.method === "PUT")!;
    const module = await ((put.body as Record<string, Blob>)["index.js"]!).text();
    expect(module).toContain('out.headers.set("x-robots-tag", "noindex")');
    expect(module).toContain(`out.headers.append("link", '<${REPORT_URL}>; rel="report"')`);
    expect(module).toContain("new HTMLRewriter().onDocument({ end(end) { end.append(FOOTER");
    expect(module).toContain("res.status !== 206");
    expect(module).toContain("display:block !important");
    expect(module).toContain(`href=\\"${REPORT_URL}\\"`);
    expect(module).toContain("Report abuse");
  });

  /** Deploys `project` and makes it Public with scanning off, so a test's own deploys are scanned. */
  async function publicPreview(project: string) {
    const kept = settings;
    settings = { ...settings, URL_SCAN_TOKEN: undefined } as Env;
    expect((await call("POST", project, site())).status).toBe(200);
    expect((await call("PUT", `${project}/access`, { access: "public" })).status).toBe(200);
    settings = kept;
    calls = [];
  }

  it("asks the URL Scanner to scan each deploy's preview, unlisted, only when its token is set", async () => {
    const name = await scriptName(subject, "p");
    const url = `https://${name}.yoke-acct.workers.dev`;
    await publicPreview("p");
    expect((await call("POST", "p", site())).status).toBe(200);
    expect(calls.some((c) => c.path.includes("urlscanner")), "off without URL_SCAN_TOKEN").toBe(false);
    settings = { ...settings, URL_SCAN_TOKEN: "scan_token" } as Env;
    calls = [];
    const log = vi.spyOn(console, "log");
    expect(await (await call("POST", "p", site())).json()).toEqual({ url });
    const scans = calls.filter((c) => c.path.includes("urlscanner"));
    expect(scans).toEqual([{ method: "POST", path: `/accounts/${ACCOUNT}/urlscanner/v2/scan`, auth: "Bearer scan_token", body: { url, visibility: "Unlisted" } }]);
    expect(log).toHaveBeenCalledWith("deploy scan submitted", JSON.stringify({ url, scan: "scan-1" }));
  });

  it("answers the deploy before the scan, which the Worker finishes after the response", async () => {
    await publicPreview("p");
    settings = { ...settings, URL_SCAN_TOKEN: "scan_token" } as Env;
    let finishScan!: () => void;
    during = (path) => (path.includes("urlscanner") ? new Promise<void>((r) => { finishScan = r; }) : Promise.resolve());
    const later: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => later.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
    const body = JSON.stringify(site());
    const res = await worker.fetch(new Request("https://relay.test/api/deploys/p", { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", "content-length": String(body.length) }, body }), settings, ctx);
    expect(res.status).toBe(200);
    expect(later).toHaveLength(1);
    finishScan();
    await Promise.all(later);
    expect(calls.filter((c) => c.path.includes("urlscanner"))).toHaveLength(1);
  });

  it("logs a scan that throws or answers without an id, and still publishes", async () => {
    await publicPreview("p");
    settings = { ...settings, URL_SCAN_TOKEN: "scan_token" } as Env;
    const error = vi.spyOn(console, "error");
    during = async (path) => { if (path.includes("urlscanner")) throw new TypeError("network down"); };
    expect((await call("POST", "p", site())).status).toBe(200);
    expect(error).toHaveBeenLastCalledWith("deploy scan failed", "TypeError");
    during = null;
    scanAnswer = { message: "no id" };
    expect((await call("POST", "p", site())).status).toBe(200);
    expect(error).toHaveBeenLastCalledWith("deploy scan answered without an id");
  });

  it("publishes the preview even when the scan is refused", async () => {
    await publicPreview("p");
    settings = { ...settings, URL_SCAN_TOKEN: "scan_token" } as Env;
    const error = vi.spyOn(console, "error");
    for (const status of [409, 429, 500]) {
      fail = (path) => (path.includes("urlscanner") ? status : null);
      const res = await call("POST", "p", site());
      expect([status, res.status]).toEqual([status, 200]);
      expect(error).toHaveBeenLastCalledWith("deploy scan refused", `HTTP ${status}`);
    }
    expect(JSON.stringify(error.mock.calls)).not.toContain("scan_token");
  });

  it("scans a preview when it is made Public, never its sign-in page", async () => {
    settings = { ...settings, URL_SCAN_TOKEN: "scan_token" } as Env;
    const url = `https://${await scriptName(subject, "p")}.yoke-acct.workers.dev`;
    const scans = () => calls.filter((c) => c.path.includes("urlscanner")).map((c) => c.body);
    expect((await call("POST", "p", site())).status).toBe(200);
    expect(scans(), "a Permissioned deploy shows only the sign-in page").toEqual([]);
    const later: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => later.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
    let finishScan!: () => void;
    during = (path) => (path.includes("urlscanner") ? new Promise<void>((r) => { finishScan = r; }) : Promise.resolve());
    const put = (access: string) => worker.fetch(new Request("https://relay.test/api/deploys/p/access", { method: "PUT", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify({ access }) }), settings, ctx);
    expect(await (await put("public")).json(), "answered before the scan finishes").toEqual({ access: "public", before: "permissioned" });
    expect(later).toHaveLength(1);
    finishScan();
    await Promise.all(later);
    during = null;
    expect(scans()).toEqual([{ url, visibility: "Unlisted" }]);
    calls = [];
    expect((await put("public")).status).toBe(200);
    expect(scans(), "already Public: nothing new to scan").toEqual([]);
    expect((await put("permissioned")).status).toBe(200);
    expect(scans(), "switched back to Permissioned").toEqual([]);
    expect((await call("POST", "p", site())).status).toBe(200);
    expect(scans(), "a Permissioned redeploy").toEqual([]);
    expect((await put("public")).status).toBe(200);
    await Promise.all(later);
    expect(scans(), "Public again").toEqual([{ url, visibility: "Unlisted" }]);
  });

  it("gives each person and project its own Worker, never one named by the request", async () => {
    const a = await scriptName("user_a", "p"), b = await scriptName("user_b", "p"), c = await scriptName("user_a", "q");
    expect(new Set([a, b, c]).size).toBe(3);
    expect((await call("POST", "yoke-relay", site())).status).toBe(200);
    expect(calls.every((c) => !/scripts\/yoke-relay/.test(c.path))).toBe(true);
    for (const bad of ["..", "a/b", "x".repeat(65), "a%2Fb", "p.", ".k", "p.k.k", "p.k%2Fb", `p.${"x".repeat(65)}`]) expect((await call("POST", bad, site())).status, bad).toBe(404);
  });

  it("keeps naming a project's Worker as it always has, so previews already up stay reachable", async () => {
    // SHA-256 of "user_1\n01JPROJECT", worked out apart from this code.
    expect(await scriptName("user_1", "01JPROJECT")).toBe("ydp-53595bd6c2e0c281d07d");
  });

  it("refuses unsigned callers, people not on the allowlist, and every caller while switched off", async () => {
    expect((await call("POST", "p", site(), null)).status).toBe(401);
    expect((await call("POST", "p", site(), "forged")).status).toBe(401);
    settings.DEPLOY_ALLOWED_USERS = "user_other";
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const refused = await call("POST", "p", site());
    expect(refused.status).toBe(403);
    // The verified id is logged so it can be added, and never answered.
    expect(log).toHaveBeenCalledWith("deploy refused: not on the allowlist", JSON.stringify({ user: subject }));
    expect(await refused.text()).not.toContain(subject);
    // Refused even while deploys are off, or with no allowlist at all, so the first try still logs.
    settings.DEPLOY_ENABLED = "0";
    settings.DEPLOY_ALLOWED_USERS = undefined;
    expect((await call("POST", "p", site())).status).toBe(403);
    expect(log).toHaveBeenCalledTimes(2);
    log.mockRestore();
    settings.DEPLOY_ENABLED = "1";
    settings.DEPLOY_ALLOWED_USERS = subject;
    settings.DEPLOY_ENABLED = "0";
    expect((await call("POST", "p", site())).status).toBe(503);
    settings.DEPLOY_ENABLED = "1";
    settings.CLOUDFLARE_DEPLOY_TOKEN = undefined;
    expect((await call("POST", "p", site())).status).toBe(503);
    expect(calls).toEqual([]);
    expect((await call("PUT", "p")).status).toBe(405);
  });

  it("refuses bad bundles before calling Cloudflare, naming the file it couldn't take", async () => {
    expect((await call("POST", "p", { files: [] })).status).toBe(400);
    expect(await (await call("POST", "p", { files: [{ path: "/a.html", data: b64("x") }] })).json()).toEqual({ error: "no_index_html" });
    const traversal = await call("POST", "p", site([{ path: "/../etc", data: b64("x") }]));
    expect([traversal.status, await traversal.json()]).toEqual([400, { error: "invalid_path", path: "/../etc" }]);
    expect(await (await call("POST", "p", site([{ path: "/my image.png", data: b64("x") }]))).json()).toEqual({ error: "invalid_path", path: "/my image.png" });
    expect((await call("POST", "p", site([{ path: "/index.html", data: b64("dup") }]))).status).toBe(400);
    // Only canonical, padded base64: what Cloudflare hashes is exactly what was checked.
    for (const data of ["!!not base64", "aGk", "aG\nk=", "aGk=="]) {
      expect(await (await call("POST", "p", site([{ path: "/x.js", data }]))).json()).toEqual({ error: "invalid_data", path: "/x.js" });
    }
    expect(calls).toEqual([]);
  });

  it("caps the number of files and the bundle's size", async () => {
    const many = { files: Array.from({ length: MAX_FILES + 1 }, (_, i) => ({ path: i ? `/f${i}.txt` : "/index.html", data: "" })) };
    expect(await parseBundle(many)).toEqual({ error: "too_many_files", status: 413 });
    const half = "A".repeat(Math.ceil(MAX_BUNDLE_BYTES / 2 / 3) * 4 + 4);
    expect(await parseBundle(site([{ path: "/a.bin", data: half }, { path: "/b.bin", data: half }]))).toEqual({ error: "bundle_too_large", status: 413 });
    expect("error" in (await parseBundle(site([{ path: "/a.bin", data: half }])))).toBe(false);
  });

  it("types each file by its last segment's extension, and nothing else", () => {
    expect([extension("/a/b.HTML"), extension("/v1.2/readme"), extension("/assets.d/LICENSE"), extension("/x.tar.gz"), extension("/.htaccess"), extension("/a/.css")]).toEqual(["HTML", "", "", "gz", "", ""]);
    expect([typeOf("HTML"), typeOf("css"), typeOf(""), typeOf("unknown")]).toEqual(["text/html", "text/css", "application/octet-stream", "application/octet-stream"]);
    for (const inherited of ["constructor", "toString", "valueOf", "__proto__"]) expect(typeOf(inherited)).toBe("application/octet-stream");
  });

  it("refuses an oversized or unsized body before reading it", async () => {
    for (const odd of ["-1", "", "0x10", "1e3"]) expect((await call("POST", "p", site(), bearer, odd)).status).toBe(411);
    // A full bundle's JSON fits the cap: every file at the longest path, all bytes as base64.
    const frame = JSON.stringify({ files: Array.from({ length: MAX_FILES }, (_, i) => ({ path: `/${String(i).padStart(511, "a")}`, data: "" })) });
    expect(frame.length + Math.ceil(MAX_BUNDLE_BYTES / 3) * 4).toBeLessThanOrEqual(MAX_BODY_BYTES);
    expect((await call("POST", "p", site(), bearer, String(MAX_BODY_BYTES + 1))).status).toBe(413);
    expect((await call("POST", "p", site(), bearer, null)).status).toBe(411);
    expect(calls).toEqual([]);
  });

  it("uses the session's token as the completion when Cloudflare already has every file", async () => {
    buckets = () => [];
    expect((await call("POST", "p", site())).status).toBe(200);
    expect(calls.some((c) => c.path.includes("/workers/assets/upload"))).toBe(false);
    expect(metadataOf().assets.jwt).toBe("upload-jwt");
  });

  it("uploads each bucket and takes the completion token from the last", async () => {
    buckets = (h) => [[h[0]!], h.slice(1)];
    expect((await call("POST", "p", site([{ path: "/a.css", data: b64("a{}") }]))).status).toBe(200);
    const parts = calls.filter((c) => c.path.includes("/workers/assets/upload"));
    expect(parts.length).toBe(2);
    // Each part carries its file's type, which is what Cloudflare serves it as.
    expect(parts.flatMap((c) => Object.values(c.body as object)).sort()).toEqual(["text/css", "text/html"]);
    expect(metadataOf().assets.jwt).toBe("completion-jwt");
  });

  it("limits deploys per person", async () => {
    allow = false;
    expect((await call("POST", "p", site())).status).toBe(429);
    expect(limited).toEqual([`deploy:${subject}`]);
    expect(calls).toEqual([]);
  });

  it("allows DEPLOYS_PER_DAY deploys a day per person, then refuses before Cloudflare", async () => {
    for (let i = 0; i < DEPLOYS_PER_DAY; i++) expect((await call("POST", "p", site())).status).toBe(200);
    calls = [];
    const refused = await call("POST", "p", site());
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: "daily_quota" });
    expect(calls).toEqual([]);
  });

  it("starts a new count each UTC day", async () => {
    const account = env.CREDITS.get(env.CREDITS.idFromName(subject));
    for (let i = 0; i < DEPLOYS_PER_DAY; i++) expect((await account.reserveDeploy("p", "2026-12-14")).ok).toBe(true);
    expect(await account.reserveDeploy("p", "2026-12-14")).toEqual({ ok: false, error: "daily_quota" });
    expect(await account.reserveDeploy("p", "2026-12-15")).toEqual({ ok: true, was_live: true });
  });

  it("keeps at most LIVE_PREVIEWS projects live per person; a takedown frees a place", async () => {
    for (let i = 0; i < LIVE_PREVIEWS; i++) expect((await call("POST", `p${i}`, site())).status).toBe(200);
    expect((await call("POST", "p0", site())).status, "a live project deploys again").toBe(200);
    const refused = await call("POST", "extra", site());
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: "live_quota" });
    expect((await call("DELETE", "p3")).status).toBe(200);
    expect((await call("POST", "extra", site())).status).toBe(200);
  });

  it("gives the place back when a new project's upload fails", async () => {
    for (let i = 0; i < LIVE_PREVIEWS - 1; i++) expect((await call("POST", `p${i}`, site())).status).toBe(200);
    fail = (path, method) => (path.endsWith("/subdomain") && method === "POST" ? 500 : null);
    calls = [];
    expect((await call("POST", "broken", site())).status).toBe(502);
    expect(calls.some((c) => c.method === "DELETE" && c.path.includes("/scripts/ydp-")), "the half-made Worker is taken down").toBe(true);
    fail = null;
    expect((await call("POST", "last", site())).status).toBe(200);
  });

  it("gives the place back without a takedown when the upload failed before the Worker was made", async () => {
    for (let i = 0; i < LIVE_PREVIEWS - 1; i++) expect((await call("POST", `p${i}`, site())).status).toBe(200);
    fail = (path) => (path.endsWith("/assets-upload-session") ? 500 : null);
    calls = [];
    expect((await call("POST", "broken", site())).status).toBe(502);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    fail = null;
    expect((await call("POST", "last", site())).status).toBe(200);
  });

  it("keeps the place taken when the half-made Worker can't be taken down", async () => {
    for (let i = 0; i < LIVE_PREVIEWS - 1; i++) expect((await call("POST", `p${i}`, site())).status).toBe(200);
    fail = (path, method) => ((path.endsWith("/subdomain") && method === "POST") || method === "DELETE" ? 500 : null);
    expect((await call("POST", "broken", site())).status).toBe(502);
    fail = null;
    expect(await (await call("POST", "next", site())).json()).toEqual({ error: "live_quota" });
  });

  it("lets only an admin block a person, which takes down every live preview", async () => {
    expect((await call("POST", "p1", site())).status).toBe(200);
    expect((await call("POST", "p2", site())).status).toBe(200);
    expect((await call("POST", `block/${subject}`)).status, "not an admin").toBe(403);
    settings = { ...settings, DEPLOY_ADMIN_USERS: `user_admin ${subject}` } as Env;
    calls = [];
    const blocked = await call("POST", `block/${subject}`);
    expect(blocked.status).toBe(200);
    expect(await blocked.json()).toEqual({ blocked: true, taken_down: 2 });
    const deleted = calls.filter((c) => c.method === "DELETE").map((c) => c.path.split("?")[0]);
    expect(deleted.sort()).toEqual([`/accounts/${ACCOUNT}/workers/scripts/${await scriptName(subject, "p1")}`, `/accounts/${ACCOUNT}/workers/scripts/${await scriptName(subject, "p2")}`].sort());
    const refused = await call("POST", "p3", site());
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "blocked" });
    expect((await call("DELETE", "p3")).status, "a blocked person can still take down").toBe(200);
    expect((await call("DELETE", `block/${subject}`)).status).toBe(200);
    expect((await call("POST", "p3", site())).status, "unblocked").toBe(200);
  });

  it("guards the kill switch: no token, wrong method, bad id, and a non-admin unblock", async () => {
    settings = { ...settings, DEPLOY_ADMIN_USERS: "user_admin" } as Env;
    expect((await call("POST", `block/${subject}`, undefined, null)).status).toBe(401);
    expect((await call("PUT", `block/${subject}`)).status).toBe(405);
    expect((await call("POST", "block/not-a-user")).status).toBe(404);
    await env.CREDITS.get(env.CREDITS.idFromName(subject)).setDeployBlocked(true);
    expect((await call("DELETE", `block/${subject}`)).status).toBe(403);
    expect((await call("POST", "p", site())).status, "still blocked").toBe(403);
  });

  it("unblocks without Cloudflare settings", async () => {
    settings = { ...settings, DEPLOY_ADMIN_USERS: subject, CLOUDFLARE_DEPLOY_TOKEN: undefined } as Env;
    expect((await call("POST", `block/${subject}`)).status).toBe(503);
    expect(await (await call("DELETE", `block/${subject}`)).json()).toEqual({ blocked: false });
  });

  it("takes down a deploy that finished after its person was blocked", async () => {
    const account = env.CREDITS.get(env.CREDITS.idFromName(subject));
    during = async (path) => { if (path.endsWith("/subdomain")) await account.setDeployBlocked(true); };
    const late = await call("POST", "p", site());
    expect(late.status).toBe(403);
    expect(await late.json()).toEqual({ error: "blocked" });
    const script = await scriptName(subject, "p");
    expect(calls.some((c) => c.method === "DELETE" && c.path.includes(script))).toBe(true);
    expect(await account.liveDeploys()).toEqual([]);
  });

  it("takes down a redeploy whose upload failed after its person was blocked", async () => {
    expect((await call("POST", "p", site())).status).toBe(200);
    const account = env.CREDITS.get(env.CREDITS.idFromName(subject));
    during = async (path) => { if (path.endsWith("/subdomain")) await account.setDeployBlocked(true); };
    fail = (path, method) => (path.endsWith("/subdomain") && method === "POST" ? 500 : null);
    calls = [];
    expect((await call("POST", "p", site())).status).toBe(502);
    const script = await scriptName(subject, "p");
    expect(calls.some((c) => c.method === "DELETE" && c.path.includes(script))).toBe(true);
    expect(await account.liveDeploys()).toEqual([]);
  });

  it("keeps the rest listed when a takedown fails, so blocking again finishes", async () => {
    expect((await call("POST", "p1", site())).status).toBe(200);
    expect((await call("POST", "p2", site())).status).toBe(200);
    settings = { ...settings, DEPLOY_ADMIN_USERS: subject } as Env;
    fail = (_path, method) => (method === "DELETE" ? 500 : null);
    const failed = await call("POST", `block/${subject}`);
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: "cloudflare_failed", blocked: true });
    fail = null;
    expect(await (await call("POST", `block/${subject}`)).json()).toEqual({ blocked: true, taken_down: 2 });
  });

  it("answers 502 without Cloudflare's details when an upload fails", async () => {
    for (const step of ["/assets-upload-session", "/workers/assets/upload", "/scripts/ydp-", "/subdomain"]) {
      calls = [];
      fail = (path, method) => (path.includes(step) && (step !== "/scripts/ydp-" || method === "PUT") ? 500 : null);
      const res = await call("POST", "p", site());
      expect([step, res.status, await res.json()]).toEqual([step, 502, { error: "cloudflare_failed" }]);
    }
  });
});

describe("DELETE /api/deploys/<project>", () => {
  it("deletes that person's Worker for the project, and treats one already gone as done", async () => {
    const name = await scriptName(subject, "p");
    expect((await call("DELETE", "p")).status).toBe(200);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`DELETE /accounts/${ACCOUNT}/workers/scripts/${name}?force=true`]);
    fail = () => 404;
    expect((await call("DELETE", "p")).status).toBe(200);
    fail = () => 500;
    expect((await call("DELETE", "p")).status).toBe(502);
  });
});

describe("the Deploy pack: 5 credits per live preview per month", () => {
  it("returns billing_hold for a new preview charge without uploading a paused page", async () => {
    const account = env.CREDITS.get(env.CREDITS.idFromName(subject));
    await account.open(true);
    const order = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    expect((await account.createPurchaseOrder({ order, buyer: subject, issuer: env.CLERK_ISSUER,
      merchant: "acct_testmerchant", mode: "test", catalog: "packs_v1", pack: "credits_1000", price: "price_test",
      tax_behavior: "exclusive", amount_minor: 1000, currency: "usd", credit_units: 1_000_000_000 })).ok).toBe(true);
    expect((await account.holdPurchase({ order, hold: "01ARZ3NDEKTSV4RRFFQ69G5FAW", reason: "dispute" })).ok).toBe(true);
    const response = await call("POST", "p", site());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "billing_hold" });
    expect(calls.some(c => c.method === "PUT")).toBe(false);
    expect(await account.isDeployLive("p")).toBe(false);
  });

  const ledger = () => env.CREDITS.get(env.CREDITS.idFromName(subject));
  const meter = async (project: string) => env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(await scriptName(subject, project)));
  const charges = async () => (await ledger().account()).entries.filter((e) => e.feature === "deploy_pack");
  const balance = async () => (await ledger().account()).balance_units;
  const drain = async (leave = 0) => {
    const units = (await balance()) - leave;
    if (units > 0) await ledger().debit({ operation: `test:drain:${Date.now()}:${Math.random()}`, amount_units: units, feature: "test" });
  };
  // Moves the paid period's end into the past, as if a month had gone by.
  const expire = async (project: string) => runInDurableObject(await meter(project), async (_o, state) => {
    const m = await state.storage.get<{ paid_until: number }>("meter");
    await state.storage.put("meter", { ...m, paid_until: Date.now() - 1000 });
  });
  const status = async (project: string) => (await call("GET", project)).json<{ state: string; paid_until: number | null; price_credits: number; workers: boolean }>();
  const alarmAt = async (project: string) => runInDurableObject(await meter(project), (_o, state) => state.storage.getAlarm());
  // Credits can't be bought yet, so an entry written straight to the ledger stands in for a top-up.
  const topUp = async (credits = 10) => runInDurableObject(ledger(), async (_o, state) => {
    const last = state.storage.sql.exec<{ balance_units: number }>("SELECT balance_units FROM entries ORDER BY sequence DESC LIMIT 1").one();
    state.storage.sql.exec("INSERT INTO entries (operation, delta_units, balance_units, feature, created_at) VALUES (?, ?, ?, ?, ?)",
      `test:topup:${Math.random()}`, credits * UNITS_PER_CREDIT, last.balance_units + credits * UNITS_PER_CREDIT, "test", new Date().toISOString());
  });

  it("shows the price before the first deploy, charges it once per period, and says until when", async () => {
    expect(await status("p")).toEqual({ state: "none", paid_until: null, price_credits: DEPLOY_CREDITS_PER_MONTH, workers: false, worker_secrets: false });
    await ledger().open(true);
    const before = await balance();
    expect((await call("POST", "p", site())).status).toBe(200);
    const name = await scriptName(subject, "p");
    expect((await charges()).map((e) => [e.operation, e.delta_units])).toEqual([[`deploy:${name}:1`, -DEPLOY_CREDITS_PER_MONTH * UNITS_PER_CREDIT]]);
    expect(await balance()).toBe(before - DEPLOY_CREDITS_PER_MONTH * UNITS_PER_CREDIT);
    const live = await status("p");
    expect(live.state).toBe("live");
    expect(live.paid_until! - Date.now()).toBeGreaterThan(DEPLOY_PERIOD_MS - 60_000);
    // Deploying again, or taking down and deploying again, inside the paid month costs nothing.
    expect((await call("POST", "p", site())).status).toBe(200);
    expect((await call("DELETE", "p")).status).toBe(200);
    expect((await status("p")).state).toBe("down");
    expect((await call("POST", "p", site())).status).toBe(200);
    expect(await charges()).toHaveLength(1);
    // Another project is another pack.
    expect((await call("POST", "q", site())).status).toBe(200);
    expect(await charges()).toHaveLength(2);
  });

  describe("with several products in one project", () => {
    // The project's own preview goes by the project's id; a named product adds a dot and its key.
    const own = "01JPROJECT", docs = "01JPROJECT.3f2a9c41d07be5a1";

    it("gives each its own preview, live place and pack, and leaves the first as it was", async () => {
      const [ownName, docsName] = [await scriptName(subject, own), await scriptName(subject, docs)];
      expect(docsName).not.toBe(ownName);
      expect((await call("POST", own, site())).status).toBe(200);
      const before = await status(own);
      const second = await call("POST", docs, site());
      expect(second.status).toBe(200);
      expect(await second.json()).toEqual({ url: `https://${docsName}.yoke-acct.workers.dev` });
      expect(await status(own)).toEqual(before);
      expect(await ledger().liveDeploys()).toEqual([own, docs]);
      const pack = -DEPLOY_CREDITS_PER_MONTH * UNITS_PER_CREDIT;
      expect((await charges()).map((e) => [e.operation, e.delta_units])).toEqual([[`deploy:${docsName}:1`, pack], [`deploy:${ownName}:1`, pack]]);
    });

    it("renews only the one that is still up", async () => {
      for (const id of [own, docs]) expect((await call("POST", id, site())).status).toBe(200);
      calls = [];
      expect((await call("DELETE", own)).status).toBe(200);
      expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path.split("?")[0])).toEqual([`/accounts/${ACCOUNT}/workers/scripts/${await scriptName(subject, own)}`]);
      for (const id of [own, docs]) { await expire(id); await runDurableObjectAlarm(await meter(id)); }
      expect([(await status(own)).state, (await status(docs)).state]).toEqual(["down", "live"]);
      expect((await charges())[0]!.operation).toBe(`deploy:${await scriptName(subject, docs)}:2`);
      expect(await charges()).toHaveLength(3);
    });

    it("lists only the caller's own previews that are up, by id, address and billing", async () => {
      const list = async (auth: string | null = bearer, method = "GET") => worker.fetch(new Request("https://relay.test/api/deploys", { method, headers: auth === null ? {} : { authorization: `Bearer ${auth}` } }), settings);
      expect(await (await list()).json()).toEqual({ previews: [] });
      for (const id of [own, docs]) expect((await call("POST", id, site())).status).toBe(200);
      // Someone else's preview of the same project id is theirs alone.
      await signedUp("user_other");
      const other = await new SignJWT({ client_id: env.CLERK_AUDIENCE })
        .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
        .setSubject("user_other").setIssuer(env.CLERK_ISSUER).setExpirationTime("1h")
        .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
      expect((await call("POST", own, site(), other)).status).toBe(200);
      const answer = await (await list()).json<{ previews: { id: string; url: string; state: string; paid_until: number; price_credits: number }[] }>();
      expect(answer.previews.map((p) => [p.id, p.url, p.state, p.price_credits])).toEqual([
        [own, `https://${await scriptName(subject, own)}.yoke-acct.workers.dev`, "live", DEPLOY_CREDITS_PER_MONTH],
        [docs, `https://${await scriptName(subject, docs)}.yoke-acct.workers.dev`, "live", DEPLOY_CREDITS_PER_MONTH],
      ]);
      expect(answer.previews.every((p) => p.paid_until > Date.now())).toBe(true);
      expect((await call("DELETE", docs)).status).toBe(200);
      expect((await (await list()).json<{ previews: { id: string }[] }>()).previews.map((p) => p.id)).toEqual([own]);
      expect((await list(null)).status).toBe(401);
      expect((await list(bearer, "POST")).status).toBe(405);
    });

    it("switches access and rolls back one without touching the other, and a block takes both down", async () => {
      for (const id of [own, docs]) expect((await call("POST", id, site())).status).toBe(200);
      expect((await call("PUT", `${docs}/access`, { access: "public" })).status).toBe(200);
      expect(await (await call("GET", `${own}/access`)).json()).toEqual({ access: "permissioned" });
      expect(await (await call("GET", `${docs}/access`)).json()).toEqual({ access: "public" });
      expect(await (await call("PUT", `${docs}/access`, { access: "admins" })).json()).toEqual({ access: "admins", before: "public" });
      expect(await (await call("GET", `${docs}/access`)).json()).toEqual({ access: "admins" });
      expect((await call("PUT", `${docs}/access`, { access: "Admins" })).status).toBe(400);
      expect(await (await call("GET", `${docs}/access`)).json()).toEqual({ access: "admins" });
      expect(await (await call("POST", `${docs}/grant`)).json()).toMatchObject({ name: await scriptName(subject, docs) });
      deployments = ["v2", "v1"].map((v, i) => ({ id: v, created_on: `2026-12-15T0${2 - i}:00:00Z`, versions: [{ version_id: v, percentage: 100 }] }));
      calls = [];
      expect((await call("POST", `${docs}/rollback`)).status).toBe(200);
      const scripts = new Set(calls.flatMap((c) => c.path.match(/ydp-[0-9a-f]{20}/) ?? []));
      expect([...scripts]).toEqual([await scriptName(subject, docs)]);
      settings = { ...settings, DEPLOY_ADMIN_USERS: subject } as Env;
      expect(await (await call("POST", `block/${subject}`)).json()).toEqual({ blocked: true, taken_down: 2 });
      expect(await ledger().liveDeploys()).toEqual([]);
    });
  });

  it("refuses a deploy it can't charge, before Cloudflare, and gives the live place back", async () => {
    await drain(DEPLOY_CREDITS_PER_MONTH * UNITS_PER_CREDIT - 1);
    const res = await call("POST", "p", site());
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: "insufficient_credits", price_credits: DEPLOY_CREDITS_PER_MONTH });
    expect(calls).toEqual([]);
    expect(await ledger().isDeployLive("p")).toBe(false);
    expect((await status("p")).state).toBe("none");
  });

  it("renews a live preview when its month ends", async () => {
    expect((await call("POST", "p", site())).status).toBe(200);
    await expire("p");
    calls = [];
    expect(await runDurableObjectAlarm(await meter("p"))).toBe(true);
    const name = await scriptName(subject, "p");
    expect((await charges()).map((e) => e.operation)).toEqual([`deploy:${name}:2`, `deploy:${name}:1`]);
    expect(calls).toEqual([]);
    const renewed = await status("p");
    expect(renewed.state).toBe("live");
    expect(renewed.paid_until! - Date.now()).toBeGreaterThan(DEPLOY_PERIOD_MS - 60_000);
  });

  it("deletes the visitor secret at the day's end after a renewal, and at once when paused or no longer live", async () => {
    const secret = async () => runInDurableObject(await meter("p"), (_o, state) => state.storage.get("visitor_day"));
    const visit = async () => { expect((await (await meter("p")).resolveAccess("", true)).visitors).toBeDefined(); expect(await secret()).toBeDefined(); };
    expect((await call("POST", "p", site())).status).toBe(200);
    expect(await (await meter("p")).setAccess(subject, "public")).toBe(true);
    await visit(); await expire("p");
    await runDurableObjectAlarm(await meter("p"));
    expect((await status("p")).state).toBe("live");
    expect(await alarmAt("p")).toBe(pacificDayEnd(Date.now()));
    await visit(); await drain(); await expire("p");
    await runDurableObjectAlarm(await meter("p"));
    expect((await status("p")).state).toBe("paused");
    expect(await secret()).toBeUndefined();
    await topUp();
    expect((await call("POST", "p", site())).status).toBe(200);
    await visit(); await expire("p");
    await runInDurableObject(ledger(), (_o, state) => state.storage.put("deploys_live", []));
    await runDurableObjectAlarm(await meter("p"));
    expect((await status("p")).state).toBe("down");
    expect(await secret()).toBeUndefined();
  });

  it("puts up the paused page at zero credits, and a paid redeploy brings the site back", async () => {
    expect((await call("POST", "p", site())).status).toBe(200);
    await drain();
    await expire("p");
    calls = [];
    await runDurableObjectAlarm(await meter("p"));
    const name = await scriptName(subject, "p");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`PUT /accounts/${ACCOUNT}/workers/scripts/${name}`]);
    const body = calls[0]!.body as { metadata: Record<string, unknown>; "index.js": Blob };
    // No assets binding: the site's files are gone, only the page is served.
    expect(body.metadata).toMatchObject({ main_module: "index.js", bindings: [] });
    const module = await body["index.js"].text();
    expect(module).toContain("This site is paused");
    expect(module).toContain("status: 503");
    expect(module).toContain('"x-robots-tag": "noindex"');
    expect(module).toContain("Report abuse");
    expect(await charges()).toHaveLength(1);
    expect((await status("p")).state).toBe("paused");
    // Still paused at zero: redeploying is refused.
    expect((await call("POST", "p", site())).status).toBe(402);
    await topUp();
    expect((await call("POST", "p", site())).status).toBe(200);
    expect(await charges()).toHaveLength(2);
    expect((await status("p")).state).toBe("live");
  });

  it("keeps a paused namespace preview on its plane and allows a paid redeploy", async () => {
    settings.DEPLOY_DISPATCH_NAMESPACE = "projects";
    settings.DEPLOY_CONTENT_DOMAIN = "users.example.test";
    expect((await call("POST", "paused-namespace", site())).status).toBe(200);
    await drain(); await expire("paused-namespace");
    const paused = await meter("paused-namespace");
    await runDurableObjectAlarm(paused);
    expect((await paused.status()).state).toBe("paused"); expect(await paused.namespaceScripts()).toEqual([]);
    await topUp();
    expect((await call("POST", "paused-namespace", site())).status).toBe(200);
    expect(await paused.namespaceConfig()).toBe("projects"); expect((await paused.status()).state).toBe("live");
  });

  it("never charges for a preview that was taken down, by Take down or any other way", async () => {
    expect((await call("POST", "p", site())).status).toBe(200);
    expect((await call("DELETE", "p")).status).toBe(200);
    expect(await runDurableObjectAlarm(await meter("p"))).toBe(false);
    // A takedown that only reached the person's live list (account deletion, the kill switch).
    expect((await call("POST", "q", site())).status).toBe(200);
    await ledger().setDeployLive("q", false);
    await expire("q");
    calls = [];
    await runDurableObjectAlarm(await meter("q"));
    expect(await charges()).toHaveLength(2);
    expect(calls).toEqual([]);
    expect((await status("q")).state).toBe("down");
  });

  it("says the ledger couldn't be reached when the charge can't be made, and uploads nothing", async () => {
    // A receipt already holding this period's id with other facts makes the ledger refuse the charge.
    await ledger().open(true);
    await ledger().debit({ operation: `deploy:${await scriptName(subject, "p")}:1`, amount_units: 1, feature: "deploy_pack" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call("POST", "p", site());
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "credits_unavailable" });
    expect(calls).toEqual([]);
    expect(await ledger().isDeployLive("p")).toBe(false);
  });

  it("arms the renewal before uploading, and puts the state back when the upload fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fail = (path) => (path.endsWith("/assets-upload-session") ? 500 : null);
    expect((await call("POST", "p", site())).status).toBe(502);
    expect((await status("p")).state).toBe("none");
    expect(await runInDurableObject(await meter("p"), (_o, state) => state.storage.getAlarm())).toBeNull();
    // The period stays paid: the retry is free, and live with its renewal armed.
    fail = null;
    expect((await call("POST", "p", site())).status).toBe(200);
    expect(await charges()).toHaveLength(1);
    const paid = (await status("p")).paid_until!;
    expect(await runInDurableObject(await meter("p"), (_o, state) => state.storage.getAlarm())).toBe(paid);
    // A paused site whose paid redeploy fails stays paused, not live.
    await drain();
    await expire("p");
    await runDurableObjectAlarm(await meter("p"));
    expect((await status("p")).state).toBe("paused");
    await topUp();
    fail = (path) => (path.endsWith("/assets-upload-session") ? 500 : null);
    expect((await call("POST", "p", site())).status).toBe(502);
    expect((await status("p")).state).toBe("paused");
    // Failing after the Worker was written, the new site may be up: it stays live and renewed.
    fail = (path) => (path.endsWith("/subdomain") ? 500 : null);
    expect((await call("POST", "p", site())).status).toBe(502);
    const after = await status("p");
    expect(after.state).toBe("live");
    expect(await runInDurableObject(await meter("p"), (_o, state) => state.storage.getAlarm())).toBe(after.paid_until);
  });

  it("leaves a paused preview down, not paused, when a block takes down its failed redeploy", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await call("POST", "p", site())).status).toBe(200);
    await drain();
    await expire("p");
    await runDurableObjectAlarm(await meter("p"));
    expect((await status("p")).state).toBe("paused");
    await topUp();
    during = async (path) => { if (path.endsWith("/subdomain")) await ledger().setDeployBlocked(true); };
    fail = (path, method) => (path.endsWith("/subdomain") && method === "POST" ? 500 : null);
    calls = [];
    expect((await call("POST", "p", site())).status).toBe(502);
    expect(calls.some((c) => c.method === "DELETE")).toBe(true);
    expect(await ledger().isDeployLive("p")).toBe(false);
    // The Worker is gone: the meter says so at once and won't renew.
    expect((await status("p")).state).toBe("down");
    expect(await alarmAt("p")).toBeNull();
    expect(await charges()).toHaveLength(2);
  });

  it("marks the meter down when a block lands during a deploy that then finishes", async () => {
    during = async (path) => { if (path.endsWith("/subdomain")) await ledger().setDeployBlocked(true); };
    expect((await call("POST", "p", site())).status).toBe(403);
    expect((await status("p")).state).toBe("down");
    expect(await alarmAt("p")).toBeNull();
  });

  it("marks each meter down when a block takes down every live preview", async () => {
    expect((await call("POST", "p1", site())).status).toBe(200);
    expect((await call("POST", "p2", site())).status).toBe(200);
    expect(await takeDownAll(settings, subject, ledger())).toBe(2);
    for (const p of ["p1", "p2"]) {
      expect((await status(p)).state).toBe("down");
      expect(await alarmAt(p)).toBeNull();
    }
  });

  it("takes down a live preview and drops its renewal when a block lands before its redeploy's Worker is written", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await call("POST", "p", site())).status).toBe(200);
    const name = await scriptName(subject, "p");
    during = async (path) => { if (path.endsWith("/assets-upload-session")) await ledger().setDeployBlocked(true); };
    fail = (path) => (path.endsWith("/assets-upload-session") ? 500 : null);
    calls = [];
    expect((await call("POST", "p", site())).status).toBe(502);
    expect(calls.some((c) => c.method === "DELETE" && c.path.includes(name))).toBe(true);
    expect(await ledger().isDeployLive("p")).toBe(false);
    expect((await status("p")).state).toBe("down");
    expect(await alarmAt("p")).toBeNull();
  });

  it("puts a new project's meter back when a block lands during its failed first upload", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    during = async (path) => { if (path.endsWith("/subdomain")) await ledger().setDeployBlocked(true); };
    fail = (path, method) => (path.endsWith("/subdomain") && method === "POST" ? 500 : null);
    expect((await call("POST", "p", site())).status).toBe(502);
    expect(await ledger().isDeployLive("p")).toBe(false);
    expect((await status("p")).state).toBe("none");
    expect(await alarmAt("p")).toBeNull();
  });

  it("puts a new project's meter back once its half-made Worker is taken down", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fail = (path, method) => (path.endsWith("/subdomain") && method === "POST" ? 500 : null);
    expect((await call("POST", "p", site())).status).toBe(502);
    expect(calls.some((c) => c.method === "DELETE")).toBe(true);
    expect((await status("p")).state).toBe("none");
    expect(await ledger().isDeployLive("p")).toBe(false);
  });

  it("tries a renewal again later when Cloudflare can't put up the paused page", async () => {
    expect((await call("POST", "p", site())).status).toBe(200);
    await drain();
    await expire("p");
    fail = () => 500;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runDurableObjectAlarm(await meter("p"));
    expect((await status("p")).state).toBe("live");
    const next = await runInDurableObject(await meter("p"), (_o, state) => state.storage.getAlarm());
    expect(next! - Date.now()).toBeGreaterThan(RENEW_RETRY_MS - 60_000);
    fail = null;
    await runDurableObjectAlarm(await meter("p"));
    expect((await status("p")).state).toBe("paused");
  });
});

describe("POST /api/deploys/<project>/rollback", () => {
  const at = (v: string, created_on: string) => ({ id: `d-${v}-${created_on}`, created_on, versions: [{ version_id: v, percentage: 100 }] });
  const live = async (project = "p") => {
    expect((await call("POST", project, site())).status).toBe(200);
    calls = [];
  };

  it("re-points the preview to the upload before the live one, whatever order Cloudflare lists them in", async () => {
    await live();
    deployments = [at("v1", "2026-12-15T01:00:00Z"), at("v3", "2026-12-15T03:00:00Z"), at("v2", "2026-12-15T02:00:00Z")];
    const res = await call("POST", "p/rollback");
    const name = await scriptName(subject, "p");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: `https://${name}.yoke-acct.workers.dev` });
    const made = calls.find((c) => c.method === "POST" && c.path.endsWith("/deployments"));
    expect(made?.path).toBe(`/accounts/${ACCOUNT}/workers/scripts/${name}/deployments`);
    expect(made?.body).toMatchObject({ strategy: "percentage", versions: [{ version_id: "v2", percentage: 100 }] });
  });

  it("goes back to the newer upload when rolled back again, so a second Roll back undoes the first", async () => {
    await live();
    // After rolling v2 back to v1, Cloudflare lists v1 as the newest deployment.
    deployments = [at("v1", "2026-12-15T01:00:00Z"), at("v2", "2026-12-15T02:00:00Z"), at("v1", "2026-12-15T03:00:00Z")];
    expect((await call("POST", "p/rollback")).status).toBe(200);
    expect(calls.find((c) => c.method === "POST")?.body).toMatchObject({ versions: [{ version_id: "v2" }] });
  });

  it("answers 409 when there is no earlier upload, without deploying anything", async () => {
    await live();
    deployments = [at("v1", "2026-12-15T01:00:00Z")];
    const res = await call("POST", "p/rollback");
    expect([res.status, await res.json()]).toEqual([409, { error: "no_previous" }]);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("refuses to roll back to a version without the access gate", async () => {
    await live();
    deployments = [at("legacy", "2026-12-15T01:00:00Z"), at("guarded", "2026-12-15T02:00:00Z")];
    const original = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const path = typeof input === "string" ? input : (input as Request).url;
      if (path.includes("/versions/legacy")) return Response.json({ success: true, result: { resources: { bindings: [] } } });
      return original(input, init);
    });
    expect((await call("POST", "p/rollback")).status).toBe(409);
    expect(calls.some(c => c.method === "POST" && c.path.endsWith("/deployments"))).toBe(false);
  });

  it("refuses a preview that isn't live, and a blocked person, before calling Cloudflare", async () => {
    const res = await call("POST", "p/rollback");
    expect([res.status, await res.json()]).toEqual([404, { error: "nothing_live" }]);
    await live();
    await env.CREDITS.get(env.CREDITS.idFromName(subject)).setDeployBlocked(true);
    const blocked = await call("POST", "p/rollback");
    expect([blocked.status, await blocked.json()]).toEqual([403, { error: "blocked" }]);
    expect(calls).toEqual([]);
  });

  it("checks sign-in, the allowlist and the method like a deploy", async () => {
    expect((await call("POST", "p/rollback", undefined, null)).status).toBe(401);
    expect((await call("DELETE", "p/rollback")).status).toBe(405);
    settings = { ...settings, DEPLOY_ALLOWED_USERS: "user_other" } as Env;
    expect((await call("POST", "p/rollback")).status).toBe(403);
  });

  it("answers 502 without Cloudflare's details when the rollback fails", async () => {
    await live();
    deployments = [at("v1", "2026-12-15T01:00:00Z"), at("v2", "2026-12-15T02:00:00Z")];
    fail = (path, method) => (path.endsWith("/deployments") && method === "POST" ? 500 : null);
    const res = await call("POST", "p/rollback");
    expect([res.status, await res.json()]).toEqual([502, { error: "cloudflare_failed" }]);
  });

  it("refuses a preview paused at zero credits, before Cloudflare, so its unpaid site stays down", async () => {
    await live();
    deployments = [at("v1", "2026-12-15T01:00:00Z"), at("v2", "2026-12-15T02:00:00Z")];
    const ledger = env.CREDITS.get(env.CREDITS.idFromName(subject));
    const units = (await ledger.account()).balance_units;
    await ledger.debit({ operation: "test:drain", amount_units: units, feature: "test" });
    const meter = env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(await scriptName(subject, "p")));
    await runInDurableObject(meter, async (_o, state) => {
      const m = await state.storage.get<{ paid_until: number }>("meter");
      await state.storage.put("meter", { ...m, paid_until: Date.now() - 1000 });
    });
    await runDurableObjectAlarm(meter);
    expect((await (await call("GET", "p")).json<{ state: string }>()).state).toBe("paused");
    calls = [];
    const res = await call("POST", "p/rollback");
    expect([res.status, await res.json()]).toEqual([402, { error: "paused", price_credits: DEPLOY_CREDITS_PER_MONTH }]);
    expect(calls).toEqual([]);
  });
});
