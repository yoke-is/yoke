import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { importPKCS8, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handle, type HostingEnv } from "../../hosting/src/dispatcher";
import worker, { type Env } from "../src/index";
import { scriptName } from "../src/deploy";
import { signedUp } from "./signedUp";

const RELAY = "https://relay-staging.yoke.is";
const CHECK_KEY = "local-only-test-key-not-a-real-secret";
type Row = { id: string; made: number; expires: number | null; used: number | null };
type Stored = { id: string; expires: number; used?: unknown };

let sequence = 0;
let owner: string;
let name: string;
let settings: Env;
let hosting: HostingEnv;
let clerkUp: boolean;
let allow: boolean;
let limited: string[];
/** Every body the relay answered, to look for what must not be in it. */
let answers: string[];

const meter = () => env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(name));
const ask = async (request: Request) => {
  const response = await worker.fetch(request, settings);
  answers.push(await response.clone().text());
  return response;
};
const token = async (user: string, claims: Record<string, string>, typ: string) => (await signedUp(user), new SignJWT(claims))
  .setProtectedHeader({ alg: "RS256", typ }).setSubject(user).setIssuer(env.CLERK_ISSUER).setExpirationTime("5m")
  .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));

/** The owner's Mac, or someone else's, asking about a project called `site`. */
async function mac(method: string, path = "", body?: unknown, as = owner): Promise<Response> {
  const text = body === undefined ? undefined : JSON.stringify(body);
  const headers: Record<string, string> = { authorization: `Bearer ${await token(as, { client_id: env.CLERK_AUDIENCE }, "at+jwt")}` };
  if (text !== undefined) headers["content-length"] = String(text.length);
  return ask(new Request(`${RELAY}/api/deploys/site${path}`, { method, headers, ...(text === undefined ? {} : { body: text }) }));
}
const deploy = (room?: string, product = "") => mac("POST", product, { files: [{ path: "/index.html", data: btoa("<h1>hi</h1>") }], ...(room ? { room } : {}) });
const list = async () => (await (await mac("GET", "/links")).json<{ links: Row[] }>()).links;
async function addLink(): Promise<{ id: string; secret: string }> {
  const answer = await mac("POST", "/links");
  expect(answer.status).toBe(200);
  const { id, url } = await answer.json<{ id: string; url: string }>();
  const address = new URL(url);
  expect(address.origin + address.pathname + address.search).toBe(`${RELAY}/preview/${name}`);
  return { id, secret: new URLSearchParams(address.hash.slice(1)).get("link")! };
}
const stored = (key: string) => runInDurableObject(meter(), (_, state) => state.storage.get(key));
const edit = (change: (link: Stored) => Stored) => runInDurableObject(meter(), async (_, state) => {
  await state.storage.put("access_links", (await state.storage.get<Stored[]>("access_links"))!.map(change));
});

/** One person's browser: all it carries between requests for the product is the product's cookie. */
function browser(user: string, product = name) {
  let cookie = "";
  const at = (path: string) => handle(new Request(`https://site--${product}--staging.yoke-site.com${path}`, { headers: cookie ? { cookie } : {} }), hosting,
    ((request: Request) => worker.fetch(request, settings)) as typeof fetch);
  const file = async () => (await at("/app.js")).status;
  const grant = async (link?: string) => ask(new Request(`${RELAY}/api/preview-grants/${product}`, {
    method: "POST", headers: { authorization: `Bearer ${await token(user, { azp: RELAY, sid: "sess_preview" }, "JWT")}` },
    ...(link === undefined ? {} : { body: JSON.stringify({ link }) }),
  }));
  const enter = async (granted: string) => {
    cookie = ((await at(`/__yoke/access?grant=${granted}`)).headers.get("set-cookie") ?? "").split(";")[0]!;
    return file();
  };
  return {
    file, grant, enter,
    /** Signs in on the relay's page, with or without a link, and asks the product for a file. */
    async open(link?: string) {
      const answer = await grant(link);
      return answer.ok ? enter((await answer.json<{ token: string }>()).token) : answer.status;
    },
  };
}

/** A sharing room of the owner's, with the given people let in. */
async function roomWith(...people: string[]) {
  const id = `${"e".repeat(26)}${String(sequence).padStart(6, "0")}`;
  const room = env.ROOMS.get(env.ROOMS.idFromName(id));
  await room.init("org_links", owner, { role: "org:admin", name: "Owner", email: "" }, "project", id, true);
  const sql = (query: string, ...values: (string | number)[]) => runInDurableObject(room, (_, state) => { state.storage.sql.exec(query, ...values); });
  const admit = async (user: string) => {
    await sql("INSERT INTO members (id, admitted, created, role) VALUES (?, 1, ?, 'viewer')", user, Date.now());
    await sql("INSERT INTO people (id, role, name, email, checked, issuer) VALUES (?, 'project:member', 'Guest', '', ?, ?)", user, Date.now(), env.CLERK_ISSUER);
  };
  for (const user of people) await admit(user);
  return { id, admit, forgetChecks: () => sql("UPDATE people SET checked = 0") };
}

beforeEach(async () => {
  owner = `user_links${sequence++}`;
  name = await scriptName(owner, "site");
  clerkUp = true;
  allow = true;
  limited = [];
  answers = [];
  settings = {
    ...env, DEPLOY_ENABLED: "1", DEPLOY_ALLOWED_USERS: `${owner} user_other`, DEPLOY_HOSTING_CHECK_KEY: CHECK_KEY,
    DEPLOY_DISPATCH_NAMESPACE: "yoke-user-staging", DEPLOY_CONTENT_DOMAIN: "yoke-site.com", DEPLOY_HOST_SUFFIX: "--staging",
    ROOMS_RL: { limit: async ({ key }: { key: string }) => { limited.push(key); return { success: allow }; } },
  } as Env;
  hosting = {
    CONTENT_DOMAIN: "yoke-site.com", HOST_SUFFIX: "--staging", LOGIN_ORIGIN: RELAY, ACCESS_CHECK_KEY: CHECK_KEY,
    DISPATCHER: { get: () => ({ fetch: async () => new Response("the file") }) },
  } as unknown as HostingEnv;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.origin === "https://cf.test") return Response.json({ success: true, result: url.pathname.endsWith("/assets-upload-session") ? { jwt: "upload-jwt" } : null });
    if (url.origin === "https://sparkle.test") return new Response(null, { status: 204 });
    if (url.origin === "https://api.clerk.test" && clerkUp) return Response.json({ id: url.pathname.split("/").pop(), first_name: "Guest" });
    throw new TypeError(`no answer from ${url.origin}`);
  });
  expect((await deploy()).status).toBe(200);
});
afterEach(() => vi.restoreAllMocks());

describe("a link for one person", () => {
  it("lets in someone outside the project, and from then on without the link", async () => {
    const { id, secret } = await addLink();
    const ada = browser("user_ada");
    expect(await ada.file()).toBe(403);
    expect(await ada.open()).toBe(403);
    const [unused] = await list();
    expect(unused).toMatchObject({ id, used: null });
    expect(unused!.expires! - unused!.made).toBe(7 * 24 * 60 * 60 * 1000);
    expect(await ada.open(secret)).toBe(200);
    // Without the link, and with it again, as when the first answer was lost on the way.
    for (const link of [undefined, secret]) expect(await browser("user_ada").open(link)).toBe(200);
    const [link] = await list();
    expect(link).toMatchObject({ id, expires: null });
    expect(Math.abs(Date.now() - link!.used!)).toBeLessThan(60_000);
  });

  it("lets in one person, even when two use it at once", async () => {
    const { secret } = await addLink();
    const both = await Promise.all(["user_ada", "user_sam"].map((user) => browser(user).open(secret)));
    expect(both.sort()).toEqual([200, 403]);
    expect(await browser("user_eve").open(secret)).toBe(403);
  });

  it("opens the one product it was made for, when its project has several", async () => {
    const docs = await scriptName(owner, "site.docs");
    expect((await deploy(undefined, ".docs")).status).toBe(200);
    const { id, url } = await (await mac("POST", ".docs/links")).json<{ id: string; url: string }>();
    const [page, secret] = url.split("#link=");
    expect(page).toBe(`${RELAY}/preview/${docs}`);
    const ada = browser("user_ada", docs);
    expect(await browser("user_ada").open(secret)).toBe(403);
    expect(await ada.open(secret)).toBe(200);
    expect(await browser("user_ada").open()).toBe(403);
    expect(await list()).toEqual([]);
    expect(await (await mac("GET", ".docs/links")).json()).toMatchObject({ links: [{ id, used: expect.any(Number) }] });
    expect((await mac("DELETE", `.docs/links/${id}`)).status).toBe(200);
    expect(await ada.file()).toBe(403);
  });

  it("refuses a used, expired, removed or made-up link, or another product's, with one and the same answer", async () => {
    const used = await addLink(), expired = await addLink(), removed = await addLink();
    expect(await browser("user_ada").open(used.secret)).toBe(200);
    await edit((link) => link.id === expired.id ? { ...link, expires: Date.now() - 1 } : link);
    expect((await mac("DELETE", `/links/${removed.id}`)).status).toBe(200);
    const elsewhere = env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(await scriptName(owner, "elsewhere")));
    await elsewhere.beforeDeploy(owner, "elsewhere", await scriptName(owner, "elsewhere"));
    await elsewhere.markGuarded("https://elsewhere.example.test");
    const other = await elsewhere.makeLink(owner);
    expect(other.ok).toBe(true);
    const answer = async (link?: string) => { const r = await browser("user_eve").grant(link); return [r.status, await r.text()]; };
    const refused = await answer();
    expect(refused).toEqual([403, '{"error":"not_member"}']);
    for (const secret of [used.secret, expired.secret, removed.secret, (other as { secret: string }).secret, "f".repeat(64), ""]) expect(await answer(secret)).toEqual(refused);
  });

  it("isn't used up by someone who can already open the product, nor when the relay can't tell whether they can", async () => {
    const room = await roomWith("user_member");
    expect((await deploy(room.id)).status).toBe(200);
    const { secret } = await addLink();
    for (const user of [owner, "user_member"]) expect(await browser(user).open(secret)).toBe(200);
    await room.forgetChecks();
    clerkUp = false;
    expect((await browser("user_member").grant(secret)).status).toBe(503);
    clerkUp = true;
    expect((await mac("PUT", "/access", { access: "public" })).status).toBe(200);
    const passer = browser("user_passer");
    expect(await passer.open(secret)).toBe(200);
    expect((await mac("PUT", "/access", { access: "permissioned" })).status).toBe(200);
    expect(await passer.file()).toBe(403);
    expect((await list())[0]!.used).toBeNull();
    expect(await browser("user_ada").open(secret)).toBe(200);
  });

  it("stops working on the next file once it's removed, and leaves everyone else in", async () => {
    const { id, secret } = await addLink();
    const ada = browser("user_ada"), host = browser(owner);
    expect(await ada.open(secret)).toBe(200);
    expect(await host.open()).toBe(200);
    const { token: pending } = await (await ada.grant()).json<{ token: string }>();
    expect((await mac("DELETE", `/links/${id}`)).status).toBe(200);
    expect(await ada.file()).toBe(403);
    expect(await ada.open(secret)).toBe(403);
    expect(await host.file()).toBe(200);
    expect(await list()).toEqual([]);
    // A new link lets them in again, but brings back neither the old session nor the old grant.
    const again = browser("user_ada");
    expect(await again.open((await addLink()).secret)).toBe(200);
    expect(await ada.file()).toBe(403);
    expect(await ada.enter(pending)).toBe(403);
    expect((await mac("DELETE", `/links/${id}`)).status).toBe(404);
  });

  it("leaves in someone who has since joined the project when their link is removed", async () => {
    const room = await roomWith();
    expect((await deploy(room.id)).status).toBe(200);
    const { id, secret } = await addLink();
    expect(await browser("user_ada").open(secret)).toBe(200);
    await room.admit("user_ada");
    expect((await mac("DELETE", `/links/${id}`)).status).toBe(200);
    expect(await browser("user_ada").open()).toBe(200);
  });

  it("outlasts going Public and back, a new version, a rollback and a pause, though a switch ends sessions", async () => {
    const { secret } = await addLink(), spare = await addLink();
    const ada = browser("user_ada");
    expect(await ada.open(secret)).toBe(200);
    for (const access of ["public", "permissioned"]) expect((await mac("PUT", "/access", { access })).status).toBe(200);
    expect(await ada.file()).toBe(403);
    expect(await ada.open()).toBe(200);
    expect((await deploy()).status).toBe(200);
    expect((await mac("POST", "/rollback")).status).toBe(200);
    expect(await ada.open()).toBe(200);
    await runInDurableObject(meter(), async (_, state) => { await state.storage.put("meter", { ...await state.storage.get<object>("meter"), state: "paused" }); });
    // Paused shuts everyone out; it isn't the link's doing, and the answer doesn't say it is.
    for (const user of ["user_ada", "user_sam"]) expect((await browser(user).grant(spare.secret)).status).toBe(402);
    expect((await deploy()).status).toBe(200);
    expect(await ada.open()).toBe(200);
    expect(await browser("user_sam").open(spare.secret)).toBe(200);
  });

  it.each(["Take down", "a takedown that reached only the live list"])("is gone after %s, with every grant and session, also once deployed again", async (how) => {
    const used = await addLink(), unused = await addLink();
    const ada = browser("user_ada"), host = browser(owner);
    expect(await ada.open(used.secret)).toBe(200);
    expect(await host.open()).toBe(200);
    const { token: pending } = await (await host.grant()).json<{ token: string }>();
    if (how === "Take down") expect((await mac("DELETE")).status).toBe(200);
    else {
      await env.CREDITS.get(env.CREDITS.idFromName(owner)).setDeployLive("site", false);
      await runInDurableObject(meter(), async (_, state) => { await state.storage.put("meter", { ...await state.storage.get<object>("meter"), paid_until: Date.now() - 1 }); });
      await runDurableObjectAlarm(meter());
    }
    expect(await stored("access_links")).toBeUndefined();
    expect(await stored("access_grants")).toBeUndefined();
    expect((await ada.grant(unused.secret)).status).toBe(404);
    expect((await deploy()).status).toBe(200);
    expect(await list()).toEqual([]);
    for (const secret of [undefined, used.secret, unused.secret]) expect(await browser("user_ada").open(secret)).toBe(403);
    expect(await ada.file()).toBe(403);
    expect(await host.file()).toBe(403);
    expect(await host.enter(pending)).toBe(403);
  });

  it("is gone when the product was taken down before links were cleared with it", async () => {
    const { secret } = await addLink();
    const ada = browser("user_ada");
    expect(await ada.open(secret)).toBe(200);
    await runInDurableObject(meter(), async (_, state) => { await state.storage.put("meter", { ...await state.storage.get<object>("meter"), state: "down" }); });
    expect((await deploy()).status).toBe(200);
    expect(await ada.file()).toBe(403);
    expect(await ada.open()).toBe(403);
  });

  it("is gone when it was made while a deploy that failed was bringing the product back", async () => {
    expect((await mac("DELETE")).status).toBe(200);
    expect(await meter().beforeDeploy(owner, "site", name)).toEqual({ ok: true, was: "down" });
    const { secret } = await addLink();
    expect((await browser("user_ada").grant(secret)).status).toBe(200);
    await meter().uploadFailed("down");
    expect(await stored("access_links")).toBeUndefined();
    expect(await stored("access_grants")).toBeUndefined();
  });

  it("is gone when its owner deletes their account", async () => {
    const { secret } = await addLink(), unused = await addLink();
    const ada = browser("user_ada");
    expect(await ada.open(secret)).toBe(200);
    const bearer = await token(owner, { client_id: env.CLERK_AUDIENCE }, "at+jwt");
    expect((await ask(new Request(`${RELAY}/api/account`, { method: "DELETE", headers: { authorization: `Bearer ${bearer}` } }))).status).toBe(204);
    expect(await stored("access_links")).toBeUndefined();
    expect(await stored("access_grants")).toBeUndefined();
    expect(await ada.file()).toBe(404);
    for (const link of [undefined, secret, unused.secret]) expect((await browser("user_ada").grant(link)).status).toBe(404);
  });

  it("is listed, made and removed only by the owner, and no answer names who used it or repeats its secret", async () => {
    const { id, secret } = await addLink();
    expect(answers.filter((body) => body.includes(secret))).toHaveLength(1);
    expect(await browser("user_ada").open(secret)).toBe(200);
    for (const as of ["user_ada", "user_other"]) {
      expect(await (await mac("GET", "/links", undefined, as)).json()).toEqual({ links: [] });
      expect((await mac("POST", "/links", undefined, as)).ok).toBe(false);
      expect((await mac("DELETE", `/links/${id}`, undefined, as)).ok).toBe(false);
    }
    expect((await ask(new Request(`${RELAY}/api/deploys/site/links`))).status).toBe(401);
    expect((await ask(new Request(`${RELAY}/api/deploys/site/links/${id}`, { method: "DELETE" }))).status).toBe(401);
    for (const path of ["./links", ".docs.v2/links"]) expect((await mac("GET", path)).status).toBe(404);
    expect((await mac("PUT", "/links")).status).toBe(405);
    expect((await mac("GET", `/links/${id}`)).status).toBe(405);
    expect(await list()).toEqual([{ id, made: expect.any(Number), expires: null, used: expect.any(Number) }]);
    expect(answers.filter((body) => body.includes(secret))).toHaveLength(1);
    expect(answers.filter((body) => body.includes("user_ada"))).toEqual([]);
    expect(JSON.stringify(await stored("access_links"))).not.toContain(secret);
  });

  it("needs a live product that has the access check and an owner who isn't blocked", async () => {
    const make = async () => { const r = await mac("POST", "/links"); return [r.status, await r.text()]; };
    const used = await addLink(), unused = await addLink();
    const ada = browser("user_ada");
    expect(await ada.open(used.secret)).toBe(200);
    const account = env.CREDITS.get(env.CREDITS.idFromName(owner));
    await account.setDeployBlocked(true);
    expect(await make()).toEqual([403, '{"error":"blocked"}']);
    // Nobody can open it, which isn't the link's doing, and the answer doesn't say it is.
    expect(await ada.file()).toBe(404);
    for (const link of [undefined, unused.secret]) expect((await browser("user_sam").grant(link)).status).toBe(404);
    await account.setDeployBlocked(false);
    expect(await ada.file()).toBe(200);
    await runInDurableObject(meter(), async (_, state) => { await state.storage.delete("guarded"); });
    expect(await make()).toEqual([409, '{"error":"redeploy_required"}']);
    for (const link of [undefined, unused.secret]) expect((await browser("user_sam").grant(link)).status).toBe(404);
    await runInDurableObject(meter(), async (_, state) => { await state.storage.put("guarded", true); });
    expect(await browser("user_sam").open(unused.secret)).toBe(200);
    expect((await mac("DELETE")).status).toBe(200);
    expect(await make()).toEqual([404, '{"error":"nothing_live"}']);
  });

  it("is one of 50 at most, not counting expired ones, and of 10 a minute; removing is never held up", async () => {
    const { secret } = await addLink();
    expect(await browser("user_ada").open(secret)).toBe(200);
    for (let n = 1; n < 50; n++) expect((await meter().makeLink(owner)).ok).toBe(true);
    expect([(await mac("POST", "/links")).status, answers.at(-1)]).toEqual([409, '{"error":"too_many_links"}']);
    const { id } = (await list()).at(-1)!;
    // A used link has no end date; an unused one past its date gives its place back.
    await edit((link) => link.used || link.id === id ? { ...link, expires: Date.now() - 1 } : link);
    expect(await list()).toHaveLength(49);
    const { id: last } = await addLink();
    expect(await stored("access_links")).toHaveLength(50);
    expect(limited.at(-1)).toBe(`preview-link:${owner}`);
    allow = false;
    expect((await mac("POST", "/links")).status).toBe(429);
    expect((await mac("DELETE", `/links/${last}`)).status).toBe(200);
  });
});
