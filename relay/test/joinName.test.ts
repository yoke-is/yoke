// Someone with no name: every way into a project asks for one when the app can, nobody already in is
// put out, and until they give one the host alone is told how they came in.
import { env, runInDurableObject } from "cloudflare:test";
import { SignJWT, exportSPKI, generateKeyPair } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";
import { personName } from "../src/text";
import { addresses, banned, call, clerk, gone, joinTeam, mockClerk, named, person, project, socket, type Msg, type Someone } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => { vi.restoreAllMocks(); addresses.clear(); banned.clear(); gone.clear(); named.clear(); });

type Project = Awaited<ReturnType<typeof project>>;
const SHARE = "5".repeat(32);

async function nameless(name = "nora", as: Msg = { first_name: null, last_name: null, username: null }): Promise<Someone> {
  const who = await person(name);
  named.set(who.user, as);
  return who;
}
/** Everyone the project lists to its creator, by id. */
const people = async (p: Project, who = p.host) =>
  Object.fromEntries((await p.api(who, "GET", "/members")).body.members.map((m: Msg) => [m.id, m])) as Record<string, Msg>;

const link = (reusable: boolean) => async (p: Project) => {
  const { body } = await p.rooms("POST", "/invites", { role: "collaborator", ...(reusable && { reusable: true }) });
  return (who: Someone, asks: Msg) => call(who, "POST", `/api/rooms/${p.room}/redeem`, { invite: body.secret, ...asks });
};
/** Each way in: makes what lets `who` in, and gives the request that uses it. */
const ways: Record<string, (p: Project, who: Someone) => Promise<(who: Someone, asks: Msg) => Promise<{ status: number; body: Msg }>>> = {
  "a single-use link": link(false),
  "a secret link": link(true),
  "an email invite": async (p, who) => {
    expect((await p.invite(`${who.user}@example.com`)).status).toBe(201);
    return (w, asks) => p.api(w, "POST", "/join", asks);
  },
  "a domain": async (p, who) => {
    expect((await p.api(p.host, "POST", "/domains", { domain: "ibm.com", role: "collaborator" })).status).toBe(201);
    addresses.set(who.user, [{ id: "work", email_address: "nora@ibm.com", verification: { status: "verified", strategy: "email_code" } }]);
    return (w, asks) => p.api(w, "POST", "/join", { domain: "ibm.com", ...asks });
  },
};
const HOW: Record<string, Msg> = {
  "a single-use link": { by: "link" }, "a secret link": { by: "reusable" }, "an email invite": { by: "address" }, "a domain": { by: "domain", domain: "ibm.com" },
};

describe.each(Object.entries(ways))("joining by %s", (way, make) => {
  it("asks someone with no name for one, spends nothing, and lets them in once they have one", async () => {
    const p = await project();
    const nora = await nameless();
    const use = await make(p, nora);
    expect(await use(nora, { asks_name: true })).toEqual({ status: 409, body: { error: "name_needed" } });
    expect(await people(p)).not.toHaveProperty(nora.user);
    named.set(nora.user, { first_name: "Nora" });
    expect(await use(nora, { asks_name: true })).toMatchObject({ status: 201, body: { name: "Nora" } });
    expect((await people(p))[nora.user]).not.toHaveProperty("joined");
  });

  it("lets someone with no name in from an app that can't ask, and tells the host alone how they came in", async () => {
    const p = await project();
    const owner = await p.member("own", "owner");
    const nora = await nameless();
    const host = await socket(p.room, p.host, 0, false), guest = await socket(p.room, owner, 0, false);
    const before = Date.now();
    expect((await (await make(p, nora))(nora, {})).status).toBe(201);
    const joined = { ...HOW[way], at: expect.any(Number) };
    const row = (await people(p))[nora.user];
    expect(row.joined).toEqual(joined);
    expect(row.joined.at).toBeGreaterThanOrEqual(before);
    expect((await p.rooms("GET", "/members")).body.members.find((m: Msg) => m.id === nora.user).joined).toEqual(joined);
    expect((await host.until((m) => m.type === "member" && m.member === nora.user)).joined).toEqual(joined);
    // Not even an invited Owner: neither in what they read nor in what they are sent.
    const seen = await people(p, owner);
    expect(seen).toHaveProperty(nora.user);
    expect(JSON.stringify(seen)).not.toContain('"joined"');
    expect(JSON.stringify([guest.got, (await p.api(owner, "GET", "/events")).body])).not.toContain('"joined"');
  });

  it("doesn't take a failed lookup for no name", async () => {
    const p = await project();
    const nora = await nameless();
    const use = await make(p, nora);
    clerk.answers = 0;
    expect(await use(nora, { asks_name: true })).toEqual({ status: 503, body: { error: "identity_unavailable" } });
    clerk.answers = Infinity;
    expect((await use(nora, {})).status).toBe(201);
  });

  it("never asks someone who is in already", async () => {
    const p = await project();
    const nora = await nameless();
    await p.join(nora, "collaborator");
    const use = await make(p, nora);
    expect([200, 201]).toContain((await use(nora, { asks_name: true })).status);
    expect(await people(p)).toHaveProperty(nora.user);
  });
});

describe("Request to join from a shared item", () => {
  const shared = async () => {
    const p = await project();
    await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("INSERT INTO item_shares (id, visibility, sealed, level) VALUES (?, 'anyone', 'x', 'full')", SHARE));
    return { p, ask: (who: Someone, body?: Msg) => call(who, "POST", `/api/rooms/${p.room}/shares/${SHARE}/join`, body) };
  };

  it("asks for a name first, and records nothing until there is one", async () => {
    const { p, ask } = await shared();
    const nora = await nameless();
    expect(await ask(nora, { asks_name: true })).toEqual({ status: 409, body: { error: "name_needed" } });
    expect((await p.rooms("GET", "/join-requests")).body).toEqual({ requests: [] });
    named.set(nora.user, { first_name: "Nora" });
    expect(await ask(nora, { asks_name: true })).toMatchObject({ status: 201 });
  });

  it("still takes the request of a page that can't ask, and no failed lookup is no name", async () => {
    const { ask } = await shared();
    const nora = await nameless();
    clerk.answers = 0;
    expect((await ask(nora, { asks_name: true })).body).toEqual({ error: "identity_unavailable" });
    clerk.answers = Infinity;
    expect((await ask(nora)).status).toBe(201);
  });
});

describe("an older team's room", () => {
  const team = async () => {
    const p = await project();
    await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'guest_scope'"));
    return p;
  };
  const onTeam = async (...as: Parameters<typeof nameless>) => {
    const who = await nameless(...as);
    joinTeam("org_t", who);
    return who;
  };
  const una = () => onTeam("una", { username: "una" });

  it.each(["a secret link", "an email invite"])("asks by %s too, going by the username the team list leaves out", async (way) => {
    const p = await team();
    const [nora, u] = [await onTeam(), await una()];
    expect((await (await ways[way](p, nora))(nora, { asks_name: true })).body).toEqual({ error: "name_needed" });
    expect((await (await ways[way](p, u))(u, { asks_name: true })).status).toBe(201);
  });

  it("asks before a request to join too, going by the username", async () => {
    const p = await team();
    await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("INSERT INTO item_shares (id, visibility, sealed, level) VALUES (?, 'anyone', 'x', 'full')", SHARE));
    const ask = (who: Someone) => call(who, "POST", `/api/rooms/${p.room}/shares/${SHARE}/join`, { asks_name: true });
    expect((await ask(await onTeam())).body).toEqual({ error: "name_needed" });
    expect((await ask(await una())).status).toBe(201);
  });

  // None of these requests says `asks_name`.
  describe("from an app that can't ask for a name", () => {
    const sharing = async () => {
      const p = await team();
      await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("INSERT INTO item_shares (id, visibility, sealed, level) VALUES (?, 'anyone', 'x', 'full')", SHARE));
      const path = `/api/rooms/${p.room}/shares/${SHARE}/join`;
      return { p, ask: (who: Someone) => call(who, "POST", path), stands: (who: Someone) => call(who, "GET", path) };
    };
    const asked = async (p: Project) => (await p.rooms("GET", "/join-requests")).body.requests.map((r: Msg) => [r.member, r.name]);
    const listed = async (p: Project, who: Someone) => (await p.rooms("GET", "/members")).body.members.find((m: Msg) => m.id === who.user);

    it.each(["a single-use link", "a secret link"])("someone with only a username joins by %s under it, and the host isn't told they have no name", async (way) => {
      const p = await team();
      const u = await una();
      const host = await socket(p.room, p.host, 0, false);
      expect(await (await ways[way](p, u))(u, {})).toMatchObject({ status: 201, body: { name: "una" } });
      const row = await listed(p, u);
      expect(row.name).toBe("una");
      expect(row).not.toHaveProperty("joined");
      const told = await host.until((m) => m.type === "member" && m.member === u.user);
      expect(told.name).toBe("una");
      expect(told).not.toHaveProperty("joined");
    });

    it("looks them up once, for their username and for the invites their addresses end", async () => {
      const p = await team();
      const u = await una();
      expect((await p.invite(`${u.user}@example.com`)).status).toBe(201);
      const waiting = async () => JSON.stringify((await p.api(p.host, "GET", "/invites")).body).includes(`${u.user}@example.com`);
      expect(await waiting()).toBe(true);
      const use = await link(true)(p);
      const before = clerk.asked;
      expect((await use(u, {})).status).toBe(201);
      expect(clerk.asked - before).toBe(3); // The team list and their colour, then their account.
      expect(await waiting()).toBe(false);
    });

    it("someone with only a username asks to join under it", async () => {
      const { p, ask } = await sharing();
      const u = await una();
      expect((await ask(u)).status).toBe(201);
      expect(await asked(p)).toEqual([[u.user, "una"]]);
    });

    it("someone with no name at all still gets in, and can still ask", async () => {
      const { p, ask } = await sharing();
      for (const way of ["a single-use link", "a secret link"]) {
        const nora = await onTeam();
        expect((await (await ways[way](p, nora))(nora, {})).status).toBe(201);
        expect((await listed(p, nora)).joined).toEqual({ ...HOW[way], at: expect.any(Number) });
      }
      const nora = await onTeam();
      expect((await ask(nora)).status).toBe(201);
      expect(await asked(p)).toEqual([[nora.user, "Someone with no name"]]);
    });

    it("a failed look at the username lets no one in nameless, and spends nothing", async () => {
      const { p, ask } = await sharing();
      const u = await una();
      const use = await ways["a single-use link"](p, u);
      const unavailable = { status: 503, body: { error: "identity_unavailable" } };
      clerk.answers = 1; // The team list answers; the username doesn't.
      expect(await use(u, {})).toEqual(unavailable);
      expect(await ask(u)).toEqual(unavailable);
      clerk.answers = Infinity;
      expect(await asked(p)).toEqual([]);
      expect(await use(u, {})).toMatchObject({ status: 201, body: { name: "una" } });
    });

    it("looks up the account of everyone not let in yet, and of no one else", async () => {
      const { p, ask, stands } = await sharing();
      // One Clerk answer, the team list's, is enough for everyone but them.
      const withOne = async (run: () => Promise<{ status: number }>) => {
        await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE people SET checked = 0"));
        clerk.answers = 1;
        const { status } = await run();
        clerk.answers = Infinity;
        return status;
      };
      const [nora, ada] = [await onTeam(), await onTeam("ada", { first_name: "Ada" })];
      const use = await link(true)(p);
      expect(await withOne(() => stands(nora))).toBe(200);
      expect(await withOne(() => ask(ada))).toBe(503);
      expect((await ask(ada)).status).toBe(201);
      expect(await withOne(() => use(nora, {}))).toBe(503);
      expect((await use(nora, {})).status).toBe(201);
      expect(await withOne(() => use(nora, {}))).toBe(201);
      named.set(p.host.user, { username: "hal" });
      expect(await withOne(() => use(p.host, {}))).toBe(409);
    });
  });

  describe("someone whose account can't be used", () => {
    const refused = { status: 403, body: { error: "not_member" } };
    const share = (p: Project) => runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("INSERT INTO item_shares (id, visibility, sealed, level) VALUES (?, 'anyone', 'x', 'full')", SHARE));

    describe.each([
      ["with a name", { first_name: "Ada" }], ["with only a username", { username: "ada" }], ["with no name", {}],
    ])("%s", (_, as) => {
      it.each([
        ["banned", (who: Someone) => void banned.add(who.user)],
        ["locked", (who: Someone) => void named.set(who.user, { ...as, locked: true } as Msg)],
      ])("%s, isn't let in by a link or a request, and spends no invite", async (_, close) => {
        const p = await team();
        await share(p);
        const [ada, bea] = [await onTeam("ada", as), await onTeam("bea", { first_name: "Bea" })];
        const single = await link(false)(p), reusable = await link(true)(p);
        close(ada);
        for (const asks of [{}, { asks_name: true }]) {
          expect(await single(ada, asks)).toEqual(refused);
          expect(await reusable(ada, asks)).toEqual(refused);
          expect(await call(ada, "POST", `/api/rooms/${p.room}/shares/${SHARE}/join`, asks)).toEqual(refused);
        }
        expect(await people(p)).not.toHaveProperty(ada.user);
        expect((await p.rooms("GET", "/join-requests")).body).toEqual({ requests: [] });
        expect((await single(bea, {})).status).toBe(201);
      });
    });

    it("isn't let in by a secret link while waiting for Admit either", async () => {
      const p = await team();
      const ada = await onTeam("ada", { first_name: "Ada" });
      expect((await (await link(false)(p))(ada, {})).body.admitted).toBe(false);
      const reusable = await link(true)(p);
      banned.add(ada.user);
      expect(await reusable(ada, {})).toEqual(refused);
      expect((await p.rooms("GET", "/members")).body.members.find((m: Msg) => m.id === ada.user).admitted).toBe(false);
    });
  });

  it("asks the sign-in service they signed in with", async () => {
    const p = await team();
    const u = await una();
    const issuer = "https://clerk.next.test";
    const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
    const two = { ...env, CLERK_ALT_ISSUER: issuer, CLERK_ALT_AUDIENCE: "yoke-next", CLERK_ALT_SECRET_KEY: "sk_test_next_fake", CLERK_ALT_JWT_KEY: await exportSPKI(publicKey) } as Env;
    await runInDurableObject(p.stub, (room) => void ((room as unknown as { env: Env }).env = two));
    const token = await new SignJWT({ client_id: "yoke-next" }).setProtectedHeader({ alg: "RS256", typ: "at+jwt" }).setSubject(u.user).setIssuer(issuer).setIssuedAt().setExpirationTime("1h").sign(privateKey);
    const { body } = await p.rooms("POST", "/invites", { role: "collaborator" });
    vi.mocked(globalThis.fetch).mockClear();
    const res = await worker.fetch(new Request(`https://relay.test/api/rooms/${p.room}/redeem`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "cf-connecting-ip": "198.51.100.7" }, body: JSON.stringify({ invite: body.secret }),
    }), two);
    expect(res.status).toBe(201);
    const keys = vi.mocked(globalThis.fetch).mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization"));
    expect(keys).toEqual(["Bearer sk_test_next_fake", "Bearer sk_test_next_fake"]); // The team list, then their account.
  });

  it("goes on calling them what it did when they open another link", async () => {
    const p = await team();
    const u = await una();
    const [first, second] = [await link(true)(p), await link(true)(p)];
    expect((await first(u, { asks_name: true })).status).toBe(201);
    await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE people SET checked = 0"));
    const host = await socket(p.room, p.host, 0, false);
    await host.until((m) => m.type === "hello");
    const before = host.got.length;
    expect((await second(u, { asks_name: true })).status).toBe(201);
    await vi.waitFor(() => expect(host.got.slice(before).some((m) => m.type === "member")).toBe(true));
    const told = host.got.slice(before).find((m) => m.type === "member")!;
    expect(told.name).toBe("una");
    expect(told).not.toHaveProperty("joined");
  });

  const ask = (p: Project, who: Someone, body?: Msg) => call(who, "POST", `/api/rooms/${p.room}/shares/${SHARE}/join`, body);
  /** Each way in to an older team's room that asks Clerk's team list about them first. */
  const listed: Record<string, (p: Project) => Promise<(who: Someone) => Promise<{ status: number; body: Msg }>>> = {
    "a single-use link": async (p) => { const use = await link(false)(p); return (who) => use(who, { asks_name: true }); },
    "a secret link": async (p) => { const use = await link(true)(p); return (who) => use(who, { asks_name: true }); },
    "a shared item": async (p) => {
      await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("INSERT INTO item_shares (id, visibility, sealed, level) VALUES (?, 'anyone', 'x', 'full')", SHARE));
      return (who) => ask(p, who, { asks_name: true });
    },
  };
  const kept = (p: Project, who: Someone) => runInDurableObject(p.stub, (_, ctx) => ctx.storage.sql.exec("SELECT id FROM people WHERE id = ?", who.user).toArray().length);

  describe.each(Object.entries(listed))("by %s", (_, make) => {
    it("keeps nothing of someone it asks for a name", async () => {
      const p = await team();
      const nora = await onTeam();
      const use = await make(p);
      expect((await use(nora)).body).toEqual({ error: "name_needed" });
      expect(await kept(p, nora)).toBe(0);
      named.set(nora.user, { first_name: "Nora" });
      expect((await use(nora)).status).toBe(201);
    });

    it("keeps nothing of someone new whose username can't be looked up", async () => {
      const p = await team();
      const nora = await onTeam();
      const use = await make(p);
      // The team list and the colour, then no more.
      clerk.answers = 2;
      expect(await use(nora)).toEqual({ status: 503, body: { error: "identity_unavailable" } });
      clerk.answers = Infinity;
      expect(await kept(p, nora)).toBe(0);
    });

    it("keeps the creator's own details when they have no name", async () => {
      const p = await team();
      named.set(p.host.user, { first_name: null, last_name: null, username: null });
      joinTeam("org_t", p.host);
      const use = await make(p);
      await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE people SET name = '', checked = 0 WHERE id = ?", p.host.user));
      clerk.answers = 2;
      // Refused as the creator, whether or not their username is looked up first.
      expect([409, 503]).toContain((await use(p.host)).status);
      clerk.answers = Infinity;
      expect(await kept(p, p.host)).toBe(1);
    });
  });

  /** Holds Clerk's second answer about one account, which is the username lookup: the first, for the colour
   *  they chose, comes with the team list. */
  const holdUsername = () => {
    const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
    let release = () => {}, arrived = false, asked = 0;
    const held = new Promise<void>((done) => { release = done; });
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      if (new URL(input instanceof Request ? input.url : String(input)).pathname.startsWith("/v1/users/") && ++asked === 2) {
        arrived = true;
        await held;
      }
      return answer(input, init);
    });
    return { reached: () => vi.waitFor(() => expect(arrived).toBe(true)), release };
  };

  it("keeps someone let in while their username was being looked up", async () => {
    const p = await team();
    const nora = await onTeam();
    const use = await listed["a shared item"](p);
    const lookup = holdUsername();
    const asking = use(nora);
    await lookup.reached();
    expect((await (await link(true)(p))(nora, {})).status).toBe(201);
    clerk.answers = 0;
    lookup.release();
    expect((await asking).status).toBe(503);
    expect(await kept(p, nora)).toBe(1);
  });

  it("answers as usual when the project is deleted while a username is being looked up", async () => {
    const p = await team();
    const nora = await onTeam();
    const use = await listed["a shared item"](p);
    const lookup = holdUsername();
    const asking = use(nora);
    await lookup.reached();
    await runInDurableObject(p.stub, (room) => (room as unknown as { erase(): Promise<void> }).erase());
    clerk.answers = 0;
    lookup.release();
    expect(await asking).toEqual({ status: 503, body: { error: "identity_unavailable" } });
  });

  it("keeps a member with no name who opens another link", async () => {
    const p = await team();
    const nora = await onTeam();
    expect((await (await link(true)(p))(nora, {})).status).toBe(201);
    expect((await (await link(true)(p))(nora, { asks_name: true })).status).toBe(201);
    expect(await kept(p, nora)).toBe(1);
  });
});

describe("someone already in with no name", () => {
  it("keeps their access, and the host's line goes once they give a name", async () => {
    const p = await project();
    const nora = await nameless();
    await p.join(nora, "collaborator");
    expect((await p.api(nora, "GET", "/tasks")).status).toBe(200);
    const s = await socket(p.room, nora, 0, false);
    await s.until((m) => m.type === "hello");
    const host = await socket(p.room, p.host, 0, false);
    named.set(nora.user, { first_name: "Nora" });
    expect((await call(nora, "POST", `/api/rooms/${p.room}/profile-changed`)).status).toBe(204);
    expect(await host.until((m) => m.type === "member" && m.name === "Nora")).not.toHaveProperty("joined");
    expect((await people(p))[nora.user]).not.toHaveProperty("joined");
  });

  it("is still said to have come in the same way when only their photo changes", async () => {
    const p = await project();
    const nora = await nameless();
    await p.join(nora, "collaborator");
    const { joined } = (await people(p))[nora.user];
    expect(joined).toMatchObject({ at: expect.any(Number) });
    const host = await socket(p.room, p.host, 0, false);
    await host.until((m) => m.type === "hello");
    const photo = "https://img.clerk.com/nora.png";
    named.set(nora.user, { first_name: null, has_image: true, image_url: photo } as Msg);
    expect((await call(nora, "POST", `/api/rooms/${p.room}/profile-changed`)).status).toBe(204);
    expect(await host.until((m) => m.type === "member" && m.photo === photo)).toMatchObject({ joined });
  });

  it.each(Object.entries(ways))("is still said to have come in by %s after opening an older secret link", async (way, make) => {
    const p = await project();
    const nora = await nameless();
    // One link of each kind made before they join: neither is how they first came in.
    const older = [await link(true)(p), await link(false)(p)];
    expect((await (await make(p, nora))(nora, {})).status).toBe(201);
    const first = (await people(p))[nora.user].joined;
    expect(first).toEqual({ ...HOW[way], at: expect.any(Number) });
    for (const open of older) {
      expect((await open(nora, {})).status).toBe(201);
      expect((await people(p))[nora.user].joined).toEqual(first);
    }
  });

  it("is said to have come in the new way after being removed and let back in", async () => {
    const p = await project();
    const nora = await nameless();
    expect((await (await link(true)(p))(nora, {})).status).toBe(201);
    expect((await p.rooms("DELETE", `/members/${nora.user}`)).status).toBe(204);
    expect((await (await link(false)(p))(nora, {})).status).toBe(201);
    expect((await people(p))[nora.user].joined).toMatchObject({ by: "link" });
  });

  it("only has a date when they joined before the room kept how", async () => {
    const p = await project();
    const nora = await nameless();
    await p.join(nora, "collaborator");
    await runInDurableObject(p.stub, (room, ctx) => {
      ctx.storage.sql.exec("ALTER TABLE members DROP COLUMN came");
      (room as unknown as { upgrade(): void }).upgrade();
    });
    expect((await people(p))[nora.user].joined).toEqual({ at: expect.any(Number) });
  });
});

describe("what counts as a name", () => {
  it.each([
    "Ada", "X", "李", "李小龍", "Ólafur Þór", "O'Brien-Smith", "Nguyễn Thị Ánh", "محمد", "می‌نا", "עִדּוֹ", "प्रिया", "क्‍षितिज", "ශ්‍රී", "ᠰᠠᠷᠠ᠎ᠠ", "ஸ்ரீ", "สมชาย", "ខេមរា", "မြန်မာ", "ⵣⵉⵔⵉ", "👩‍🚀",
  ])("%j does", (name) => expect(personName(name)).toBe(name));

  it.each([
    ["nothing", ""], ["spaces", "  \u00a0\u3000 "], ["zero-width space", "\u200b"], ["joiners alone", "\u200d\u200c"], ["bidi marks", "\u202e\u2066"],
    ["Hangul fillers", "\u3164\u115f\uffa0"], ["blank braille", "\u2800"], ["a soft hyphen", "\u00ad"], ["an email address", "ada@example.com"], ["one with an email address", "Ada ada@example.com"],
  ])("%s doesn't", (_, name) => expect(personName(name)).toBe(""));
});
