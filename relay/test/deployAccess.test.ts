import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";
import { scriptName } from "../src/deploy";
import { GRANT_MS, keepFragment, PREVIEW_SESSION_MS, previewLogin, previewReturn } from "../src/deployAccess";
import { SignJWT, importPKCS8 } from "jose";

let sequence = 0;
let name: string;
let owner: string;
const meter = () => env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(name));
beforeEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  owner = `user_access${sequence++}`;
  name = await scriptName(owner, "site");
  await runInDurableObject(meter(), async (_, state) => {
    await state.storage.put("meter", { user: owner, project: "site", name, period: 1, paid_until: Date.now() + GRANT_MS * 2, state: "live" });
    await state.storage.put("guarded", true);
  });
});

describe("preview access", () => {
  it("exchanges a one-use five-minute link for a bounded browser session", async () => {
    const bootstrap = await meter().issueGrant(owner);
    expect(await meter().checkAccess(bootstrap!)).toBe(false);
    const exchange = (token: string) => worker.fetch(new Request(`https://relay.internal/api/preview-access/${name}?exchange=1`, { headers: { "x-yoke-preview-grant": token } }), env as Env);
    const response = await exchange(bootstrap!);
    expect(response.status).toBe(200);
    const answer = await response.json<{ session: string; expires_in: number }>();
    expect(answer.session).toMatch(/^[a-f0-9]{64}\.[a-f0-9]{64}$/);
    expect(answer.session).not.toBe(bootstrap);
    expect(answer.expires_in).toBe(8 * 60 * 60);
    expect(await meter().checkAccess(bootstrap!)).toBe(false);
    expect((await exchange(bootstrap!)).status).toBe(403);
    expect((await exchange(answer.session)).status).toBe(403);
    expect(await meter().checkAccess(answer.session)).toBe(true);
    await meter().setAccess(owner, "public"); await meter().setAccess(owner, "permissioned");
    expect(await meter().checkAccess(answer.session)).toBe(false);
  });
  it("keeps an active browser session when repeated opens abandon their bootstrap links", async () => {
    const session = await meter().exchangeGrant((await meter().issueGrant(owner))!);
    for (let n = 0; n < 12; n++) await meter().issueGrant(owner);
    expect(await meter().checkAccess(session!)).toBe(true);
    await runInDurableObject(meter(), async (_, state) => {
      const rows = await state.storage.get<{ kind: string }[]>("access_grants");
      expect(rows!.filter(g => g.kind === "bootstrap")).toHaveLength(5);
      expect(rows!.filter(g => g.kind === "session")).toHaveLength(1);
    });
  });
  it("gives a screenshot a visit of minutes that never pushes out the person's own browser sessions", async () => {
    const mine = await meter().exchangeGrant((await meter().issueGrant(owner))!);
    let shot: string | null = null;
    for (let n = 0; n < 12; n++) shot = await meter().exchangeGrant((await meter().issueGrant(owner, true))!);
    expect(await meter().checkAccess(shot!)).toBe(true);
    expect(await meter().checkAccess(mine!)).toBe(true);
    await runInDurableObject(meter(), async (_, state) => {
      const rows = await state.storage.get<{ expires: number; brief?: true }[]>("access_grants");
      expect(rows!.map(g => !!g.brief)).toEqual([false, true, true, true, true, true]);
      for (const g of rows!.slice(1)) expect(g.expires - Date.now()).toBeLessThanOrEqual(GRANT_MS);
    });
    await meter().setAccess(owner, "public"); await meter().setAccess(owner, "permissioned");
    expect(await meter().checkAccess(shot!)).toBe(false);
  });
  it("keeps an installed page signed in for 30 days from each time it is opened, whatever a browser does", async () => {
    const keep = (token: string) => worker.fetch(new Request(`https://relay.internal/api/preview-access/${name}?keep=1`, { headers: { "x-yoke-preview-grant": token } }), env as Env);
    const session = async (brief = false) => (await meter().exchangeGrant((await meter().issueGrant(owner, brief))!))!;
    const phone = await session();
    expect(await (await keep(phone)).json()).toMatchObject({ ok: true, kept: 2592000 });
    for (let n = 0; n < 6; n++) await session();
    expect(await meter().checkAccess(phone)).toBe(true);
    const rows = () => runInDurableObject(meter(), (_, state) => state.storage.get<{ expires: number; kept?: boolean }[]>("access_grants"));
    const left = (await rows())!.filter(g => g.kept).map(g => g.expires - Date.now());
    expect(left).toHaveLength(1);
    expect(Math.abs(left[0] - 30 * 24 * 60 * 60 * 1000)).toBeLessThan(5000);
    // A sixth one drops the one opened longest ago: the phone was opened again since.
    const others: string[] = [];
    for (let n = 0; n < 4; n++) { others.push(await session()); await keep(others[n]!); }
    await keep(phone); await keep(await session());
    expect(await Promise.all([phone, ...others].map(t => meter().checkAccess(t)))).toEqual([true, false, true, true, true]);
    // Neither a screenshot's session nor a link not yet used is kept.
    expect(await (await keep(await session(true))).json()).not.toHaveProperty("kept");
    expect((await keep((await meter().issueGrant(owner))!)).status).toBe(403);
    expect((await keep("a".repeat(64) + "." + "b".repeat(64))).status).toBe(403);
    await meter().setAccess(owner, "public"); await meter().setAccess(owner, "permissioned");
    expect((await keep(phone)).status).toBe(403);
  });
  it("refuses an installed page to someone taken off it, at once", async () => {
    const link = await meter().makeLink(owner) as { id: string; secret: string };
    const guest = `${owner}_guest`;
    const token = await meter().exchangeGrant((await meter().issueGrant(guest, false, link.secret))!);
    expect(await meter().keepSession(token!)).toBe(true);
    await runInDurableObject(meter(), (_, state) => state.storage.delete("access_links"));
    expect(await meter().checkAccess(token!)).toBe(false);
    expect(await meter().keepSession(token!)).toBe(false);
  });
  it("rejects forged exchanges even on public previews and expires browser sessions on the server", async () => {
    await meter().setAccess(owner, "public");
    const exchange = (token: string) => worker.fetch(new Request(`https://relay.internal/api/preview-access/${name}?exchange=1`, { headers: { "x-yoke-preview-grant": token } }), env as Env);
    expect((await exchange("a".repeat(64) + "." + "b".repeat(64))).status).toBe(403);
    await meter().setAccess(owner, "permissioned");
    const session = await meter().exchangeGrant((await meter().issueGrant(owner))!);
    await runInDurableObject(meter(), async (_, state) => {
      const grants = await state.storage.get<{ expires: number; kind: string }[]>("access_grants");
      expect(grants).toHaveLength(1); expect(grants![0].kind).toBe("session");
      expect(grants![0].expires - Date.now()).toBeGreaterThan(PREVIEW_SESSION_MS - 5000);
      await state.storage.put("access_grants", grants!.map(g => ({ ...g, expires: Date.now() - 1 })));
    });
    expect(await meter().checkAccess(session!)).toBe(false);
  });
  it("keeps only same-origin relative return paths", () => {
    expect(previewReturn("/settings/profile?tab=security#section")).toBe("/settings/profile?tab=security#section");
    for (const value of [null, "https://evil.example", "//evil.example/path", "/\\evil.example", "/.//evil.example", "/a/..//evil.example", "/__yoke/access?grant=x"]) expect(previewReturn(value)).toBe("/");
  });
  it("uses the same nonce in the login CSP and scripts and allows only the existing sign-in sources", async () => {
    const issuer = new URL(env.CLERK_ISSUER).hostname;
    const configured = { ...env, CLERK_PUBLISHABLE_KEY: "pk_test_" + btoa(issuer + "$").replace(/=+$/, "") } as Env;
    const page = previewLogin(configured, name, true);
    expect(page.status).toBe(200);
    const html = await page.text();
    const nonces = [...html.matchAll(/nonce="([^"]+)"/g)].map(m => m[1]);
    expect(nonces).toHaveLength(3);
    expect(new Set(nonces).size).toBe(1);
    const policy = page.headers.get("content-security-policy")!;
    expect(policy).toContain(`'nonce-${nonces[0]}'`);
    expect(policy).toContain("connect-src 'self' " + env.CLERK_ISSUER);
    expect(policy).toContain("worker-src 'self' blob:");
    expect(previewLogin({ ...configured, CLERK_PUBLISHABLE_KEY: undefined }, name, true).status).toBe(503);
    const signIn = previewLogin(configured, name, false);
    const signInBody = await signIn.text();
    const captureNonce = /'nonce-([^']+)'/.exec(signIn.headers.get("content-security-policy")!)![1];
    expect(signInBody).toContain(`<script nonce="${captureNonce}">(${keepFragment.toString()})(window, "${name}");</script>`);
    expect(signInBody.indexOf("history.replaceState")).toBeLessThan(signInBody.indexOf(`${env.CLERK_ISSUER}/npm/@clerk/`));
  });
  it("moves a link's secret and a return path from the address to this preview's storage, and clears the address even with storage off", () => {
    const visit = (hash: string, setItem: (key: string, value: string) => void) => {
      const page = { address: hash, paste: (_hash: string) => {} };
      const location = { hash, pathname: `/preview/${name}`, search: "?a=1" };
      keepFragment({
        location, sessionStorage: { setItem },
        history: { replaceState: (_, __, to) => { page.address = to; location.hash = ""; } },
        addEventListener: (_, changed) => { page.paste = (next) => { page.address = location.hash = next; changed(); }; },
      }, name);
      return page;
    };
    const clean = `/preview/${name}?a=1`, kept: Record<string, string> = {};
    const page = visit("#link=s3cret&return=%2Fdraft%3Fview%3D2&state=mark", (key, value) => { kept[key] = value; });
    expect(page.address).toBe(clean);
    expect(kept).toEqual({ [`yoke-preview-link:${name}`]: "s3cret", [`yoke-preview-return:${name}`]: "/draft?view=2", [`yoke-preview-state:${name}`]: "mark" });
    page.paste("#link=another");
    expect([page.address, kept[`yoke-preview-link:${name}`]]).toEqual([clean, "another"]);
    expect(visit("#link=s3cret", () => { throw new Error("storage off"); }).address).toBe(clean);
    expect(visit("#log-in", () => { throw new Error("nothing to keep"); }).address).toBe("#log-in");
  });
  it("validates room ownership before charging and clears closed sharing on a redeploy", async () => {
    const fresh = await scriptName(owner, "fresh");
    const freshMeter = env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(fresh));
    const account = env.CREDITS.get(env.CREDITS.idFromName(owner));
    await account.open(true);
    const before = (await account.account()).balance_units;
    expect(await freshMeter.beforeDeploy(owner, "fresh", fresh, Date.now(), "f".repeat(32))).toEqual({ ok: false, error: "not_project_owner" });
    expect((await account.account()).balance_units).toBe(before);
    const room = "b".repeat(31) + String(sequence % 10);
    await env.ROOMS.get(env.ROOMS.idFromName(room)).init("org_access", owner, { role: "org:admin", name: "Owner", email: "" }, "project", room, true);
    expect(await meter().setAccess(owner, "permissioned", room)).toBe(true);
    await meter().beforeDeploy(owner, "site", name);
    await runInDurableObject(meter(), async (_, state) => { expect(await state.storage.get("access_room")).toBe(room); });
    await meter().commitRoom();
    await runInDurableObject(meter(), async (_, state) => { expect(await state.storage.get("access_room")).toBeUndefined(); });
  });

  it("does not let repeated opens fill the global grant cap or lock out the owner", async () => {
    for (let n = 0; n < 12; n++) expect(await meter().issueGrant(owner)).not.toBeNull();
    await runInDurableObject(meter(), async (_, state) => {
      const grants = await state.storage.get<unknown[]>("access_grants");
      expect(grants).toHaveLength(5);
    });
    expect(await meter().issueGrant(owner)).not.toBeNull();
  });

  it("does not expose the internal access-check route on a public hostname", async () => {
    const external = await worker.fetch(new Request(`https://relay.test/api/preview-access/${name}`), env as Env);
    expect(external.status).toBe(404);
    const internal = await worker.fetch(new Request(`https://relay.internal/api/preview-access/${name}`), env as Env);
    expect(internal.status).toBe(403);
  });
  it("accepts a browser session only for preview grants, with the relay authorized party pinned", async () => {
    const key = await importPKCS8(env.TEST_JWT_PRIVATE, "RS256");
    const session = (azp: string) => new SignJWT({ azp, sid: "sess_preview" }).setProtectedHeader({ alg: "RS256", typ: "JWT" }).setSubject(owner).setIssuer(env.CLERK_ISSUER).setExpirationTime("1m").sign(key);
    const ask = (token: string, path = `/api/preview-grants/${name}`) => worker.fetch(new Request("https://relay.test" + path, { method: "POST", headers: { authorization: `Bearer ${token}` } }), env as Env);
    expect((await ask(await session("https://evil.example"))).status).toBe(401);
    const valid = await session("https://relay-staging.yoke.is");
    expect((await ask(valid)).status).toBe(200);
    expect((await ask(valid, "/api/deploys/site/grant")).status).toBe(401);
  });
  it("refuses an anonymous and a signed-in non-member's request, and admits an admitted member's", async () => {
    const room = "c".repeat(31) + String(sequence % 10);
    const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
    await stub.init("org_access", owner, { role: "org:admin", name: "Owner", email: "" }, "project", room, true);
    expect(await meter().setAccess(owner, "permissioned", room)).toBe(true);
    const clerk = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ id: "user_visitor", first_name: "Guest" }));
    const key = await importPKCS8(env.TEST_JWT_PRIVATE, "RS256");
    const signIn = async (user: string) => {
      const token = await new SignJWT({ azp: "https://relay-staging.yoke.is", sid: "sess_preview" }).setProtectedHeader({ alg: "RS256", typ: "JWT" }).setSubject(user).setIssuer(env.CLERK_ISSUER).setExpirationTime("1m").sign(key);
      return worker.fetch(new Request(`https://relay.test/api/preview-grants/${name}`, { method: "POST", headers: { authorization: `Bearer ${token}` } }), env as Env);
    };
    const open = (token?: string, query = "") => worker.fetch(new Request(`https://relay.internal/api/preview-access/${name}${query}`, { headers: token ? { "x-yoke-preview-grant": token } : {} }), env as Env);
    expect((await open()).status).toBe(403);
    const refused = await signIn("user_visitor");
    expect([refused.status, await refused.json()]).toEqual([403, { error: "not_member" }]);
    await runInDurableObject(stub, async (_, state) => {
      state.storage.sql.exec("INSERT INTO members (id, admitted, created, role) VALUES (?, 1, ?, 'viewer')", "user_visitor", Date.now());
    });
    const admitted = await signIn("user_visitor");
    expect(admitted.status).toBe(200);
    const { session } = await (await open((await admitted.json<{ token: string }>()).token, "?exchange=1")).json<{ session: string }>();
    expect((await open(session)).status).toBe(200);
    // Once the last answer is too old to trust, an unreachable sign-in service refuses them.
    await runInDurableObject(stub, async (_, state) => { state.storage.sql.exec("UPDATE people SET checked = 0"); });
    clerk.mockRejectedValue(new TypeError("network down"));
    expect((await open(session)).status).toBe(503);
  });

  it("opens an Admins only preview to its owner, its Admins and whoever used a link, and refuses every other role at once", async () => {
    const room = "d".repeat(31) + String(sequence % 10);
    const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
    await stub.init("org_access", owner, { role: "org:admin", name: "Owner", email: "" }, "project", room, true);
    const people = { user_adm: ["owner", 1], user_waiting: ["owner", 0], user_lead: ["lead", 1], user_collab: ["collaborator", 1], user_viewer: ["viewer", 1], user_odd: ["Owner", 1] } as const;
    await runInDurableObject(stub, async (_, state) => {
      for (const [id, [role, admitted]] of Object.entries(people)) {
        state.storage.sql.exec("INSERT INTO members (id, admitted, created, role) VALUES (?, ?, ?, ?)", id, admitted, Date.now(), role);
        state.storage.sql.exec("INSERT INTO people (id, role, name, email, checked, issuer) VALUES (?, 'project:member', 'Someone', '', ?, ?)", id, Date.now(), env.CLERK_ISSUER);
      }
    });
    const key = await importPKCS8(env.TEST_JWT_PRIVATE, "RS256");
    const token = (user: string) => new SignJWT({ azp: "https://relay-staging.yoke.is", sid: "sess_preview" }).setProtectedHeader({ alg: "RS256", typ: "JWT" }).setSubject(user).setIssuer(env.CLERK_ISSUER).setExpirationTime("1m").sign(key);
    const signIn = async (user: string) => worker.fetch(new Request(`https://relay.test/api/preview-grants/${name}`, { method: "POST", headers: { authorization: `Bearer ${await token(user)}` } }), env as Env);
    const open = async (session: string) => (await worker.fetch(new Request(`https://relay.internal/api/preview-access/${name}`, { headers: { "x-yoke-preview-grant": session } }), env as Env)).status;
    const enter = async (user: string) => (await meter().exchangeGrant((await meter().issueGrant(user))!))!;
    const setRole = (user: string, role: string) => runInDurableObject(stub, async (_, state) => { state.storage.sql.exec("UPDATE members SET role = ? WHERE id = ?", role, user); });

    expect(await meter().setAccess(owner, "permissioned", room)).toBe(true);
    const before = await enter("user_collab");
    expect(await open(before)).toBe(200);
    expect(await meter().changeAccess(owner, "admins", room)).toEqual({ ok: true, before: "permissioned" });
    expect(await meter().access()).toBe("admins");
    expect(await open(before)).toBe(403);

    expect((await signIn(owner)).status).toBe(200);
    expect((await signIn("user_adm")).status).toBe(200);
    for (const user of ["user_waiting", "user_lead", "user_collab", "user_viewer", "user_odd", "user_stranger"]) {
      const refused = await signIn(user);
      expect([user, refused.status, await refused.json()]).toEqual([user, 403, { error: "not_member" }]);
    }

    // The role is read again for each file, so an open session ends with it.
    const session = await enter("user_adm");
    expect(await open(session)).toBe(200);
    await setRole("user_adm", "collaborator");
    expect(await open(session)).toBe(403);
    await setRole("user_adm", "owner");
    expect(await open(session)).toBe(200);

    const link = await meter().makeLink(owner);
    if (!link.ok) throw new Error(link.error);
    expect(await meter().issueGrant("user_viewer", false, link.secret)).not.toBeNull();
    expect(await open(await enter("user_viewer"))).toBe(200);

    // A setting this relay doesn't know, as from a newer one, is no wider than Admins only.
    await runInDurableObject(meter(), async (_, state) => { await state.storage.put("access", "someday"); });
    expect((await signIn("user_collab")).status).toBe(403);
    // With no room, nobody's role can be told: it is the deployer's alone.
    expect(await meter().setAccess(owner, "admins")).toBe(true);
    expect((await signIn("user_adm")).status).toBe(403);
    expect((await signIn(owner)).status).toBe(200);
  });

  it("defaults to permissioned and never accepts an arbitrary token or unsigned identity", async () => {
    expect(await meter().access()).toBe("permissioned");
    expect(await meter().checkAccess("")).toBe(false);
    expect(await meter().checkAccess("a".repeat(64))).toBe(false);
    expect(await meter().issueGrant("user_stranger")).toBeNull();
    const r = await worker.fetch(new Request(`https://relay.test/api/preview-grants/${name}`, { method: "POST", headers: { authorization: "Bearer user_owner" } }), env as Env);
    expect(r.status).toBe(401);
  });

  it("scopes an owner's short-lived grant to one preview and expires it", async () => {
    const grant = await meter().issueGrant(owner);
    expect(grant).toMatch(/^[a-f0-9]{64}\.[a-f0-9]{64}$/);
    expect(await meter().checkAccess(grant!)).toBe(false);
    const tampered = grant!.slice(0, -1) + (grant!.endsWith("0") ? "1" : "0");
    expect(await meter().checkAccess(tampered)).toBe(false);
    expect(await meter().exchangeGrant(tampered)).toBeNull();
    const another = env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(await scriptName(owner, "another")));
    expect(await another.checkAccess(grant!)).toBe(false);
    expect(await another.exchangeGrant(grant!)).toBeNull();
    await runInDurableObject(meter(), async (_, state) => {
      const rows = await state.storage.get<{ hash: string; user: string; expires: number }[]>("access_grants");
      expect(JSON.stringify(rows)).not.toContain(grant);
      await state.storage.put("access_grants", rows!.map(g => ({ ...g, expires: Date.now() - 1 })));
    });
    expect(await meter().checkAccess(grant!)).toBe(false);
    expect(await meter().exchangeGrant(grant!)).toBeNull();
  });

  it("only lets the owner switch access, invalidates old grants, and fails closed after takedown", async () => {
    const grant = await meter().issueGrant(owner);
    expect(await meter().setAccess("user_stranger", "public")).toBe(false);
    expect(await meter().checkAccess("")).toBe(false);
    expect(await meter().setAccess(owner, "public")).toBe(true);
    expect(await meter().checkAccess("")).toBe(true);
    expect(await meter().setAccess(owner, "permissioned")).toBe(true);
    expect(await meter().checkAccess(grant!)).toBe(false);
    await meter().setAccess(owner, "public");
    await meter().takenDown();
    expect(await meter().checkAccess("")).toBe(false);
  });

  it("starts a preview deployed again after a takedown as permissioned, and keeps the setting of one that was up or paused", async () => {
    const redeployed = async () => { await meter().beforeDeploy(owner, "site", name); return meter().access(); };
    await meter().setAccess(owner, "public");
    expect(await redeployed()).toBe("public");
    await runInDurableObject(meter(), async (_, state) => { await state.storage.put("meter", { ...await state.storage.get<object>("meter"), state: "paused" }); });
    expect(await redeployed()).toBe("public");
    await meter().takenDown();
    expect(await redeployed()).toBe("permissioned");
    expect(await meter().checkAccess("")).toBe(false);
  });

  it("never binds another owner's room and a block revokes both public and granted access", async () => {
    expect(await meter().setAccess(owner, "permissioned", "f".repeat(32))).toBe(false);
    const grant = await meter().issueGrant(owner);
    const session = await meter().exchangeGrant(grant!);
    await env.CREDITS.get(env.CREDITS.idFromName(owner)).setDeployBlocked(true);
    expect(await meter().checkAccess(grant!)).toBe(false);
    expect(await meter().checkAccess(session!)).toBe(false);
    expect(await meter().issueGrant(owner)).toBeNull();
    await meter().setAccess(owner, "public");
    expect(await meter().checkAccess("")).toBe(false);
  });

  it("checks admitted project membership again after a guest is removed", async () => {
    const room = "a".repeat(31) + String(sequence % 10);
    const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
    await stub.init("org_access", owner, { role: "org:admin", name: "Owner", email: "owner@example.test" }, "project", room, true);
    await runInDurableObject(stub, async (_, state) => {
      state.storage.sql.exec("INSERT INTO members (id, admitted, created, role) VALUES (?, 0, ?, 'viewer')", "user_guest", Date.now());
      state.storage.sql.exec("INSERT INTO people (id, role, name, email, checked, issuer) VALUES (?, 'project:member', 'Guest', '', ?, ?)", "user_guest", Date.now(), env.CLERK_ISSUER);
    });
    expect(await meter().setAccess(owner, "permissioned", room)).toBe(true);
    expect(await meter().issueGrant("user_guest")).toBeNull();
    await runInDurableObject(stub, async (_, state) => { state.storage.sql.exec("UPDATE members SET admitted = 1 WHERE id = ?", "user_guest"); });
    const grant = await meter().issueGrant("user_guest");
    expect(grant).not.toBeNull();
    expect(await meter().checkAccess(grant!)).toBe(false);
    const session = await meter().exchangeGrant(grant!);
    expect(await meter().checkAccess(session!)).toBe(true);
    const pending = await meter().issueGrant("user_guest");
    await runInDurableObject(stub, async (_, state) => { state.storage.sql.exec("DELETE FROM members WHERE id = ?", "user_guest"); });
    expect(await meter().checkAccess(grant!)).toBe(false);
    expect(await meter().checkAccess(session!)).toBe(false);
    expect(await meter().exchangeGrant(pending!)).toBeNull();
    expect(await meter().issueGrant("user_guest")).toBeNull();
  });
});
