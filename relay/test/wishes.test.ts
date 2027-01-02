import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { importPKCS8, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handle, type HostingEnv } from "../../hosting/src/dispatcher";
import { scriptName } from "../src/deploy";
import { createHostingCheck } from "../src/hostingCheck";
import worker, { type Env } from "../src/index";
import { MAX_WAITING, MAX_WISH, MAX_WISHES_A_DAY, WISH_KEEP_MS, type Waiting } from "../src/wishes";

const DAY = 24 * 60 * 60 * 1000;
const secret = "local-only-test-key-not-a-real-secret";
const mark = "d".repeat(64);
let relayEnv: Env;
let sequence = 0, name: string, owner: string, guest: string, other: string, origin: string;
const meter = (of = name) => env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(of));
const ledger = (user: string) => env.CREDITS.get(env.CREDITS.idFromName(user));
const reached = vi.fn();
const hosting = { CONTENT_DOMAIN: "users.example.test", LOGIN_ORIGIN: "https://relay.example.test", ACCESS_CHECK_KEY: secret, DISPATCHER: { get: () => ({ fetch: async () => { reached(); return new Response("<p>the app</p>", { headers: { "content-type": "text/html" } }); } }) } } as unknown as HostingEnv;
const throughRelay = ((request: Request) => worker.fetch(request, relayEnv)) as unknown as typeof fetch;
const id = (n: number) => n.toString(16).padStart(16, "0");

const put = (values: Record<string, unknown>, of = name) => runInDurableObject(meter(of), (_, state) => state.storage.put(values));
async function product(of: string, project: string) {
  await ledger(owner).setDeployLive(project, true);
  await put({
    meter: { user: owner, project, name: of, period: 1, paid_until: Date.now() + 60 * DAY, state: "live" }, guarded: true, namespace: "yoke-user-test", namespace_current: { script: `${of}-v${"f".repeat(20)}`, tenant: "e".repeat(20) },
    access_links: [guest, other].map((by) => ({ id: by, hash: "none", made: 1, expires: 2, used: { by, at: 1 } })),
  }, of);
}

type Init = { body?: unknown; headers?: Record<string, string>; path?: string };
/** A browser signed in to the product as `user`, or, not its `own`, handed a link made by them. */
async function browser(user: string, own = true, of = name) {
  const session = await meter(of).exchangeGrant((await meter(of).issueGrant(user, false, undefined, own ? mark : undefined))!, mark);
  const at = `https://project--${of}.users.example.test`;
  return (method: string, path = "/__yoke/wishes", { body, headers }: Init = {}) => handle(new Request(at + path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { cookie: `__Host-yoke-preview=${session}`, "sec-fetch-site": "same-origin", ...(method === "GET" ? {} : { origin: at }), ...headers },
  }), hosting, throughRelay);
}
type Browser = Awaited<ReturnType<typeof browser>>;
const send = (from: Browser, n: number, wish = `wish ${n}`) => from("POST", undefined, { body: { id: id(n), wish } });
const said = async (response: Response) => [response.status, (await response.json<{ error?: string }>()).error];
const mine = async (from: Browser) => (await from("GET")).json<{ open: boolean; blocked: boolean; wishes: { id: string; state: string; wish?: string }[] }>();

const bearer = async (user: string) => "Bearer " + await new SignJWT({ client_id: env.CLERK_AUDIENCE }).setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
  .setSubject(user).setIssuer(env.CLERK_ISSUER).setExpirationTime("1h").sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
/** What the owner's app asks the relay. */
const app = async (method: string, path = "", body?: unknown, user = owner, project = "site") => worker.fetch(new Request(`https://relay.example.test/api/deploys/${project}/wishes${path}`, { method, headers: { authorization: await bearer(user) }, body: body === undefined ? undefined : JSON.stringify(body) }), relayEnv);
const waiting = async () => (await app("GET")).json<Waiting>();
const alarm = () => runInDurableObject(meter(), (_, state) => state.storage.getAlarm());

beforeEach(async () => {
  reached.mockClear();
  owner = `user_maker${sequence}`; guest = `user_wisher${sequence}`; other = `user_other${sequence++}`;
  relayEnv = { ...env, DEPLOY_HOSTING_CHECK_KEY: secret, DEPLOY_ENABLED: "1", DEPLOY_ALLOWED_USERS: owner, LINK_RL: undefined, ROOMS_RL: undefined } as unknown as Env;
  name = await scriptName(owner, "site");
  origin = `https://project--${name}.users.example.test`;
  await product(name, "site");
  expect(await (await app("PUT", "/open", { open: true })).json()).toEqual({ open: true });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("sending a wish", () => {
  it("reaches the owner's app with a code in place of the person", async () => {
    const [a, b] = [await browser(guest), await browser(other)];
    const sent = await send(a, 1, "  it reminded me the evening before ");
    expect([sent.status, await sent.json()]).toEqual([201, { status: "kept" }]);
    await send(a, 2); await send(b, 3);
    const got = await waiting();
    expect(got).toEqual({ open: true, blocked: [], deleted: [], wishes: [
      { id: id(1), person: expect.stringMatching(/^p_[0-9a-f]{16}$/), at: expect.any(Number), wish: "it reminded me the evening before" },
      { id: id(2), person: got.wishes[0].person, at: expect.any(Number), wish: "wish 2" },
      { id: id(3), person: expect.stringMatching(/^p_/), at: expect.any(Number), wish: "wish 3" }] });
    expect(got.wishes[2].person).not.toBe(got.wishes[0].person);
    for (const who of [guest, other]) expect(JSON.stringify(got)).not.toContain(who);
    expect(reached).not.toHaveBeenCalled();
  });

  it("gives the same person another code in another product", async () => {
    const second = await scriptName(owner, "site.journal");
    await product(second, "site.journal");
    await app("PUT", "/open", { open: true }, owner, "site.journal");
    await send(await browser(guest), 1); await send(await browser(guest, true, second), 1);
    const there = await (await app("GET", "", undefined, owner, "site.journal")).json<Waiting>();
    expect(there.wishes).toHaveLength(1);
    expect(there.wishes[0].person).not.toBe((await waiting()).wishes[0].person);
  });

  it("is refused to someone not signed in, or handed a link someone else made", async () => {
    const nobody = await handle(new Request(`${origin}/__yoke/wishes`, { method: "POST", headers: { origin, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ id: id(1), wish: "x" }) }), hosting, throughRelay);
    expect(await said(nobody)).toEqual([403, "sign_in_required"]);
    const handed = await browser(guest, false);
    for (const method of ["GET", "POST"]) expect(await said(await handed(method, undefined, method === "POST" ? { body: { id: id(1), wish: "x" } } : {}))).toEqual([403, "sign_in_required"]);
    expect((await waiting()).wishes).toEqual([]);
  });

  it("is refused to a neighbouring product, and so is reading or taking back", async () => {
    const a = await browser(guest);
    await send(a, 1);
    const neighbour = { origin: `https://other--ydp-${"0".repeat(20)}.users.example.test`, "sec-fetch-site": "same-site" };
    expect(await said(await a("POST", undefined, { body: { id: id(2), wish: "x" }, headers: neighbour }))).toEqual([403, "own_page_only"]);
    // A browser too old for Sec-Fetch-Site still names the origin.
    expect(await said(await a("POST", undefined, { body: { id: id(2), wish: "x" }, headers: { ...neighbour, "sec-fetch-site": "same-origin" } }))).toEqual([403, "own_page_only"]);
    expect(await said(await a("DELETE", `/__yoke/wishes/${id(1)}`, { headers: neighbour }))).toEqual([403, "own_page_only"]);
    expect(await said(await a("GET", undefined, { headers: { "sec-fetch-site": "same-site" } }))).toEqual([403, "own_page_only"]);
    expect((await waiting()).wishes.map((w) => w.id)).toEqual([id(1)]);
    // A session for one product is none in another.
    const second = await scriptName(owner, "site.journal");
    await product(second, "site.journal");
    await app("PUT", "/open", { open: true }, owner, "site.journal");
    const session = await meter(second).exchangeGrant((await meter(second).issueGrant(guest, false, undefined, mark))!, mark);
    expect(await said(await a("GET", undefined, { headers: { cookie: `__Host-yoke-preview=${session}` } }))).toEqual([403, "sign_in_required"]);
  });

  it("is refused once wishes are off, or to someone blocked, who can still list and take back their own", async () => {
    const a = await browser(guest), b = await browser(other);
    for (const n of [1, 2]) await send(a, n);
    await send(b, 3);
    const person = (await waiting()).wishes[0].person;
    expect((await app("PUT", `/blocked/${person}`)).status).toBe(204);
    expect(await said(await send(a, 4))).toEqual([403, "blocked"]);
    const theirs = await mine(a);
    expect(theirs).toMatchObject({ open: true, blocked: true });
    expect(theirs.wishes.map((w) => w.id).sort()).toEqual([id(1), id(2)]);
    expect((await a("DELETE", `/__yoke/wishes/${id(1)}`)).status).toBe(204);
    expect((await send(b, 5)).status).toBe(201);
    expect((await waiting()).blocked).toEqual([person]);
    await app("DELETE", `/blocked/${person}`);
    expect((await send(a, 4)).status).toBe(201);

    await app("PUT", "/open", { open: false });
    expect(await said(await send(a, 6))).toEqual([404, "wishes_off"]);
    expect(await mine(a)).toMatchObject({ open: false, blocked: false });
    expect((await a("DELETE", `/__yoke/wishes/${id(2)}`)).status).toBe(204);
    expect((await mine(a)).wishes.map((w) => w.id)).toEqual([id(4)]);
    // The app goes on collecting.
    expect(await waiting()).toMatchObject({ open: false, deleted: [id(1), id(2)] });
  });

  it("is kept once however often it is sent, and an id belongs to who used it first", async () => {
    const a = await browser(guest), b = await browser(other);
    await send(a, 1);
    const again = await send(a, 1, "something else");
    expect([again.status, await again.json()]).toEqual([200, { status: "kept" }]);
    expect(await said(await send(b, 1))).toEqual([409, "id_used"]);
    expect((await waiting()).wishes).toMatchObject([{ id: id(1), wish: "wish 1" }]);
    // One taken back can't come back under its id, which the app is about to drop.
    await a("DELETE", `/__yoke/wishes/${id(1)}`);
    expect(await said(await send(a, 1))).toEqual([409, "id_used"]);
  });

  it("takes words up to the limit, and nothing else", async () => {
    const a = await browser(guest);
    const bad = [{ id: id(1), wish: " " }, { id: id(1), wish: "x".repeat(MAX_WISH + 1) }, { id: id(1), wish: 4 }, { id: id(1), wish: "a\u0000b" }, { id: id(1) }, { id: "short", wish: "x" }, { id: "A".repeat(16), wish: "x" }, { id: "a".repeat(33), wish: "x" }, { id: id(1), wish: "x", more: "y".repeat(20_000) }, null, "x"];
    for (const body of bad) expect(await said(await a("POST", undefined, { body })), JSON.stringify(body)?.slice(0, 60)).toEqual([400, "invalid_wish"]);
    expect((await send(a, 1, "🎈".repeat(MAX_WISH))).status).toBe(201);
    expect((await send(a, 2, "one line\nand another")).status).toBe(201);
  });

  it("is limited by the day for each person, also when they take some back, and by how many wait", async () => {
    const a = await browser(guest), b = await browser(other);
    for (let n = 0; n < MAX_WISHES_A_DAY; n++) expect((await send(a, n)).status).toBe(201);
    await a("DELETE", `/__yoke/wishes/${id(0)}`);
    expect(await said(await send(a, 50))).toEqual([429, "too_many"]);
    expect((await a("DELETE", `/__yoke/wishes/${id(1)}`)).status).toBe(204);
    expect((await send(b, 51)).status).toBe(201);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + DAY + 1000 });
    expect((await send(await browser(guest), 52)).status).toBe(201);
    await runInDurableObject(meter(), (_, state) => { for (let n = 100; n < 100 + MAX_WAITING; n++) state.storage.sql.exec("INSERT INTO wishes (id, user, at, wish) VALUES (?, 'user_x', ?, 'w')", id(n), Date.now()); });
    const late = await browser(other);
    expect(await said(await send(late, 53))).toEqual([409, "full"]);
    expect((await late("DELETE", `/__yoke/wishes/${id(51)}`)).status).toBe(204);
  });

  it("is limited by how fast one session sends, which never holds up taking back", async () => {
    const a = await browser(guest);
    await send(a, 1);
    relayEnv.LINK_RL = { limit: async () => ({ success: false }) } as unknown as Env["LINK_RL"];
    expect(await said(await send(a, 2))).toEqual([429, "too_many"]);
    expect((await mine(a)).wishes).toHaveLength(1);
    expect((await a("DELETE", `/__yoke/wishes/${id(1)}`)).status).toBe(204);
  });

  it("needs a Private product that is up, and someone who can open it", async () => {
    const a = await browser(guest), b = await browser(other);
    await send(a, 1);
    await put({ access_links: [{ id: other, hash: "none", made: 1, expires: 2, used: { by: other, at: 1 } }] });
    for (const path of ["/__yoke/wishes", `/__yoke/wishes/${id(1)}`]) expect(await said(await a(path.endsWith("s") ? "GET" : "DELETE", path))).toEqual([403, "sign_in_required"]);
    await put({ access: "public" });
    expect(await said(await send(b, 2))).toEqual([403, "private_only"]);
    await put({ access: "permissioned" });
    await runInDurableObject(meter(), async (_, state) => state.storage.put("meter", { ...(await state.storage.get<object>("meter")), state: "paused" }));
    expect(await said(await send(b, 2))).toEqual([503, "paused"]);
    expect((await b("GET", "/__yoke/wish")).status).toBe(503);
  });
});

describe("taking a wish back", () => {
  it("is only for who sent it, and nobody is shown another person's", async () => {
    const a = await browser(guest), b = await browser(other), maker = await browser(owner);
    await send(a, 1);
    for (const who of [b, maker]) {
      expect((await mine(who)).wishes).toEqual([]);
      expect(await said(await who("DELETE", `/__yoke/wishes/${id(1)}`))).toEqual(await said(await who("DELETE", `/__yoke/wishes/${id(99)}`)));
      expect(await (await who("GET", "/__yoke/wish")).text()).not.toContain("wish 1");
    }
    expect((await waiting()).wishes).toHaveLength(1);
    expect((await a("DELETE", `/__yoke/wishes/${id(1)}`)).status).toBe(204);
    expect(await said(await a("DELETE", `/__yoke/wishes/${id(1)}`))).toEqual([404, "not_found"]);
  });

  it("is still listed as deleted when it came between the app's read and its confirm", async () => {
    const a = await browser(guest);
    for (const n of [1, 2]) await send(a, n);
    const read = await waiting();
    await a("DELETE", `/__yoke/wishes/${id(1)}`);
    expect((await app("POST", "/taken", { ids: read.wishes.map((w) => w.id), deleted: read.deleted })).status).toBe(204);
    expect(await waiting()).toMatchObject({ wishes: [], deleted: [id(1)] });
    // Once the app has a wish its words are gone here, and it can still be taken back.
    expect((await mine(a)).wishes).toEqual([{ id: id(2), at: expect.any(Number), state: "taken" }]);
    expect(await runInDurableObject(meter(), (_, state) => state.storage.sql.exec("SELECT wish FROM wishes").toArray())).toEqual([{ wish: null }]);
    await a("DELETE", `/__yoke/wishes/${id(2)}`);
    const next = await waiting();
    expect(next.deleted).toEqual([id(1), id(2)]);
    await app("POST", "/taken", { ids: [], deleted: next.deleted });
    expect((await waiting()).deleted).toEqual([]);
  });
});

describe("the owner's app", () => {
  it("reaches only its own products", async () => {
    await send(await browser(guest), 1);
    relayEnv.DEPLOY_ALLOWED_USERS = `${owner},${other}`;
    expect(await (await app("GET", "", undefined, other)).json()).toEqual({ open: false, blocked: [], wishes: [], deleted: [] });
    expect((await app("PUT", "/open", { open: true }, other)).status).toBe(404);
    await app("POST", "/taken", { ids: [id(1)], deleted: [] }, other);
    expect((await waiting()).wishes).toHaveLength(1);
    const unsigned = await worker.fetch(new Request("https://relay.example.test/api/deploys/site/wishes"), relayEnv);
    expect(unsigned.status).toBe(401);
  });

  it("leaves nothing behind for a product that never had wishes on", async () => {
    const unknown = await scriptName(owner, "nothing");
    await app("GET", "", undefined, owner, "nothing");
    await app("POST", "/taken", { ids: [id(1)], deleted: [id(2)] }, owner, "nothing");
    await app("PUT", `/blocked/p_${"0".repeat(16)}`, undefined, owner, "nothing");
    const tables = (of: string) => runInDurableObject(meter(of), (_, state) => state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE 'wish%'").toArray().length);
    expect(await tables(unknown)).toBe(0);
    expect(await tables(name)).toBeGreaterThan(0);
  });

  it("gets an error for anything malformed, and can turn wishes off when deploys are off", async () => {
    for (const body of [{}, { ids: [], deleted: "x" }, { ids: ["nope"], deleted: [] }, { ids: Array(MAX_WAITING + 1).fill(id(1)), deleted: [] }]) expect((await app("POST", "/taken", body)).status).toBe(400);
    expect((await app("PUT", "/open", { open: "yes" })).status).toBe(400);
    expect((await app("PUT", "/blocked/user_x")).status).toBe(404);
    expect((await app("DELETE", "/open")).status).toBe(405);
    relayEnv.DEPLOY_ENABLED = "0";
    expect((await app("PUT", "/open", { open: false })).status).toBe(200);
    expect((await app("PUT", "/open", { open: true })).status).toBe(503);
  });
});

describe("how long the relay keeps a wish", () => {
  it("drops words nobody came for after 30 days, also while the product is paused", async () => {
    const a = await browser(guest);
    await put({ meter: { user: owner, project: "site", name, period: 1, paid_until: Date.now() + 90 * DAY, state: "live" } });
    const before = Date.now();
    await send(a, 1);
    const due = (await alarm())!;
    expect(due).toBeGreaterThanOrEqual(before + WISH_KEEP_MS);
    expect(due).toBeLessThan(Date.now() + WISH_KEEP_MS + 1000);
    await runInDurableObject(meter(), async (_, state) => state.storage.put("meter", { ...(await state.storage.get<object>("meter")), state: "paused" }));
    vi.useFakeTimers({ toFake: ["Date"], now: due - 1000 });
    await runDurableObjectAlarm(meter());
    expect(await alarm()).toBeLessThanOrEqual(due);
    const words = () => runInDurableObject(meter(), (_, state) => state.storage.sql.exec("SELECT wish FROM wishes").toArray());
    expect(await words()).toEqual([{ wish: "wish 1" }]);
    vi.setSystemTime(due + 1000);
    expect(await runDurableObjectAlarm(meter())).toBe(true);
    expect(await words()).toEqual([{ wish: null }]);
    expect(await alarm()).toBeNull();
    // Not "taken": nobody had it.
    await put({ meter: { user: owner, project: "site", name, period: 1, paid_until: Date.now() + DAY, state: "live" } });
    expect((await mine(await browser(guest))).wishes).toEqual([{ id: id(1), at: expect.any(Number), state: "expired" }]);
  });

  it("still drops them in time when a renewal pauses the product, and at once when it finds it taken down", async () => {
    const paid = Date.now() + DAY;
    await put({ meter: { user: owner, project: "site", name, period: 1, paid_until: paid, state: "live" } });
    await send(await browser(guest), 1);
    vi.useFakeTimers({ toFake: ["Date"], now: paid + 1000 });
    await runDurableObjectAlarm(meter());
    expect((await meter().status()).state).toBe("paused");
    const due = (await alarm())!;
    expect(due).toBeGreaterThan(paid);
    expect(due).toBeLessThanOrEqual(paid - DAY + WISH_KEEP_MS + 60_000);

    await put({ meter: { user: owner, project: "site", name, period: 1, paid_until: paid, state: "live" } });
    await ledger(owner).setDeployLive("site", false);
    await runDurableObjectAlarm(meter());
    expect((await meter().status()).state).toBe("down");
    expect(await runInDurableObject(meter(), (_, state) => state.storage.sql.exec("SELECT id FROM wishes").toArray())).toEqual([]);
  });

  it("keeps the time to drop words when a renewal comes first", async () => {
    await send(await browser(guest), 1);
    await runInDurableObject(meter(), (_, state) => state.storage.setAlarm(Date.now() + DAY));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + DAY + 1000 });
    await runDurableObjectAlarm(meter());
    expect(await alarm()).toBeLessThan(Date.now() + 30 * DAY);
  });

  it("forgets all but what was taken back when the product is taken down, and starts closed again", async () => {
    const a = await browser(guest);
    for (const n of [1, 2]) await send(a, n);
    await app("PUT", `/blocked/${(await waiting()).wishes[0].person}`);
    await a("DELETE", `/__yoke/wishes/${id(1)}`);
    await meter().takenDown();
    expect(await waiting()).toEqual({ open: false, blocked: [], wishes: [], deleted: [id(1)] });
    expect(await runInDurableObject(meter(), (_, state) => state.storage.sql.exec("SELECT id FROM wishes").toArray())).toEqual([]);
    expect((await app("PUT", "/open", { open: true })).status).toBe(404);
    await meter().beforeDeploy(owner, "site", name);
    await put({ access_links: [{ id: guest, hash: "none", made: 1, expires: 2, used: { by: guest, at: 1 } }] });
    expect(await said(await send(await browser(guest), 3))).toEqual([404, "wishes_off"]);
  });

  it.each(["down", "none"] as const)("forgets them, and is closed again, when the upload of a product that was %s fails", async (was) => {
    await put({ meter: { user: owner, project: "site", name, period: 1, paid_until: Date.now() + 60 * DAY, state: was } });
    expect(await meter().beforeDeploy(owner, "site", name)).toEqual({ ok: true, was });
    await put({ access_links: [{ id: guest, hash: "none", made: 1, expires: 2, used: { by: guest, at: 1 } }] });
    expect((await app("PUT", "/open", { open: true })).status).toBe(200);
    expect((await send(await browser(guest), 1)).status).toBe(201);
    await meter().uploadFailed(was);
    expect(await runInDurableObject(meter(), (_, state) => state.storage.sql.exec("SELECT id FROM wishes").toArray())).toEqual([]);
    expect(await waiting()).toEqual({ open: false, blocked: [], wishes: [], deleted: [] });
    expect(await alarm()).toBeNull();
  });

  it("still drops them in time when the upload of a paused product fails", async () => {
    const before = Date.now();
    await send(await browser(guest), 1);
    await put({ meter: { user: owner, project: "site", name, period: 1, paid_until: before + DAY, state: "paused" } });
    expect(await meter().beforeDeploy(owner, "site", name)).toEqual({ ok: true, was: "paused" });
    expect(await alarm()).toBe(before + DAY);
    await meter().uploadFailed("paused");
    const due = (await alarm())!;
    expect(due).toBeGreaterThanOrEqual(before + 30 * DAY);
    expect(due).toBeLessThan(Date.now() + 30 * DAY + 1000);
    expect((await waiting()).wishes).toMatchObject([{ id: id(1), wish: "wish 1" }]);
  });

  it("moves the alarm only to an earlier time when one is sent", async () => {
    const a = await browser(guest), now = Date.now();
    const set = (at: number) => runInDurableObject(meter(), (_, state) => state.storage.setAlarm(at));
    await set(now + DAY);
    await send(a, 1);
    expect(await alarm()).toBe(now + DAY);
    await set(now + 60 * DAY);
    await send(a, 2);
    expect(await alarm()).toBeLessThan(Date.now() + 30 * DAY + 1000);
  });

  it("drops a person's with their account, and tells the owner's app", async () => {
    const a = await browser(guest), b = await browser(other);
    await send(a, 1); await send(b, 2);
    await app("POST", "/taken", { ids: [id(1)], deleted: [] });
    expect(await ledger(guest).appDataNames()).toEqual([name]);
    await ledger(guest).setDeployBlocked(true);
    await meter().eraseAppData(guest);
    expect(await waiting()).toMatchObject({ wishes: [{ id: id(2) }], deleted: [id(1)] });
    const left = await runInDurableObject(meter(), (_, state) => state.storage.sql.exec("SELECT user FROM wishes").toArray());
    expect(left).toEqual([{ user: other }]);
    expect(await said(await send(a, 3))).toEqual([403, "sign_in_required"]);
  });
});

describe("the wish page", () => {
  const body = async (answer: Response) => ({ status: answer.status, text: await answer.text(), headers: answer.headers });
  it("has the box only while this person can send, and their own wishes either way", async () => {
    const a = await browser(guest);
    await send(a, 1, "</script><b>bigger text</b>");
    const open = await body(await a("GET", "/__yoke/wish"));
    expect(open.status).toBe(200);
    expect(open.text).toContain("<textarea");
    expect(open.text).toContain("\\u003c/script>\\u003cb>bigger text");
    expect(open.text.match(/<\/script>/g)).toHaveLength(2);
    await app("PUT", `/blocked/${(await waiting()).wishes[0].person}`);
    const blocked = await body(await a("GET", "/__yoke/wish"));
    expect(blocked.text).not.toContain("<textarea");
    expect(blocked.text).toContain("bigger text");
    await app("PUT", "/open", { open: false });
    expect((await body(await (await browser(other))("GET", "/__yoke/wish"))).text).not.toContain("<textarea");
  });

  it("can't be framed, opens from anywhere, and asks for a sign-in that comes back to it", async () => {
    const a = await browser(guest);
    const page = await a("GET", "/__yoke/wish", { headers: { "sec-fetch-site": "cross-site" } });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    const nobody = await body(await handle(new Request(`${origin}/__yoke/wish`), hosting, throughRelay));
    expect(nobody.status).toBe(403);
    expect(nobody.text).toContain('href="/__yoke/sign-in?return=/__yoke/wish"');
    const to = await handle(new Request(`${origin}/__yoke/sign-in?return=/__yoke/wish`), hosting, throughRelay);
    expect(new URLSearchParams(to.headers.get("location")!.split("#")[1]).get("return")).toBe("/__yoke/wish");
    const back = await handle(new Request(`${origin}/__yoke/access?grant=${await meter().issueGrant(guest)}&return=/__yoke/wish`), hosting, throughRelay);
    expect([back.status, back.headers.get("location")]).toEqual([303, "/__yoke/wish"]);
  });

  it("isn't there for a product that never had wishes on, and is linked from one that did", async () => {
    const link = async () => (await (await (await browser(guest))("GET", "/")).text()).match(/<p>([^]*)Hosted with Yoke/)![1].replace(/^[^]*<p>/, "");
    expect(await link()).toBe('<a href="/__yoke/wish" rel="nofollow">I wish…</a> · ');
    await app("PUT", "/open", { open: false });
    expect(await link()).toBe('<a href="/__yoke/wish" rel="nofollow">Your wishes</a> · ');
    await put({ access: "public" });
    expect(await link()).toBe("");
    await put({ access: "permissioned" });
    await runInDurableObject(meter(), (_, state) => state.storage.delete("wishes_open"));
    expect(await link()).toBe("");
    const a = await browser(guest);
    expect((await a("GET", "/__yoke/wish")).status).toBe(404);
    expect((await handle(new Request(`${origin}/__yoke/wish`), hosting, throughRelay)).status).toBe(404);
    expect(await said(await send(a, 1))).toEqual([404, "wishes_off"]);
    expect(await said(await a("DELETE", `/__yoke/wishes/${id(1)}`))).toEqual([404, "not_found"]);
  });
});

it("answers only the hosting server, for exactly the body it signed", async () => {
  const session = (await meter().exchangeGrant((await meter().issueGrant(guest, false, undefined, mark))!, mark))!;
  const url = `https://relay.example.test/api/preview-wishes/${name}`;
  const wish = JSON.stringify({ id: id(1), wish: "x" });
  const signed = await createHostingCheck(url, session, secret, Date.now(), { method: "POST", body: wish });
  expect((await worker.fetch(new Request(url, { method: "POST", body: wish.replace("x", "y"), headers: signed.headers }), relayEnv)).status).toBe(404);
  for (const at of [url, url.replace("relay.example.test", "relay.internal")]) expect((await worker.fetch(new Request(at, { headers: { "x-yoke-preview-grant": session } }), relayEnv)).status).toBe(404);
  expect((await worker.fetch(signed, relayEnv)).status).toBe(201);
});
