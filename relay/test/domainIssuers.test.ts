// Which sign-ins and which addresses count for an email domain, in each place that asks: joining,
// the membership refresh and the project list.
import { env, runInDurableObject } from "cloudflare:test";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { verifiedDomains } from "../src/clerk";
import worker, { type Env } from "../src/index";
import { Room } from "../src/room";
import { connect, nodeKey, pair } from "./nodeFixture";
import { addresses, clerk, gone, joinTeam, mockClerk, person, project, rings, socket, type Msg, type Someone } from "./projectFixture";

const NEXT = "https://clerk.next.test";
const FIRST = env.CLERK_ISSUER;
let nextKey: CryptoKey;
let two: Env;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  nextKey = pair.privateKey;
  two = { ...env, CLERK_ALT_ISSUER: NEXT, CLERK_ALT_AUDIENCE: "yoke-next", CLERK_ALT_SECRET_KEY: "sk_test_next_fake", CLERK_ALT_JWT_KEY: await exportSPKI(pair.publicKey) } as Env;
});
beforeEach(mockClerk);
afterEach(() => { vi.restoreAllMocks(); addresses.clear(); gone.clear(); rings.clear(); });

/** `who`, signed in with the second instance instead. */
const next = async ({ user }: Someone): Promise<Someone> => ({
  user,
  token: await new SignJWT({ client_id: "yoke-next" }).setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
    .setSubject(user).setIssuer(NEXT).setIssuedAt().setExpirationTime("1h").sign(nextKey),
});
const holds = (who: Someone, email_address: string) =>
  addresses.set(who.user, [{ id: "more", email_address, verification: { status: "verified", strategy: "email_code" } }]);

/** A project open to ibm.com on a relay whose CLERK_DOMAIN_ISSUERS is `issuers` until `set` changes it. */
async function open(issuers: string | undefined) {
  const p = await project();
  expect((await p.api(p.host, "POST", "/domains", { domain: "ibm.com", role: "viewer" })).status).toBe(201);
  let settings: Env;
  const set = async (value: string | undefined) => {
    settings = { ...two, CLERK_DOMAIN_ISSUERS: value } as Env;
    await runInDurableObject(p.stub, (room) => void ((room as unknown as { env: Env }).env = settings));
  };
  await set(issuers);
  const ask = async (who: Someone, method: string, path: string, body?: Msg) => {
    const res = await worker.fetch(new Request(`https://relay.test${path}`, {
      method, headers: { authorization: `Bearer ${who.token}`, "cf-connecting-ip": "198.51.100.7" }, ...(body && { body: JSON.stringify(body) }),
    }), settings);
    return { status: res.status, body: (await res.json()) as Msg };
  };
  const at = `/api/projects/${p.room}`;
  return {
    ...p, set,
    join: (who: Someone) => ask(who, "POST", `${at}/join`, { domain: "ibm.com" }),
    tasks: (who: Someone) => ask(who, "GET", `${at}/tasks`),
    offered: async (who: Someone) => (await ask(who, "GET", "/api/projects")).body.invites.some((i: Msg) => i.project === p.room),
    joined: async () => (await p.api(p.host, "GET", "/domains")).body.domains[0].joined,
    stale: (who: Someone) => runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE people SET checked = 0 WHERE id = ?", who.user)),
  };
}

describe("which instances' addresses count", () => {
  it.each([
    ["unset", undefined], ["empty", ""], ["misspelled", "https://clerk.yoke.tset"], ["only part of the issuer", "clerk.yoke.test"],
    ["a longer address", `${FIRST}.example`], ["everything", "*"], ["true", "true"],
  ])("none when the setting is %s, the first instance included", async (_, value) => {
    const p = await open(value);
    const ada = await person("ada");
    holds(ada, "ada@ibm.com");
    for (const who of [ada, await next(ada)]) {
      expect(await p.offered(who)).toBe(false);
      expect(await p.join(who)).toEqual({ status: 403, body: { error: "not_at_domain" } });
    }
  });

  it("the creator is told while none do: the list says so, and no domain can be added", async () => {
    const p = await open("https://clerk.yoke.tset");
    expect((await p.api(p.host, "GET", "/domains")).body).toEqual({ domains: [expect.objectContaining({ domain: "ibm.com" })], not_set_up: true });
    const add = () => p.api(p.host, "POST", "/domains", { domain: "acme.example" });
    expect(await add()).toMatchObject({ status: 409, body: { error: "domains_not_set_up" } });
    // Named, whichever instance it is, both work again. The domain already there can be removed either way.
    await p.set(NEXT);
    expect((await p.api(p.host, "GET", "/domains")).body).not.toHaveProperty("not_set_up");
    expect((await add()).status).toBe(201);
    await p.set(undefined);
    expect((await p.api(p.host, "DELETE", "/domains/ibm.com")).status).toBe(200);
  });

  it("only the one named: someone from the other neither lists nor joins the project", async () => {
    const p = await open(` ${FIRST}/ `);
    const eve = await person("eve"), ada = await person("ada");
    for (const who of [eve, ada]) holds(who, `${who.user}@ibm.com`);
    const other = await next(eve);
    expect(await p.offered(other)).toBe(false);
    expect((await p.join(other)).body).toEqual({ error: "not_at_domain" });
    expect(await p.offered(ada)).toBe(true);
    expect((await p.join(ada)).status).toBe(201);
  });

  it("someone joining an org's room has their own record read once, their colour with it", async () => {
    const p = await open(FIRST);
    await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'guest_scope'"));
    const ada = await person("ada");
    holds(ada, "ada@ibm.com");
    joinTeam("org_t", ada);
    rings.set(ada.user, "#7c3aed");
    const asked = clerk.asked;
    expect((await p.join(ada)).status).toBe(201);
    // Their record, then their membership.
    expect(clerk.asked - asked).toBe(2);
    expect(await runInDurableObject(p.stub, (_, ctx) => ctx.storage.sql.exec("SELECT ring FROM people WHERE id = ?", ada.user).one().ring)).toBe("#7c3aed");
  });

  it("both when both are named, and the second alone when only it is", async () => {
    const ada = await person("ada");
    holds(ada, "ada@ibm.com");
    expect((await (await open(`${FIRST}, ${NEXT}`)).join(await next(ada))).status).toBe(201);
    const p = await open(NEXT);
    expect((await p.join(ada)).status).toBe(403);
    expect((await p.join(await next(ada))).status).toBe(201);
  });
});

describe("the membership refresh", () => {
  const member = async () => {
    const p = await open(FIRST);
    const ada = await person("ada");
    holds(ada, "ada@ibm.com");
    expect((await p.join(ada)).status).toBe(201);
    return { p, ada };
  };

  it("neither lets in nor takes out someone on the word of an instance that doesn't count", async () => {
    const { p, ada } = await member();
    const other = await next(ada);
    await p.stale(ada);
    expect(await p.tasks(other)).toEqual({ status: 503, body: { error: "identity_unavailable" } });
    addresses.delete(ada.user);
    expect((await p.tasks(other)).status).toBe(503);
    gone.add(ada.user);
    expect((await p.tasks(other)).status).toBe(503);
    expect(await p.joined()).toBe(1);
    gone.clear();
    holds(ada, "ada@ibm.com");
    expect((await p.tasks(ada)).status).toBe(200);
  });

  it("takes no one out over an instance other than the one that let them in, even one that counts", async () => {
    const { p, ada } = await member();
    await p.set(`${FIRST} ${NEXT}`);
    gone.add(ada.user);
    expect((await p.tasks(await next(ada))).status).toBe(503);
    expect(await p.joined()).toBe(1);
  });

  it("takes no one out while the setting is missing, and they are back in once it returns", async () => {
    const { p, ada } = await member();
    await p.set(undefined);
    await p.stale(ada);
    expect((await p.tasks(ada)).status).toBe(503);
    expect(await p.joined()).toBe(1);
    await p.set(FIRST);
    expect((await p.tasks(ada)).status).toBe(200);
  });

  it("takes no one out over a failed lookup, and does once their own instance says the address is gone", async () => {
    const { p, ada } = await member();
    await p.stale(ada);
    clerk.answers = 0;
    expect((await p.tasks(ada)).status).toBe(503);
    expect(await p.joined()).toBe(1);
    clerk.answers = Infinity;
    addresses.delete(ada.user);
    expect((await p.tasks(ada)).body).toEqual({ error: "not_member" });
    expect(await p.joined()).toBe(0);
  });

  it("no longer counts an address that reaches no mailbox", async () => {
    const { p, ada } = await member();
    holds(ada, "ada+clerk_test@ibm.com");
    await p.stale(ada);
    expect((await p.tasks(ada)).body).toEqual({ error: "not_member" });
  });
});

describe("once a member's instance no longer counts", () => {
  const member = async () => {
    const p = await open(FIRST);
    const ada = await person("ada");
    holds(ada, "ada@ibm.com");
    expect((await p.join(ada)).status).toBe(201);
    return { p, ada };
  };
  const withRoom = <T,>(p: { stub: DurableObjectStub }, run: (room: Room) => Promise<T>) =>
    runInDurableObject(p.stub as never, (room) => run(room as unknown as Room));

  it("their node reads, takes and holds nothing until the server can judge them again, while an outage leaves it all three", async () => {
    const { p, ada } = await member();
    await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE members SET role = 'collaborator' WHERE id = ?", ada.user));
    const task = async () => (await p.api(p.host, "POST", "/tasks", { title: "Ship it" })).body.id as string;
    const [first, second, third] = [await task(), await task(), await task()];
    const take = (id: string, n: string) => withRoom(p, (room) => room.nodeWork(ada.user, "n1", "take", n.repeat(20), { task: id, agent: "app" }));
    const lease = (await take(first, "a")).body as { fence: number };
    const held = [{ task: first, fence: lease.fence }];

    await p.stale(ada);
    clerk.answers = 0;
    expect(await withRoom(p, (room) => room.nodeSince(ada.user, 0, "n1"))).toHaveProperty("page");
    expect((await take(second, "b")).status).toBeLessThan(300);
    expect((await withRoom(p, (room) => room.nodeRenew(ada.user, "n1", held))).lost).toEqual([]);

    clerk.answers = Infinity;
    await p.set(undefined);
    expect(await withRoom(p, (room) => room.nodeSince(ada.user, 0, "n1"))).toEqual({ error: "unread" });
    expect(await take(third, "c")).toEqual({ status: 503, body: { error: "unread" } });
    expect(await withRoom(p, (room) => room.nodeRenew(ada.user, "n1", held))).toEqual({ lost: [first], stops: [] });
    expect(await p.joined()).toBe(1);

    await p.set(FIRST);
    expect(await withRoom(p, (room) => room.nodeSince(ada.user, 0, "n1"))).toHaveProperty("page");
  });

  it("their Mac still hears of a Stop in a project it no longer follows, once they can be judged again", async () => {
    const { p, ada } = await member();
    await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE members SET role = 'collaborator' WHERE id = ?", ada.user));
    const task = (await p.api(p.host, "POST", "/tasks", { title: "Ship it" })).body.id as string;
    const k = await nodeKey();
    const { body: { node } } = await pair(ada, k);
    const mac = await connect(ada.user, node.id, k);
    mac.send({ type: "attach", project: p.room, since: 0 });
    await mac.until("live");
    mac.send({ type: "take", project: p.room, id: "a".repeat(20), task, agent: "app" });
    expect(await mac.until("answer")).toMatchObject({ status: 200 });
    mac.send({ type: "detach", project: p.room });
    mac.send({ type: "ping" });
    await mac.until("pong");

    await p.set(undefined);
    await p.stale(ada);
    const left = vi.spyOn(Room.prototype, "nodeLeft");
    await p.api(p.host, "POST", `/tasks/${task}/stop`, {});
    await vi.waitFor(() => expect(left).toHaveBeenCalled(), { timeout: 3000 });
    expect(await Promise.all(left.mock.results.map((r) => r.value))).toEqual(left.mock.results.map(() => ({ holding: true, stops: [] })));
    expect(mac.got.filter((m) => m.type === "leases")).toEqual([]);

    await p.set(FIRST);
    await p.api(p.host, "POST", "/tasks", { title: "Another change" });
    expect(await mac.until("leases")).toMatchObject({ project: p.room, stops: [{ task, fence: 1 }] });
  });

  it.each(["the Mac itself", "another Mac of theirs"])("their Mac still hears of a Stop though the project, followed by %s, let go of them meanwhile", async (follower) => {
    const { p, ada } = await member();
    await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE members SET role = 'collaborator' WHERE id = ?", ada.user));
    const task = (await p.api(p.host, "POST", "/tasks", { title: "Ship it" })).body.id as string;
    const mac = async () => {
      const k = await nodeKey();
      const { body: { node } } = await pair(ada, k);
      const conn = await connect(ada.user, node.id, k);
      conn.send({ type: "attach", project: p.room, since: 0 });
      await conn.until("live");
      return conn;
    };
    const works = await mac();
    works.send({ type: "take", project: p.room, id: "a".repeat(20), task, agent: "app" });
    expect(await works.until("answer")).toMatchObject({ status: 200 });
    const unfollow = async () => {
      works.send({ type: "detach", project: p.room });
      works.send({ type: "ping" });
      await works.until("pong");
    };
    const follows = follower === "the Mac itself" ? works : await mac();
    if (follows !== works) await unfollow();

    await p.set(undefined);
    await p.stale(ada);
    await p.api(p.host, "POST", "/tasks", { title: "A change" });
    expect(await follows.until("detached")).toMatchObject({ project: p.room, reason: "unread" });
    if (follows === works) await unfollow();
    else follows.ws.close(1000);

    await p.set(FIRST);
    await p.api(p.host, "POST", `/tasks/${task}/stop`, {});
    expect(await works.until("leases", (m) => (m.stops as Msg[]).length > 0)).toMatchObject({ project: p.room, stops: [{ task, fence: 1 }] });
  });

  it("their node is told they are gone once they are really removed, judged or not", async () => {
    const { p, ada } = await member();
    await p.set(undefined);
    await p.stale(ada);
    expect((await p.api(p.host, "DELETE", `/members/${ada.user}`)).status).toBe(204);
    expect(await withRoom(p, (room) => room.nodeSince(ada.user, 0, "n1"))).toEqual({ error: "not_member" });
    await p.set(FIRST);
    expect(await withRoom(p, (room) => room.nodeSince(ada.user, 0, "n1"))).toEqual({ error: "not_member" });
  });

  it("their node is told they are gone when they are removed while the server asks Clerk, in an org's room", async () => {
    const { p, ada } = await member();
    // An org's room asks Clerk for org membership, not for a guest, so only the members row says who was removed.
    await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'guest_scope'"));
    joinTeam("org_t", ada);
    await p.set(undefined);
    await p.stale(ada);
    // Held at the ask for their verified addresses, which comes after the room read how they joined. Their
    // membership and their own record, asked for together, come before it.
    let first!: () => void, second!: () => void;
    clerk.gate = new Promise((r) => (first = r));
    const asked = clerk.asked;
    const read = withRoom(p, (room) => room.nodeSince(ada.user, 0, "n1"));
    await vi.waitFor(() => expect(clerk.asked).toBe(asked + 2));
    clerk.gate = new Promise((r) => (second = r));
    first();
    await vi.waitFor(() => expect(clerk.asked).toBe(asked + 3));
    await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("DELETE FROM members WHERE id = ?", ada.user));
    clerk.gate = null;
    second();
    expect(await read).toEqual({ error: "not_member" });
  });

  it("their connected Mac is let go of the project over its own socket, and follows it again once they can be judged", async () => {
    const { p, ada } = await member();
    const k = await nodeKey();
    const { body: { node } } = await pair(ada, k);
    const mac = await connect(ada.user, node.id, k);
    mac.send({ type: "attach", project: p.room, since: 0 });
    await mac.until("live");
    await p.set(undefined);
    await p.stale(ada);
    await p.api(p.host, "POST", "/tasks", { title: "After" });
    expect(await mac.until("detached")).toMatchObject({ project: p.room, reason: "unread" });
    expect(JSON.stringify(mac.got)).not.toContain("After");

    await p.set(FIRST);
    mac.send({ type: "attach", project: p.room, since: 0 });
    expect(await mac.until("event", (m) => m.project === p.room && m.data?.title === "After")).toBeTruthy();
  });

  it("their open sockets close, to try again, while an outage leaves them open", async () => {
    const { p, ada } = await member();
    const log = await socket(p.room, ada, 0), frames = await socket(p.room, ada, 0, false);
    await log.until((m) => m.type === "live");
    await frames.until((m) => m.type === "hello");
    await p.stale(ada);
    clerk.answers = 0;
    await withRoom(p, (room) => room.alarm());
    await log.ws.send(JSON.stringify({ type: "ping" }));
    expect([log.ws.readyState, frames.ws.readyState]).toEqual([WebSocket.OPEN, WebSocket.OPEN]);
    clerk.answers = Infinity;
    await p.set(undefined);
    await withRoom(p, (room) => room.alarm());
    expect(await Promise.all([log.closed, frames.closed])).toEqual([4013, 4013]);
    expect(await p.joined()).toBe(1);
  });

  it("a preview says they can't open it, rather than failing, so a link to it still can", async () => {
    const { p, ada } = await member();
    const can = () => withRoom(p, (room) => room.canViewDeploy(p.host.user, ada.user));
    expect(await can()).toBe(true);
    await p.stale(ada);
    await p.set(undefined);
    expect(await can()).toBe(false);
    clerk.answers = 0;
    await expect(can()).rejects.toThrow();
  });
});

describe("a member who joined through the second instance", () => {
  const member = async () => {
    const p = await open(NEXT);
    const ada = await person("ada");
    holds(ada, "ada@ibm.com");
    expect((await p.join(await next(ada))).status).toBe(201);
    await p.stale(ada);
    const view = () => runInDurableObject(p.stub as never, (room) => (room as unknown as Room).canViewDeploy(p.host.user, ada.user));
    const reads = () => runInDurableObject(p.stub as never, (room) => (room as unknown as Room).nodeSince(ada.user, 0, "n1"));
    return { p, view, reads };
  };

  it("opens a preview, which asks that instance and not the first", async () => {
    const { p, view } = await member();
    expect(await view()).toBe(true);
    expect(await p.joined()).toBe(1);
  });

  it("is refused, and stays a member, while that instance is out of the server's settings", async () => {
    const { p, view, reads } = await member();
    const settings = (value: object) => runInDurableObject(p.stub, (room) => void ((room as unknown as { env: object }).env = value));
    await settings({ ...env, CLERK_DOMAIN_ISSUERS: NEXT });
    expect(await view()).toBe(false);
    // The server can't judge them, so their node isn't told they have left.
    expect(await reads()).toEqual({ error: "unread" });
    expect(await p.joined()).toBe(1);
    await p.set(NEXT);
    expect(await view()).toBe(true);
    expect(await reads()).toHaveProperty("page");
  });
});

it("opens nothing through a domain once the creator's account is deleted", async () => {
  const p = await open(FIRST);
  const ada = await person("ada");
  holds(ada, "ada@ibm.com");
  expect(await p.offered(ada)).toBe(true);
  await runInDurableObject(p.stub as never, (room) => (room as unknown as Room).closeItemShares(p.host.user));
  expect(await p.offered(ada)).toBe(false);
  expect(await p.join(ada)).toEqual({ status: 404, body: { error: "project_erased" } });
  for (const [method, path] of [["GET", "/domains"], ["DELETE", "/domains/ibm.com"], ["POST", "/domains"]]) {
    expect(await p.api(p.host, method, path, method === "POST" ? { domain: "acme.example" } : undefined)).toMatchObject({ status: 404, body: { error: "project_erased" } });
  }
});

it("lists and removes domains whatever holds the tasks, and adds one only when the server does", async () => {
  const p = await open(FIRST);
  await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'tasks_on_server'"));
  expect(await p.api(p.host, "POST", "/domains", { domain: "acme.example" })).toMatchObject({ status: 409, body: { error: "tasks_not_here" } });
  expect((await p.api(p.host, "GET", "/domains")).body.domains).toMatchObject([{ domain: "ibm.com" }]);
  expect(await p.api(p.host, "DELETE", "/domains/ibm.com")).toMatchObject({ status: 200, body: { domain: "ibm.com" } });
});

it.each(["eve@evil.example,x@ibm.com", "eve@evil.example x@ibm.com", "<eve@evil.example>x@ibm.com", "eve@evil.example@ibm.com", "@ibm.com"])(
  "never counts %s, which isn't one plain address", (email_address) => {
    expect(verifiedDomains([{ id: "a", email_address, verification: { status: "verified", strategy: "email_code" } }])).toEqual([]);
  });

it.each(["eve+clerk_test@ibm.com", "eve+CLERK_Test@IBM.com", "eve+a+clerk_test2@ibm.com", "\"+clerk_test@x\"@ibm.com", "eve+clerk_te\u017ft@ibm.com"])(
  "never counts %s, from an instance that counts", async (address) => {
    const p = await open(`${FIRST} ${NEXT}`);
    const eve = await person("eve");
    holds(eve, address);
    for (const who of [eve, await next(eve)]) {
      expect(await p.offered(who)).toBe(false);
      expect((await p.join(who)).body).toEqual({ error: "not_at_domain" });
    }
  });

it("counts only an address whose mail its owner was shown to read", () => {
  const at = (email_address: string, strategy: string, status = "verified") => ({ id: "a", email_address, verification: { status, strategy } });
  expect(verifiedDomains([at("eve@ibm.com", "from_oauth_microsoft"), at("eve@acme.example", "admin"), at("eve@hooli.example", "email_code", "unverified"), at("eve+clerk_test@pied.example", "email_code")])).toEqual([]);
  expect(verifiedDomains([at("ada@ibm.com", "email_link"), at("ada@acme.example", "from_oauth_google")])).toEqual(["ibm.com", "acme.example"]);
});

it("still counts ordinary addresses, tagged ones too", () => {
  const address = (email_address: string) => ({ id: "a", email_address, verification: { status: "verified", strategy: "email_code" } });
  expect(verifiedDomains(["ada+work@ibm.com", "clerk_test@acme.example", "ada@clerk-test.example"].map(address))).toEqual(["ibm.com", "acme.example", "clerk-test.example"]);
});
