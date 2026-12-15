import { env } from "cloudflare:test";
import { importPKCS8, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";
import { MAX_BUNDLE_BYTES, MAX_FILES, parseBundle, scriptName } from "../src/deploy";

const API = "https://cf.test/client/v4";
const ACCOUNT = "acct123";
let settings: Env;
let subject: string;
let bearer: string;
let user = 0;
let calls: { method: string; path: string; auth: string; body: unknown }[];
let fail: ((path: string, method: string) => number | null) | null;

const b64 = (s: string) => btoa(s);
const site = (extra: { path: string; data: string }[] = []) => ({ files: [{ path: "/index.html", data: b64("<h1>hi</h1>") }, ...extra] });

beforeEach(async () => {
  calls = [];
  fail = null;
  subject = `user_deploy${user++}`;
  settings = {
    ...env,
    DEPLOY_ENABLED: "1",
    DEPLOY_ALLOWED_USERS: `user_other, ${subject}`,
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    CLOUDFLARE_DEPLOY_TOKEN: "cf_test_token",
    CLOUDFLARE_API_URL: API,
  } as Env;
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
      body = Object.fromEntries([...form.keys()].map((k) => [k, k === "metadata" ? JSON.parse(String(form.get(k))) : true]));
    }
    calls.push({ method, path, auth, body });
    const status = fail?.(path, method);
    if (status) return Response.json({ success: false, errors: [{ code: 10007 }] }, { status });
    const ok = (result: unknown) => Response.json({ success: true, result });
    if (path.endsWith("/assets-upload-session")) {
      const manifest = (body as { manifest: Record<string, { hash: string }> }).manifest;
      return ok({ jwt: "upload-jwt", buckets: [Object.values(manifest).map((m) => m.hash)] });
    }
    if (path.includes("/workers/assets/upload")) return ok({ jwt: "completion-jwt" });
    if (path === `/accounts/${ACCOUNT}/workers/subdomain`) return ok({ subdomain: "yoke-acct" });
    return ok(null);
  });
});

afterEach(() => vi.restoreAllMocks());

function call(method: string, project: string, body?: unknown, auth: string | null = bearer) {
  return worker.fetch(new Request(`https://relay.test/api/deploys/${project}`, {
    method,
    headers: { ...(auth === null ? {} : { authorization: `Bearer ${auth}` }), "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), settings);
}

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
      bindings: [{ type: "assets", name: "ASSETS" }],
      // The Worker runs before assets are served, so every page carries Yoke's headers.
      assets: { jwt: "completion-jwt", config: { run_worker_first: true } },
    });
  });

  it("gives each person and project its own Worker, never one named by the request", async () => {
    const a = await scriptName("user_a", "p"), b = await scriptName("user_b", "p"), c = await scriptName("user_a", "q");
    expect(new Set([a, b, c]).size).toBe(3);
    expect((await call("POST", "yoke-relay", site())).status).toBe(200);
    expect(calls.every((c) => !/scripts\/yoke-relay/.test(c.path))).toBe(true);
    for (const bad of ["..", "a/b", "x".repeat(65), "a%2Fb"]) expect((await call("POST", bad, site())).status).toBe(404);
  });

  it("refuses unsigned callers, people not on the allowlist, and every caller while switched off", async () => {
    expect((await call("POST", "p", site(), null)).status).toBe(401);
    expect((await call("POST", "p", site(), "forged")).status).toBe(401);
    settings.DEPLOY_ALLOWED_USERS = "user_other";
    expect((await call("POST", "p", site())).status).toBe(403);
    settings.DEPLOY_ALLOWED_USERS = subject;
    settings.DEPLOY_ENABLED = "0";
    expect((await call("POST", "p", site())).status).toBe(503);
    settings.DEPLOY_ENABLED = "1";
    settings.CLOUDFLARE_DEPLOY_TOKEN = undefined;
    expect((await call("POST", "p", site())).status).toBe(503);
    expect(calls).toEqual([]);
    expect((await call("GET", "p")).status).toBe(405);
  });

  it("refuses bad bundles before calling Cloudflare", async () => {
    expect((await call("POST", "p", { files: [] })).status).toBe(400);
    expect((await call("POST", "p", { files: [{ path: "/a.html", data: b64("x") }] })).status).toBe(400);
    expect((await call("POST", "p", site([{ path: "/../etc", data: b64("x") }]))).status).toBe(400);
    expect((await call("POST", "p", site([{ path: "/index.html", data: b64("dup") }]))).status).toBe(400);
    expect((await call("POST", "p", site([{ path: "/x.js", data: "!!not base64" }]))).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("caps the number of files and the bundle's size", async () => {
    const many = { files: Array.from({ length: MAX_FILES + 1 }, (_, i) => ({ path: i ? `/f${i}.txt` : "/index.html", data: "" })) };
    expect(await parseBundle(many)).toEqual({ error: "too_many_files", status: 413 });
    const big = "A".repeat(Math.ceil((MAX_BUNDLE_BYTES / 2) * 4 / 3) + 8);
    expect(await parseBundle(site([{ path: "/a.bin", data: big }, { path: "/b.bin", data: big }]))).toEqual({ error: "bundle_too_large", status: 413 });
  });

  it("answers 502 without Cloudflare's details when an upload fails", async () => {
    fail = (path) => (path.endsWith("/subdomain") ? 500 : null);
    const res = await call("POST", "p", site());
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "cloudflare_failed" });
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
