import { env, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { createHostingCheck, verifyHostingCheck } from "../src/hostingCheck";
import worker, { type Env } from "../src/index";
import { scriptName } from "../src/deploy";
import { handle, type HostingEnv } from "../../hosting/src/dispatcher";

it("exchanges a namespace preview bootstrap through the real relay and meter before dispatch", async () => {
  const owner = "user_hosting_roundtrip", name = await scriptName(owner, "site"), script = name + "-v" + "f".repeat(20);
  const meter = env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(name));
  await runInDurableObject(meter, async (_, state) => {
    await state.storage.put({ meter: { user: owner, project: "site", name, state: "live", paid_until: Date.now() + 10000, period: 1 }, guarded: true, access: "permissioned", namespace_current: { script, tenant: "e".repeat(20) } });
  });
  const get = vi.fn(() => ({ fetch: async () => new Response("real authorized asset") }));
  const hosting = { CONTENT_DOMAIN: "users.example.test", LOGIN_ORIGIN: "https://relay.example.test", ACCESS_CHECK_KEY: secret, DISPATCHER: { get } } as unknown as HostingEnv;
  const settings = { ...env, DEPLOY_HOSTING_CHECK_KEY: secret } as Env;
  const transport = ((request: Request) => worker.fetch(request, settings)) as typeof fetch;
  const root = `https://site--${name}.users.example.test`;
  const bootstrap = (await meter.issueGrant(owner))!;
  expect((await handle(new Request(root + "/asset", { headers: { cookie: "__Host-yoke-preview=" + bootstrap } }), hosting, transport)).status).toBe(403);
  expect(get).not.toHaveBeenCalled();
  const opened = await handle(new Request(root + "/__yoke/access?grant=" + bootstrap + "&return=%2Fasset"), hosting, transport);
  expect(opened.status).toBe(303); expect(opened.headers.get("location")).toBe("/asset");
  const cookie = opened.headers.get("set-cookie")!;
  expect(cookie).not.toContain(bootstrap); expect(cookie).toContain("Max-Age=28800");
  const asset = await handle(new Request(root + "/asset", { headers: { cookie: cookie.split(";")[0] } }), hosting, transport);
  expect(asset.status).toBe(200); expect(await asset.text()).toBe("real authorized asset"); expect(get).toHaveBeenCalledOnce();
  const spent = await handle(new Request(root + "/__yoke/access?grant=" + bootstrap + "&return=%2Fasset"), hosting, transport);
  expect(spent.status).toBe(403); const page = await spent.text(); expect(page).toContain('href="/__yoke/sign-in?return=%2Fasset"'); expect(page).not.toContain(bootstrap);
});

const secret = "local-only-test-key-not-a-real-secret";
it("binds the service proof to method, URL, grant and a short time window", async () => {
  const url = "https://relay.example.test/api/preview-access/ydp-" + "a".repeat(20);
  const now = Date.now();
  const request = await createHostingCheck(url, "test-grant", secret, now);
  expect(await verifyHostingCheck(request, secret, now)).toBe(true);
  expect(await verifyHostingCheck(request, "another-local-test-key-never-used-live", now)).toBe(false);
  expect(await verifyHostingCheck(new Request(url + "x", request), secret, now)).toBe(false);
  const headers = new Headers(request.headers); headers.set("x-yoke-preview-grant", "different");
  expect(await verifyHostingCheck(new Request(url, { headers }), secret, now)).toBe(false);
  expect(await verifyHostingCheck(request, secret, now + 31_000)).toBe(false);
  expect(await verifyHostingCheck(request, undefined, now)).toBe(false);
});

it("permits only a signed cross-account check to resolve a public namespace script", async () => {
  const name = await scriptName("user_hosting_check", "site");
  const script = name + "-v" + "f".repeat(20);
  const meter = env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(name));
  await runInDurableObject(meter, async (_, state) => {
    await state.storage.put({ meter: { user: "user_hosting_check", project: "site", name, state: "live", paid_until: Date.now() + 10000, period: 1 }, access: "public", namespace_current: { script, tenant: "e".repeat(20) } });
  });
  const settings = { ...env, DEPLOY_HOSTING_CHECK_KEY: secret } as Env;
  const url = "https://relay.example.test/api/preview-access/" + name;
  expect((await worker.fetch(new Request(url), settings)).status).toBe(404);
  const signed = await createHostingCheck(url, "", secret);
  const response = await worker.fetch(signed, settings);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, script, tenant: "e".repeat(20) });
});

it("does not combine an old authorization decision with a newly published build", async () => {
  const name = await scriptName("user_hosting_atomic", "site");
  const meter = env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(name));
  const old = name + "-v" + "1".repeat(20), next = name + "-v" + "2".repeat(20);
  const room = env.ROOMS.get(env.ROOMS.idFromName("c".repeat(32)));
  await room.init("org_atomic", "user_hosting_atomic", { role: "org:admin", name: "Owner", email: "" }, "project", "c".repeat(32), true);
  await runInDurableObject(room, async (_, state) => {
    state.storage.sql.exec("INSERT INTO members (id, admitted, created, role) VALUES ('user_atomic_guest', 1, ?, 'viewer')", Date.now());
    state.storage.sql.exec("INSERT INTO people (id, role, name, email, checked, issuer) VALUES ('user_atomic_guest', 'project:member', 'Guest', '', ?, ?)", Date.now(), env.CLERK_ISSUER);
  });
  await runInDurableObject(meter, async (_, state) => {
    await state.storage.put({ meter: { user: "user_hosting_atomic", project: "site", name, state: "live", paid_until: Date.now() + 10000, period: 1 }, guarded: true, access_room: "c".repeat(32), namespace_current: { script: old, tenant: "a".repeat(20) } });
  });
  const grant = await meter.issueGrant("user_atomic_guest");
  const session = await meter.exchangeGrant(grant!);
  await meter.namespacePending(next, "projects");
  await runInDurableObject(room, async (instance, state) => {
    const gate = instance as typeof instance & { releaseCheck?: () => void; originalCheck?: typeof instance.canViewDeploy };
    gate.originalCheck = instance.canViewDeploy;
    Object.getPrototypeOf(instance).canViewDeploy = async () => {
      const waiting = new Promise<void>(resolve => { gate.releaseCheck = resolve; });
      await state.storage.put("gate_entered", true);
      await waiting; return true;
    };
  });
  try {
    const decision = meter.resolveAccess(session!);
    await vi.waitFor(async () => expect(await runInDurableObject(room, (_, state) => state.storage.get("gate_entered"))).toBe(true), { timeout: 5000 });
    const publish = meter.namespaceUploaded(next, "b".repeat(20), "projects");
    // Give the competing RPC time to publish if the authorization gate is absent.
    await new Promise(resolve => setTimeout(resolve, 100));
    await runInDurableObject(room, instance => (instance as typeof instance & { releaseCheck?: () => void }).releaseCheck?.());
    expect((await decision).script).toBe(old);
    await publish;
    expect((await meter.namespaceTarget())?.script).toBe(next);
  } finally {
    await runInDurableObject(room, instance => {
      const gate = instance as typeof instance & { releaseCheck?: () => void; originalCheck?: typeof instance.canViewDeploy };
      gate.releaseCheck?.(); if (gate.originalCheck) Object.getPrototypeOf(instance).canViewDeploy = gate.originalCheck;
    });
  }
}, 15000);
