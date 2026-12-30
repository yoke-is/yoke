import { env, SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import { browserAccess } from "../src/browser";
import worker, { type Env } from "../src/index";
const room = "0123456789abcdef0123456789abcdef";
const origins = ["https://app.yoke.is", "https://app-staging.yoke.is"];
const routes = [["/api/health", "GET"], [`/api/rooms/${room}/redeem`, "POST"], [`/api/rooms/${room}/leave`, "POST"], [`/api/rooms/${room}/call`, "POST"], ["/api/account", "DELETE"], ["/api/account", "PATCH"], ["/api/projects", "GET"], ["/api/account/projects", "GET"], ["/api/orgs/own", "POST"], ["/api/rooms", "POST"]];
for (const origin of origins) it(`limits browser preflight to its routes for ${origin}`, async () => {
  for (const [path, method] of routes) {
    const r = await SELF.fetch(`https://relay.test${path}`, { method: "OPTIONS", headers: {
      origin, "access-control-request-method": method, "access-control-request-headers": "authorization, content-type",
    } });
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-origin")).toBe(origin);
    // The web app renames a joiner with no name before they join, so the account route grants both.
    expect(r.headers.get("access-control-allow-methods")).toBe(path === "/api/account" ? "DELETE, PATCH" : method);
    expect(r.headers.get("access-control-allow-headers")).toBe("authorization, content-type");
    expect(r.headers.get("access-control-allow-credentials")).toBeNull();
    expect(r.headers.get("vary")).toContain("Origin");
  }
});
/** Each route's answer to a request with no sign-in, in this fixture with no rooms. */
const statuses: Record<string, number> = { "/api/health": 200, "/api/account": 401, "/api/projects": 401, "/api/account/projects": 401, [`/api/rooms/${room}/redeem`]: 404, [`/api/rooms/${room}/leave`]: 404, [`/api/rooms/${room}/call`]: 404, "/api/orgs/own": 401, "/api/rooms": 401 };
it("adds CORS to actual responses, including authentication failures", async () => {
  for (const [path, method] of routes) {
    const plain = await SELF.fetch(`https://relay.test${path}`, { method });
    const r = await SELF.fetch(`https://relay.test${path}`, { method, headers: { origin: origins[0] } });
    expect(r.headers.get("access-control-allow-origin")).toBe(origins[0]);
    if (path === "/api/health") expect(await r.json()).toEqual({ service: "yoke-relay", protocol: 2, commit: null, sign_in: { issuer: "https://clerk.yoke.test", client_id: "yoke-desktop-test" } });
    expect(r.status).toBe(plain.status);
    expect(`${path} ${r.status}`).toBe(`${path} ${statuses[path]}`);
  }
});
it("names the commit the Worker was deployed from", async () => {
  const deployed = { ...env, BUILD_COMMIT: "0123456789abcdef0123456789abcdef01234567" } as Env;
  const r = await worker.fetch(new Request("https://relay.test/api/health"), deployed);
  expect(await r.json()).toEqual({ service: "yoke-relay", protocol: 2, commit: "0123456789abcdef0123456789abcdef01234567", sign_in: { issuer: "https://clerk.yoke.test", client_id: "yoke-desktop-test" } });
});
it("names the sign-in a Mac uses with it: the Mac's own client when there is one, and none without an issuer", async () => {
  const health = async (e: Partial<Env>) => (await worker.fetch(new Request("https://relay.test/api/health"), { ...env, ...e } as Env)).json();
  expect(await health({ CLERK_MAC_AUDIENCE: "yoke-mac-test" })).toEqual({ service: "yoke-relay", protocol: 2, commit: null, sign_in: { issuer: "https://clerk.yoke.test", client_id: "yoke-mac-test" } });
  expect(await health({ CLERK_ISSUER: undefined })).toEqual({ service: "yoke-relay", protocol: 2, commit: null });
});
it("grants a route's own methods only, so a page that may delete or rename the account can't read it", async () => {
  for (const method of ["GET", "PUT"]) {
    const r = await SELF.fetch("https://relay.test/api/account", { method, headers: { origin: origins[0] } });
    expect(r.status).toBe(method === "GET" ? 401 : 405);
    expect(r.headers.get("access-control-allow-origin"), method).toBeNull();
    expect(r.headers.get("vary")).toContain("Origin");
  }
});
it("never grants CORS to lookalikes, http, null or absent origins", async () => {
  for (const origin of ["https://evil.example", "https://app.yoke.is.evil.example", "http://app.yoke.is", "null", ""]) {
    const r = await SELF.fetch("https://relay.test/api/health", { headers: origin ? { origin } : {} });
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
    expect(r.headers.get("vary")).toContain("Origin");
  }
});
it("leaves other routes and token exchange outside CORS", async () => {
  for (const path of ["/api/credits", "/api/oauth/token", `/api/rooms/${room}/members`, `/api/rooms/${room}/leave/extra`, `/api/rooms/${room}x/leave`, `/join/${room}`, "/api/health/extra", "/api/account/photo"]) {
    const plain = await SELF.fetch(`https://relay.test${path}`, { method: "OPTIONS" });
    const web = await SELF.fetch(`https://relay.test${path}`, { method: "OPTIONS", headers: { origin: origins[0] } });
    expect(web.status).toBe(plain.status);
    expect(await web.text()).toBe(await plain.text());
    expect(web.headers.get("access-control-allow-origin")).toBeNull();
  }
});
it("refuses foreign socket origins but preserves native and allowed browser upgrades", async () => {
  for (const origin of ["https://evil.example", "https://app.yoke.is.evil.example", "null", ...origins, undefined]) {
    const headers: Record<string, string> = { upgrade: "websocket" };
    if (origin !== undefined) headers.origin = origin;
    const r = await SELF.fetch(`https://relay.test/api/rooms/${room}/ws`, { headers });
    if (r.webSocket) {
      const socket = r.webSocket!;
      const closed = new Promise(resolve => socket.addEventListener("close", resolve, { once: true }));
      socket.accept();
      await closed; // This fixture has no room; its normal deleted-room close still arrives.
    }
    expect(r.status, `Origin ${JSON.stringify(origin)}`).toBe(origin === undefined || origins.includes(origin) ? 101 : 403);
  }
});
it("rejects an explicit empty Origin before transport normalization", async () => {
  const request = new Request(`https://relay.test/api/rooms/${room}/ws`, { headers: { origin: "" } });
  expect((await browserAccess(request, async () => new Response("unexpected"))).status).toBe(403);
});
it("does not reflect extra requested methods or headers into preflight permissions", async () => {
  const r = await SELF.fetch("https://relay.test/api/health", { method: "OPTIONS", headers: {
    origin: origins[0], "access-control-request-method": "DELETE", "access-control-request-headers": "x-extra",
  } });
  expect(r.headers.get("access-control-allow-methods")).toBe("GET");
  expect(r.headers.get("access-control-allow-headers")).toBe("authorization, content-type");
});
it("leaves status and body unchanged without granting foreign actual requests CORS", async () => {
  for (const [path, method] of routes) {
    const plain = await SELF.fetch(`https://relay.test${path}`, { method });
    const foreign = await SELF.fetch(`https://relay.test${path}`, { method, headers: { origin: "https://evil.example" } });
    expect(foreign.status).toBe(plain.status);
    expect(foreign.statusText).toBe(plain.statusText);
    expect(foreign.headers.get("vary")).toContain("Origin");
    expect(await foreign.text()).toBe(await plain.text());
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
  }
});
it("lets the web app make a project room but not list the person's rooms", async () => {
  const r = await SELF.fetch("https://relay.test/api/rooms", { headers: { origin: origins[0] } });
  expect(r.status).toBe(401);
  expect(r.headers.get("access-control-allow-origin")).toBeNull();
  const made = await SELF.fetch("https://relay.test/api/rooms", { method: "POST", headers: { origin: origins[0] } });
  expect(made.headers.get("access-control-allow-origin")).toBe(origins[0]);
});
