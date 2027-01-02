import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { importPKCS8, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handle, type HostingEnv } from "../../hosting/src/dispatcher";
import { APP_DATA_KEEP_MS, MAX_APP_KEYS, MAX_APP_VALUE_BYTES } from "../src/appData";
import { scriptName } from "../src/deploy";
import { createHostingCheck } from "../src/hostingCheck";
import worker, { type Env } from "../src/index";

const DAY = 24 * 60 * 60 * 1000;
const secret = "local-only-test-key-not-a-real-secret";
const relayEnv = { ...env, DEPLOY_HOSTING_CHECK_KEY: secret, LINK_RL: undefined } as unknown as Env;
let sequence = 0, name: string, owner: string, guest: string, origin: string;
const meter = () => env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(name));
const ledger = (user: string) => env.CREDITS.get(env.CREDITS.idFromName(user));
const reached = vi.fn();
const hosting = { CONTENT_DOMAIN: "users.example.test", LOGIN_ORIGIN: "https://relay.example.test", ACCESS_CHECK_KEY: secret, DISPATCHER: { get: () => ({ fetch: async () => { reached(); return new Response("the app"); } }) } } as unknown as HostingEnv;
const throughRelay = ((request: Request) => worker.fetch(request, relayEnv)) as unknown as typeof fetch;

const mark = "d".repeat(64);
/** A browser that signed in to the app itself as `user`, or, not its `own`, was handed a link: what the
 *  app's own page is answered there. */
async function browser(user: string, own = true) {
  const session = await meter().exchangeGrant((await meter().issueGrant(user, false, undefined, own ? mark : undefined))!, mark);
  return (method: string, key?: string, init: { body?: string; headers?: Record<string, string> } = {}) => handle(new Request(`${origin}/__yoke/data${key === undefined ? "" : `/${key}`}`, {
    method, body: init.body,
    headers: { cookie: `__Host-yoke-preview=${session}`, "sec-fetch-site": "same-origin", ...(method === "GET" ? {} : { origin }), ...init.headers },
  }), hosting, throughRelay);
}
const said = async (response: Response) => [response.status, (await response.json<{ error?: string }>()).error];
const stored = () => runInDurableObject(meter(), async (_, state) => [...(await state.storage.list({ prefix: "app_" })).keys()]);

beforeEach(async () => {
  vi.useRealTimers();
  reached.mockClear();
  owner = `user_app${sequence}`; guest = `user_guest${sequence++}`;
  name = await scriptName(owner, "site");
  origin = `https://project--${name}.users.example.test`;
  await ledger(owner).setDeployLive("site", true);
  await runInDurableObject(meter(), async (_, state) => {
    await state.storage.put({
      meter: { user: owner, project: "site", name, period: 1, paid_until: Date.now() + 60 * DAY, state: "live" }, guarded: true, namespace_current: { script: `${name}-v${"f".repeat(20)}`, tenant: "e".repeat(20) },
      access_links: [{ id: "a".repeat(32), hash: "none", made: 1, expires: 2, used: { by: guest, at: 1 } }],
    });
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("a private hosted app's own data", () => {
  it("shows a person the same data from two browsers, and nobody else's", async () => {
    const mac = await browser(owner), phone = await browser(owner), other = await browser(guest);
    expect(await said(await mac("GET", "words"))).toEqual([404, "no_value"]);
    const saved = await mac("PUT", "words", { body: '["hola"]' });
    expect(saved.status).toBe(200);
    const read = await phone("GET", "words");
    expect(await read.json()).toEqual(["hola"]);
    expect(read.headers.get("etag")).toBe(saved.headers.get("etag"));
    expect(read.headers.get("cache-control")).toBe("no-store");
    expect(await said(await other("GET", "words"))).toEqual([404, "no_value"]);
    await other("PUT", "words", { body: '["ciao"]' });
    expect(await (await phone("GET", "words")).json()).toEqual(["hola"]);
    expect(await (await phone("GET")).json()).toEqual({ entries: [{ key: "words", bytes: 8, version: expect.stringMatching(/^[0-9a-f]{16}$/), updated: expect.any(Number) }] });
    expect(reached).not.toHaveBeenCalled();
  });

  it("refuses a change made to an older copy, and gives the newer one's version", async () => {
    const mac = await browser(owner), phone = await browser(owner);
    const first = (await mac("PUT", "words", { body: "1", headers: { "if-none-match": "*" } })).headers.get("etag")!;
    const second = (await phone("PUT", "words", { body: "2", headers: { "if-match": first } })).headers.get("etag")!;
    const late = await mac("PUT", "words", { body: "3", headers: { "if-match": first } });
    expect(late.headers.get("etag")).toBe(second);
    expect(await said(late)).toEqual([412, "changed"]);
    expect(await said(await mac("PUT", "words", { body: "3", headers: { "if-none-match": "*" } }))).toEqual([412, "changed"]);
    expect(await said(await mac("DELETE", "words", { headers: { "if-match": first } }))).toEqual([412, "changed"]);
    expect(await said(await mac("PUT", "words", { body: "3", headers: { "if-match": "newest" } }))).toEqual([400, "invalid_version"]);
    expect(await (await mac("GET", "words")).json()).toBe(2);
  });

  it("deletes one key, or everything of one person's", async () => {
    const mac = await browser(owner), other = await browser(guest);
    for (const key of ["a", "b", "constructor"]) await mac("PUT", key, { body: "1" });
    await other("PUT", "a", { body: "2" });
    expect((await mac("DELETE", "a")).status).toBe(200);
    expect(await said(await mac("DELETE", "a"))).toEqual([404, "no_value"]);
    // An address drops "." and "..", and an empty key is a page's mistake: none may mean "everything".
    for (const key of ["", ".", "%2e"]) expect(await said(await mac("DELETE", key))).toEqual([400, "invalid_key"]);
    expect((await (await mac("GET")).json<{ entries: { key: string }[] }>()).entries.map((e) => e.key)).toEqual(["b", "constructor"]);
    expect((await mac("DELETE")).status).toBe(200);
    expect(await stored()).toEqual([`app_index:${guest}`, `app_value:${guest}:a`]);
  });

  it("answers only the app's own page, not a neighbour on the same domain", async () => {
    const mac = await browser(owner);
    await mac("PUT", "words", { body: "1" });
    for (const site of ["same-site", "cross-site", "none"]) expect(await said(await mac("GET", "words", { headers: { "sec-fetch-site": site } }))).toEqual([403, "own_page_only"]);
    const neighbour = `https://other--ydp-${"0".repeat(20)}.users.example.test`;
    for (const method of ["PUT", "DELETE"]) expect(await said(await mac(method, "words", { body: method === "PUT" ? "2" : undefined, headers: { origin: neighbour } }))).toEqual([403, "own_page_only"]);
    // A browser too old to say where a request comes from still names the origin on a write.
    const session = await meter().exchangeGrant((await meter().issueGrant(owner, false, undefined, mark))!, mark);
    const old = await handle(new Request(`${origin}/__yoke/data/words`, { method: "DELETE", headers: { cookie: `__Host-yoke-preview=${session}` } }), hosting, throughRelay);
    expect(await said(old)).toEqual([403, "own_page_only"]);
    expect(await (await mac("GET", "words")).json()).toBe(1);
  });

  it("needs a signed-in person who can still open a Private app", async () => {
    const mac = await browser(owner), other = await browser(guest);
    await other("PUT", "words", { body: "1" });
    const nobody = async () => said(await handle(new Request(`${origin}/__yoke/data/words`, { headers: { "sec-fetch-site": "same-origin" } }), hosting, throughRelay));
    expect(await nobody()).toEqual([403, "sign_in_required"]);
    await runInDurableObject(meter(), (_, state) => state.storage.delete("access_links"));
    for (const method of ["GET", "PUT", "DELETE"]) expect(await said(await other(method, "words", { body: method === "PUT" ? "2" : undefined }))).toEqual([403, "sign_in_required"]);
    await runInDurableObject(meter(), (_, state) => state.storage.put("access", "admins"));
    expect((await mac("PUT", "words", { body: "1" })).status).toBe(200);
    expect(await said(await other("GET", "words"))).toEqual([403, "sign_in_required"]);
    await runInDurableObject(meter(), (_, state) => state.storage.put("access", "public"));
    expect(await said(await mac("GET", "words"))).toEqual([403, "private_only"]);
    expect(await nobody()).toEqual([403, "private_only"]);
    await runInDurableObject(meter(), async (_, state) => state.storage.put("meter", { ...(await state.storage.get<object>("meter")), state: "paused" }));
    expect(await said(await mac("GET", "words"))).toEqual([503, "paused"]);
  });

  it("saves nothing for a browser that was handed a link, until it signs in itself", async () => {
    const jar = new Map<string, string>();
    const visit = async (path: string, init: RequestInit = {}) => {
      const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), "sec-fetch-site": "same-origin", ...(init.method ? { origin } : {}) };
      const answer = await handle(new Request(origin + path, { ...init, headers }), hosting, throughRelay);
      const [, k, v] = /^([^=]+)=([^;]+)/.exec(answer.headers.get("set-cookie") ?? "") ?? [];
      if (k) jar.set(k, v);
      return answer;
    };
    // The sender's link, even one that carries the mark of the sender's own browser.
    for (const sent of [undefined, mark]) {
      await visit(`/__yoke/access?grant=${await meter().issueGrant(owner, false, undefined, sent)}`);
      expect((await visit("/")).status).toBe(200);
      expect(await said(await visit("/__yoke/data/words", { method: "PUT", body: "1" }))).toEqual([403, "sign_in_required"]);
    }
    expect(await stored()).toEqual([]);
    const to = await visit("/__yoke/sign-in?return=/list");
    const [page, fragment] = to.headers.get("location")!.split("#"), asked = new URLSearchParams(fragment);
    expect([to.status, page, asked.get("return")]).toEqual([303, `https://relay.example.test/preview/${name}`, "/list"]);
    expect(asked.get("state")).toMatch(/^[a-f0-9]{64}$/);
    expect(to.headers.get("set-cookie")).toMatch(/^__Host-yoke-browser=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Lax/);
    // The address holds only the mark's hash.
    expect(to.headers.get("set-cookie")).not.toContain(asked.get("state"));
    // A second tab signing in at the same time keeps the first one's mark.
    expect((await visit("/__yoke/sign-in")).headers.get("location")).toContain(asked.get("state"));
    const bearer = await new SignJWT({ client_id: env.CLERK_AUDIENCE }).setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
      .setSubject(guest).setIssuer(env.CLERK_ISSUER).setExpirationTime("1h").sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
    const granted = await worker.fetch(new Request(`https://relay.example.test/api/preview-grants/${name}`, { method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify({ state: asked.get("state") }) }), { ...relayEnv, ROOMS_RL: undefined } as unknown as Env);
    await visit(`/__yoke/access?grant=${(await granted.json<{ token: string }>()).token}`);
    expect((await visit("/__yoke/data/words", { method: "PUT", body: "1" })).status).toBe(200);
    expect(await stored()).toEqual([`app_index:${guest}`, `app_value:${guest}:words`]);
  });

  it("keeps a page opened as an installed app signed in for 30 days, its data included, once this browser signs in", async () => {
    const jar = new Map<string, string>();
    const visit = async (path: string, init: RequestInit = {}) => {
      const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), "sec-fetch-site": "same-origin", ...(init.method ? { origin } : {}) };
      const answer = await handle(new Request(new URL(path, origin), { ...init, headers }), hosting, throughRelay);
      const [, k, v] = /^([^=]+)=([^;]+)/.exec(answer.headers.get("set-cookie") ?? "") ?? [];
      if (k) jar.set(k, v);
      return answer;
    };
    const next = (r: Response) => { expect(r.status).toBe(303); return r.headers.get("location")!; };
    const save = async () => said(await visit("/__yoke/data/words", { method: "PUT", body: "1" }));
    // Kept, a link someone else made still saves nothing here.
    await visit(`/__yoke/access?grant=${await meter().issueGrant(owner)}`);
    expect((await visit("/__yoke/open")).headers.get("set-cookie")).toContain("Max-Age=2592000");
    expect(await save()).toEqual([403, "sign_in_required"]);
    jar.clear();

    const asked = new URLSearchParams(new URL(next(await visit(next(await visit("/__yoke/open?to=%2Flist"))))).hash.slice(1));
    expect(asked.get("return")).toBe("/__yoke/open?signed=1&to=%2Flist");
    const signedIn = await meter().issueGrant(guest, false, undefined, asked.get("state")!);
    const opened = await visit(next(await visit(`/__yoke/access?grant=${signedIn}&return=${encodeURIComponent(asked.get("return")!)}`)));
    expect([next(opened), opened.headers.get("set-cookie")]).toEqual(["/list", expect.stringContaining("Max-Age=2592000")]);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start + 29 * DAY });
    expect((await save())[0]).toBe(200);
    vi.setSystemTime(start + 31 * DAY);
    expect(await save()).toEqual([403, "sign_in_required"]);
  });

  it("takes JSON up to the limits, and says which one was reached", async () => {
    const mac = await browser(owner);
    for (const body of ["", "{", "not json"]) expect(await said(await mac("PUT", "a", { body }))).toEqual([400, "invalid_json"]);
    for (const key of ["a/b", "_a", "a".repeat(65), "a%20b"]) expect(await said(await mac("PUT", key, { body: "1" }))).toEqual([400, "invalid_key"]);
    const largest = JSON.stringify("x".repeat(MAX_APP_VALUE_BYTES - 2));
    expect(await said(await mac("PUT", "a", { body: largest + " " }))).toEqual([413, "value_too_large"]);
    for (let n = 0; n < 16; n++) expect((await mac("PUT", `big${n}`, { body: largest })).status).toBe(200);
    expect(await said(await mac("PUT", "more", { body: "1" }))).toEqual([409, "full"]);
    expect((await mac("PUT", "big0", { body: largest })).status).toBe(200);
    await mac("DELETE");
    await mac("PUT", "k0", { body: "1" });
    await runInDurableObject(meter(), (_, state) => state.storage.put(`app_index:${owner}`, Object.fromEntries(Array.from({ length: MAX_APP_KEYS }, (_, n) => [`k${n}`, { bytes: 1, version: "0".repeat(16), updated: 1 }]))));
    expect(await said(await mac("PUT", "one-more", { body: "1" }))).toEqual([409, "full"]);
    expect((await mac("PUT", "k0", { body: "2" })).status).toBe(200);
  });

  it("limits how often one session asks", async () => {
    const mac = await browser(owner);
    const keys: string[] = [];
    vi.spyOn(relayEnv as { LINK_RL?: unknown }, "LINK_RL", "get").mockReturnValue({ limit: async ({ key }: { key: string }) => { keys.push(key); return { success: false }; } });
    expect(await said(await mac("GET", "words"))).toEqual([429, "rate_limited"]);
    expect(keys).toEqual([expect.stringMatching(/^app-data:[0-9a-f]{64}$/)]);
  });

  it("answers only the hosting server, for exactly the body it signed", async () => {
    const session = (await meter().exchangeGrant((await meter().issueGrant(owner, false, undefined, mark))!, mark))!;
    const url = `https://relay.example.test/api/preview-data/${name}/words`;
    const signed = await createHostingCheck(url, session, secret, Date.now(), { method: "PUT", body: "1" });
    expect((await worker.fetch(new Request(url, { method: "PUT", body: "2", headers: signed.headers }), relayEnv)).status).toBe(404);
    expect((await worker.fetch(new Request(url, { headers: { "x-yoke-preview-grant": session } }), relayEnv)).status).toBe(404);
    expect((await worker.fetch(new Request(url.replace("relay.example.test", "relay.internal"), { headers: { "x-yoke-preview-grant": session } }), relayEnv)).status).toBe(404);
    expect((await worker.fetch(signed, relayEnv)).status).toBe(200);
  });
});

describe("when a hosted app's data goes", () => {
  it("waits 30 days after a takedown, and is there if the app is deployed again", async () => {
    await (await browser(owner))("PUT", "words", { body: "1" });
    await meter().takenDown();
    const alarm = () => runInDurableObject(meter(), (_, state) => state.storage.getAlarm());
    expect(await alarm()).toBeGreaterThan(Date.now() + APP_DATA_KEEP_MS - 5000);
    await meter().beforeDeploy(owner, "site", name);
    expect(await (await (await browser(owner))("GET", "words")).json()).toBe(1);
    // A second takedown starts a new 30 days, and a failed deploy in between leaves them as they were.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * DAY });
    await meter().takenDown();
    const again = (await alarm())!;
    expect(again).toBeGreaterThan(Date.now() + APP_DATA_KEEP_MS - 5000);
    vi.setSystemTime(Date.now() + 10 * DAY);
    const paid = await meter().beforeDeploy(owner, "site", name);
    await meter().uploadFailed(paid.ok ? paid.was : "none");
    expect(await alarm()).toBe(again);
    await meter().takenDown();
    expect(await alarm()).toBe(again);
    vi.setSystemTime(again - 1000);
    expect(await runDurableObjectAlarm(meter())).toBe(true);
    expect(await stored()).toContain(`app_value:${owner}:words`);
    vi.setSystemTime((await alarm())!);
    expect(await runDurableObjectAlarm(meter())).toBe(true);
    expect(await stored()).toEqual([]);
    expect(await alarm()).toBeNull();
  });

  it("waits 30 days again when a renewal finds the app taken down some other way", async () => {
    await (await browser(owner))("PUT", "words", { body: "1" });
    await meter().takenDown();
    await meter().beforeDeploy(owner, "site", name);
    await ledger(owner).setDeployLive("site", false);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61 * DAY });
    expect(await runDurableObjectAlarm(meter())).toBe(true);
    expect(await stored()).toContain(`app_value:${owner}:words`);
    expect(await runInDurableObject(meter(), (_, state) => state.storage.getAlarm())).toBe(Date.now() + APP_DATA_KEEP_MS);
  });

  it("goes when its person deletes their account, and none is kept for them after", async () => {
    // One id is the start of the other, so deleting by the id alone would take both.
    const longer = `${guest}0`;
    await runInDurableObject(meter(), (_, state) => state.storage.put("access_links", [guest, longer].map((by) => ({ id: by, hash: "none", made: 1, expires: 2, used: { by, at: 1 } }))));
    const mine = await browser(guest), theirs = await browser(longer);
    await mine("PUT", "words", { body: "1" }); await theirs("PUT", "words", { body: "2" });
    expect(await ledger(guest).appDataNames()).toEqual([name]);
    await ledger(guest).setDeployBlocked(true);
    await meter().eraseAppData(guest);
    expect(await stored()).toEqual([`app_index:${longer}`, `app_value:${longer}:words`]);
    expect(await said(await mine("PUT", "words", { body: "1" }))).toEqual([403, "sign_in_required"]);
    expect(await (await theirs("GET", "words")).json()).toBe(2);
  });
});
