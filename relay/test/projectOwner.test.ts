// The project's one Owner has no member row and can't be removed, and a request only the Owner may make
// writes nothing when someone else became the Owner while it waited. Nothing hands a project over yet,
// so `handOver` writes what that would leave.
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Directory } from "../src/mail";
import type { Room } from "../src/room";
import { tokenHash } from "../src/streams";
import { BASE, addresses, clerk, joinTeam, mockClerk, person, project, requestId, socket, teams, type Msg, type Someone } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => { vi.restoreAllMocks(); addresses.clear(); });

type Project = Awaited<ReturnType<typeof project>>;
const sealed = "A".repeat(40);
const newId = () => crypto.randomUUID().replaceAll("-", "");

/** `to` becomes the Owner, in an organization of their own, and has no member row; who was the Owner is an Admin. */
const handOver = ({ storage: { sql } }: DurableObjectState, to: Someone) => {
  const { v: from } = sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'owner'").one();
  const org = `org_${to.user}`;
  joinTeam(org, to);
  sql.exec("UPDATE meta SET v = ? WHERE k = 'owner'", to.user);
  sql.exec("UPDATE meta SET v = ? WHERE k = 'org'", org);
  sql.exec("DELETE FROM members WHERE id = ?", to.user);
  sql.exec("INSERT INTO members (id, admitted, created, role, membership) VALUES (?, 1, ?, 'owner', 'm')", from, Date.now());
};
const swap = (p: Project, to: Someone) => runInDurableObject(p.stub, (_, s) => handOver(s, to));
const rows = (p: Project, query: string, ...args: unknown[]) => runInDurableObject(p.stub, (_, s) => s.storage.sql.exec(query, ...args as string[]).toArray());
const memberRow = (p: Project, who: Someone) => rows(p, "SELECT id FROM members WHERE id = ?", who.user);
/** The next question about anyone here goes to Clerk. */
const forget = (p: Project) => rows(p, "UPDATE people SET checked = 0");

/** What `start` answers when `meanwhile` happens while Clerk is being asked. */
async function atClerk<T>(start: () => Promise<T>, meanwhile: () => Promise<unknown>): Promise<T> {
  let go = () => {};
  clerk.gate = new Promise((r) => { go = r; });
  const before = clerk.asked;
  const answer = start();
  await vi.waitFor(() => expect(clerk.asked).toBeGreaterThan(before), { timeout: 3000 });
  await meanwhile();
  clerk.gate = null;
  go();
  return answer;
}

/** The same while the first call of `method` on a person's list waits for its answer. */
async function atList<T>(method: "accountDeleted" | "claimVideo" | "countVideoOp" | "countInviteEmail" | "noteRoom", start: () => Promise<T>, meanwhile: () => Promise<unknown>): Promise<T> {
  let go = () => {}, asked = false;
  const gate = new Promise<void>((r) => { go = r; });
  const real = Directory.prototype[method] as (...args: unknown[]) => unknown;
  vi.spyOn(Directory.prototype, method as "noteRoom").mockImplementation(async function (this: Directory, ...args: unknown[]) {
    const answer = await real.apply(this, args);
    if (!asked) { asked = true; await gate; }
    return answer as void;
  });
  const answer = start();
  await vi.waitFor(() => expect(asked).toBe(true), { timeout: 3000 });
  await meanwhile();
  go();
  return answer;
}

/** `who`'s request, straight to the room, with `to` made the Owner as the room reads its body. */
const atBody = (p: Project, who: Someone, to: Someone, method: string, path: string, body: unknown) => runInDurableObject(p.stub, async (room: Room, s) => {
  const bytes = body instanceof Uint8Array ? body : new TextEncoder().encode(JSON.stringify(body));
  const stream = new ReadableStream({ pull: (c) => { handOver(s, to); c.enqueue(bytes); c.close(); } }, { highWaterMark: 0 });
  const res = await room.fetch(new Request(`https://yoke.is${path}`, { method, headers: { authorization: `Bearer ${who.token}` }, body: stream }));
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Msg };
});

describe("the Owner has no member row", () => {
  it("though they were joining, as a member, when they became the Owner", async () => {
    for (const way of ["address", "domain", "link"] as const) {
      const p = await project();
      const sam = await p.member("sam");
      const email = `${sam.user}@example.com`;
      addresses.set(sam.user, [{ id: "more", email_address: `${sam.user}@ibm.com`, verification: { status: "verified" } }]);
      if (way === "address") expect((await p.invite(email, "viewer")).status).toBe(201);
      if (way === "domain") expect((await p.api(p.host, "POST", "/domains", { domain: "ibm.com" })).status).toBe(201);
      const { body: link } = await p.rooms("POST", "/invites", { role: "viewer" });
      const join = () => way === "link" ? redeem(p, sam, link.secret) : p.api(sam, "POST", "/join", way === "domain" ? { domain: "ibm.com" } : {});
      const answer = await atClerk(join, () => swap(p, sam));
      expect(answer, way).toEqual({ status: 409, body: { error: "is_host" } });
      expect(await memberRow(p, sam), way).toEqual([]);
      // Nothing was used up on the way.
      expect(await rows(p, "SELECT used FROM invites WHERE id = ?", link.id)).toEqual([{ used: 0 }]);
      expect(await rows(p, "SELECT address FROM address_invites")).toHaveLength(way === "address" ? 1 : 0);
    }
  });

  it("whatever asks for one, or for them to be taken out", async () => {
    const p = await project();
    await rows(p, "INSERT INTO device_chain VALUES (?, 'device', 'statement', 'signature', 'signer', NULL, 0, 1)", p.host.user);
    const before = [await rows(p, "SELECT * FROM people"), await rows(p, "SELECT * FROM device_chain")];
    await runInDurableObject(p.stub, async (room: Room) => {
      const inside = room as unknown as { letIn(...a: unknown[]): Promise<Response>; takeOut(...a: unknown[]): unknown };
      const answer = await inside.letIn(p.host.user, { name: "New", email: "new@example.com" }, { id: "x", role: "viewer" }, "reusable");
      expect([answer.status, await answer.json()]).toEqual([409, { error: "is_host" }]);
      expect(inside.takeOut(p.host.user, 4003, "revoked")).toBeNull();
    });
    expect(await memberRow(p, p.host)).toEqual([]);
    expect([await rows(p, "SELECT * FROM people"), await rows(p, "SELECT * FROM device_chain")]).toEqual(before);
  });

  it("and can't be removed or admitted, on either API", async () => {
    const p = await project();
    const c = await socket(p.room, p.host);
    await c.until((m) => m.type === "live");
    for (const api of [p.api, (_: Someone, method: string, path: string) => p.rooms(method, path)]) {
      for (const [method, path] of [["DELETE", ""], ["POST", "/admit"]]) {
        expect(await api(p.host, method, `/members/${p.host.user}${path}`), `${method} ${path}`).toEqual({ status: 409, body: { error: "is_host" } });
      }
    }
    expect(await rows(p, "SELECT id FROM removed")).toEqual([]);
    expect((await p.api(p.host, "GET", "/members")).status).toBe(200);
    expect(c.got.filter((m) => m.type === "error")).toEqual([]);
  });
});

const redeem = async (p: Project, who: Someone, invite: string) => {
  const res = await SELF.fetch(`${BASE}/api/rooms/${p.room}/redeem`, { method: "POST", headers: { authorization: `Bearer ${who.token}`, "cf-connecting-ip": crypto.randomUUID() }, body: JSON.stringify({ invite }) });
  return { status: res.status, body: await res.json() as Msg };
};

/** Every table a late request of the old Owner's could write to. */
const kept = (p: Project) => runInDurableObject(p.stub, (_, s) => Object.fromEntries(
  ["invites", "address_invites", "join_requests", "item_shares", "video_links", "streams", "removed"].map((t) => [t, s.storage.sql.exec(`SELECT * FROM ${t}`).toArray()])));

describe("someone else became the Owner while a request of the old one's waited", () => {
  /** A project with one of each thing the Owner changes. */
  async function full() {
    const p = await project();
    const sam = await p.member("sam");
    const { body: link } = await p.rooms("POST", "/invites", { reusable: true });
    const { body: single } = await p.rooms("POST", "/invites", {});
    await rows(p, "INSERT INTO join_requests (id, name, email, share, created) VALUES ('user_asker', 'Ask', 'ask@example.com', 'x', 1)");
    const [open, video, stream] = [newId(), newId(), newId()];
    expect((await p.rooms("POST", `/shares/${open}`, { visibility: "anyone", sealed, level: "full" })).status).toBe(201);
    expect((await p.rooms("POST", `/videos/${video}`, { visibility: "members", sealed, bytes: 5 })).status).toBe(201);
    expect((await p.rooms("PUT", `/streams/${stream}`, { visibility: "members", hide: false, token_hash: await tokenHash("a".repeat(64)) })).status).toBe(201);
    return { p, sam, link, single, open, video, stream };
  }
  const mailed = () => {
    const sent: string[] = [];
    const before = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) !== "https://api.resend.com/emails") return before(input, init);
      sent.push(String(init!.body));
      return Response.json({ id: "x" });
    });
    return sent;
  };
  type Full = Awaited<ReturnType<typeof full>>;
  const emailed = ({ p, single }: Full) => ({ to: "ada@example.com", link: `https://yoke.is/join/${p.room}#i=${single.secret}&w=${"t".repeat(43)}&r=collaborator&n=Site` });

  it.each<[string, string, (f: Full) => [string, unknown], number]>([
    ["makes no link", "POST", () => ["/invites", { reusable: true }], 403],
    ["doesn't change a link's length", "PATCH", (f) => [`/invites/${f.link.id}`, { lasts: "hour" }], 403],
    ["answers no join request", "PATCH", () => ["/join-requests/user_asker", { status: "dismissed" }], 403],
    ["emails no invite", "POST", (f) => ["/invite-email", emailed(f)], 403],
    ["shares no item", "POST", () => [`/shares/${newId()}`, { visibility: "members", sealed }], 404],
    ["changes no shared item", "PUT", (f) => [`/shares/${f.open}`, { sealed: "B".repeat(40), level: "full" }], 404],
    ["doesn't change who opens one", "PATCH", (f) => [`/shares/${f.open}`, { visibility: "members" }], 404],
    ["writes no members' copy of one", "PUT", (f) => [`/shares/${f.open}/full`, { sealed, half: "h".repeat(43) }], 403],
    ["makes no video link", "POST", () => [`/videos/${newId()}`, { visibility: "members", sealed, bytes: 5 }], 404],
    ["doesn't change who opens a video", "PATCH", (f) => [`/videos/${f.video}`, { visibility: "anyone" }], 404],
    ["takes no chunk of one", "PUT", (f) => [`/videos/${f.video}/chunks/0`, new Uint8Array(33)], 404],
    ["starts no stream", "PUT", () => [`/streams/${newId()}`, { visibility: "members", hide: false, token_hash: "a".repeat(64) }], 404],
    ["changes no stream", "PATCH", (f) => [`/streams/${f.stream}`, { state: "paused" }], 404],
  ])("%s (%s), its body still on the way", async (_, method, of, status) => {
    const f = await full();
    const sent = mailed();
    const before = await kept(f.p);
    const [path, body] = of(f);
    expect((await atBody(f.p, f.p.host, f.sam, method, path, body)).status).toBe(status);
    expect(await kept(f.p)).toEqual(before);
    expect(sent).toEqual([]);
    expect(await rows(f.p, "SELECT v FROM meta WHERE k = 'email_sends'")).toEqual([]);
  });

  it.each<[string, string, (f: Full) => string]>([
    ["a shared item", "DELETE", (f) => `/shares/${f.open}`],
    ["a video link", "DELETE", (f) => `/videos/${f.video}`],
    ["a stream", "DELETE", (f) => `/streams/${f.stream}`],
  ])("doesn't end %s (%s), Clerk still being asked", async (_, method, of) => {
    const f = await full();
    const before = await kept(f.p);
    await forget(f.p);
    expect(await atClerk(() => f.p.rooms(method, of(f)), () => swap(f.p, f.sam))).toEqual({ status: 403, body: { error: "host_only" } });
    expect(await kept(f.p)).toEqual(before);
  });

  it("makes no link once its secret is hashed", async () => {
    const f = await full();
    const before = await kept(f.p);
    const answer = await runInDurableObject(f.p.stub, async (room: Room, s) => {
      const real = crypto.subtle.digest.bind(crypto.subtle);
      let first = true;
      vi.spyOn(crypto.subtle, "digest").mockImplementation(async (...args) => {
        const hash = await real(...args);
        if (first) { first = false; handOver(s, f.sam); }
        return hash;
      });
      const res = await room.fetch(new Request(`${BASE}/invites`, { method: "POST", headers: { authorization: `Bearer ${f.p.host.token}` }, body: "{}" }));
      expect(first).toBe(false);
      return { status: res.status, body: await res.json() };
    });
    expect(answer).toEqual({ status: 403, body: { error: "host_only" } });
    expect(await kept(f.p)).toEqual(before);
  });

  it.each<[string, (f: Full) => [string, unknown], Msg]>([
    ["link", (f) => [`rooms/${f.p.room}/invite-email`, emailed(f)], { error: "host_only" }],
    ["invite to an address", (f) => [`projects/${f.p.room}/invites`, { id: requestId(), email: "ada@example.com" }], { email: "ada@example.com", emailed: false }],
  ])("emails no %s, though the email was being counted", async (_, of, answer) => {
    const f = await full();
    const sent = mailed();
    const [path, body] = of(f);
    const ask = () => SELF.fetch(`https://yoke.is/api/${path}`, {
      method: "POST", headers: { authorization: `Bearer ${f.p.host.token}`, "cf-connecting-ip": crypto.randomUUID() }, body: JSON.stringify(body),
    }).then((r) => r.json());
    expect(await atList("countInviteEmail", ask, () => swap(f.p, f.sam))).toMatchObject(answer);
    expect(sent).toEqual([]);
    // Nothing went, so it counts against neither the project nor the person.
    expect(await rows(f.p, "SELECT v FROM meta WHERE k = 'email_sends'")).toEqual([{ v: "[]" }]);
    expect(await runInDurableObject(env.DIRECTORY.get(env.DIRECTORY.idFromName(f.p.host.user)), (_, s) => s.storage.sql.exec("SELECT at FROM invite_emails").toArray())).toEqual([]);
  });

  it("emails no link of a project deleted while the email was being counted", async () => {
    const f = await full();
    const sent = mailed();
    expect(await atList("countInviteEmail", () => f.p.rooms("POST", "/invite-email", emailed(f)), async () => expect((await f.p.rooms("DELETE", "?erase=project")).status).toBe(204))).toEqual({ status: 403, body: { error: "host_only" } });
    expect(sent).toEqual([]);
    expect(await runInDurableObject(env.DIRECTORY.get(env.DIRECTORY.idFromName(f.p.host.user)), (_, s) => s.storage.sql.exec("SELECT at FROM invite_emails").toArray())).toEqual([]);
  });

  it("makes no video link once its space is claimed, and gives the space back", async () => {
    const f = await full();
    const before = await kept(f.p);
    const claimed = () => runInDurableObject(env.DIRECTORY.get(env.DIRECTORY.idFromName(f.p.host.user)), (_, s) => s.storage.sql.exec("SELECT id FROM videos").toArray());
    const had = await claimed();
    const made = await atList("claimVideo", () => f.p.rooms("POST", `/videos/${newId()}`, { visibility: "members", sealed, bytes: 5 }), () => swap(f.p, f.sam));
    expect(made.status).toBe(404);
    expect(await kept(f.p)).toEqual(before);
    expect(await claimed()).toEqual(had);
  });

  it("writes down no chunk the bucket was still taking", async () => {
    const f = await full();
    const before = await kept(f.p);
    let go = () => {}, asked = false;
    const gate = new Promise<void>((r) => { go = r; });
    await runInDurableObject(f.p.stub, (room: Room) => {
      const { videos } = room as unknown as { videos: { bucket: R2Bucket } };
      const real = videos.bucket;
      videos.bucket = { put: async (...args: Parameters<R2Bucket["put"]>) => { asked = true; await gate; return real.put(...args); } } as unknown as R2Bucket;
    });
    const sent = SELF.fetch(`${BASE}/api/rooms/${f.p.room}/videos/${f.video}/chunks/0`, {
      method: "PUT", headers: { authorization: `Bearer ${f.p.host.token}`, "cf-connecting-ip": crypto.randomUUID() }, body: new Uint8Array(33),
    });
    await vi.waitFor(() => expect(asked).toBe(true), { timeout: 3000 });
    await swap(f.p, f.sam);
    go();
    expect((await sent).status).toBe(404);
    expect(await kept(f.p)).toEqual(before);
  });

  it("doesn't list the project for who was the Owner", async () => {
    const f = await full();
    const list = (who: Someone) => runInDurableObject(env.DIRECTORY.get(env.DIRECTORY.idFromName(who.user)), (_, s) => s.storage.sql.exec("SELECT id FROM rooms").toArray());
    await rows(f.p, "DELETE FROM meta WHERE k = 'listed'");
    expect((await atList("noteRoom", () => f.p.api(f.p.host, "GET", "/tasks"), () => swap(f.p, f.sam))).status).toBe(200);
    expect(await list(f.p.host)).toEqual([]);
    expect(await rows(f.p, "SELECT v FROM meta WHERE k = 'listed'")).toEqual([]);
  });
});

describe("who someone is, when the Owner changes while Clerk is asked about them", () => {
  const open = (p: Project) => runInDurableObject(p.stub, (_, s) => s.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN).length);
  const alarm = (p: Project) => runInDurableObject(p.stub, (room: Room) => room.alarm());

  it("is asked again in the new Owner's organization: one that doesn't list them lets them do nothing", async () => {
    for (const way of ["request", "alarm"]) {
      const p = await project();
      const sam = await p.member("sam");
      const c = await socket(p.room, sam);
      await c.until((m) => m.type === "live");
      await forget(p);
      const meanwhile = async () => { await swap(p, sam); teams.clear(); };
      if (way === "request") expect(await atClerk(() => p.api(sam, "GET", "/tasks"), meanwhile)).toEqual({ status: 403, body: { error: "not_member" } });
      else {
        await atClerk(() => alarm(p), meanwhile);
        expect(await c.closed).toBe(4004);
      }
      // No account's answer is kept as the Owner's.
      expect(await rows(p, "SELECT role FROM people WHERE id = ?", sam.user), way).toEqual([{ role: "" }]);
    }
  });

  it("is asked again by the old Owner's account: the organization they left behind no longer counts", async () => {
    for (const way of ["request", "alarm"]) {
      const p = await project();
      const sam = await p.member("sam");
      const c = await socket(p.room, p.host);
      await c.until((m) => m.type === "live");
      await forget(p);
      teams.clear();
      if (way === "request") expect((await atClerk(() => p.api(p.host, "GET", "/tasks"), () => swap(p, sam))).status).toBe(200);
      else await atClerk(() => alarm(p), () => swap(p, sam));
      expect(await open(p), way).toBe(1);
      expect((await rows(p, "SELECT role FROM people WHERE id = ?", p.host.user))[0].role, way).not.toBe("");
    }
  });

  /** Deletes the project while Clerk is asked; whoever asks Clerk from then on is answered. */
  const erase = (p: Project) => async () => {
    clerk.gate = null;
    expect((await p.rooms("DELETE", "?erase=project")).status).toBe(204);
  };
  /** What Clerk was asked with no organization to ask about. */
  const astray = () => vi.mocked(globalThis.fetch).mock.calls.map(([u]) => String(u)).filter((u) => u.includes("undefined"));

  it("isn't asked again of a project deleted meanwhile, which refuses the request", async () => {
    for (const owner of [false, true]) {
      const p = await project();
      const sam = await p.member("sam");
      await forget(p);
      expect(await atClerk(() => p.api(owner ? p.host : sam, "GET", "/tasks"), erase(p)), `${owner}`).toEqual({ status: 403, body: { error: "not_member" } });
    }
    expect(astray()).toEqual([]);
  });

  it("refuses someone a team's project let in by a domain, when it was deleted as their address was checked", async () => {
    for (const verified of [true, false]) {
      const p = await project({ team: true });
      const sam = await person("sam");
      joinTeam("org_t", sam);
      await p.join(sam, "collaborator");
      if (verified) addresses.set(sam.user, [{ id: "more", email_address: `${sam.user}@ibm.com`, verification: { status: "verified" } }]);
      await rows(p, "UPDATE members SET domain = 'ibm.com' WHERE id = ?", sam.user);
      await forget(p);
      // The team's list answers at once; only the question about their addresses waits.
      let go = () => {}, asked = false;
      const gate = new Promise<void>((r) => { go = r; });
      const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
      vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
        if (String(input instanceof Request ? input.url : input).includes(`/v1/users/${sam.user}`)) { asked = true; await gate; }
        return answer(input, init);
      });
      const read = p.api(sam, "GET", "/tasks");
      await vi.waitFor(() => expect(asked).toBe(true), { timeout: 3000 });
      await erase(p)();
      go();
      expect(await read, `${verified}`).toEqual({ status: 403, body: { error: "not_member" } });
    }
  });

  it("isn't asked of anyone else there either: the alarm ends as usual", async () => {
    const p = await project();
    for (const who of [await p.member("sam"), await p.member("bo")]) await (await socket(p.room, who)).until((m) => m.type === "live");
    await forget(p);
    const before = clerk.asked;
    await atClerk(() => alarm(p), erase(p));
    expect(astray()).toEqual([]);
    // One for the first member, and the Owner's own to delete it.
    expect(clerk.asked - before).toBeLessThanOrEqual(2);
  });

  it("says a shared item is gone when its project was deleted meanwhile", async () => {
    const p = await project();
    const id = newId();
    expect((await p.rooms("POST", `/shares/${id}`, { visibility: "members", sealed })).status).toBeLessThan(300);
    await forget(p);
    expect(await atClerk(() => p.rooms("DELETE", `/shares/${id}`), erase(p))).toEqual({ status: 404, body: { error: "not_found" } });
  });
});

describe("signing in to a connection while the Owner changes", () => {
  it("signs each of the two in as what they are now", async () => {
    for (const log of [false, true]) {
      const p = await project();
      const sam = await p.member("sam");
      await forget(p);
      // Both wait at Clerk, each asked about once.
      const before = clerk.asked;
      const [old, now] = await atClerk(async () => {
        const both = await Promise.all([socket(p.room, p.host, undefined, log), socket(p.room, sam, undefined, log)]);
        return both;
      }, async () => {
        await vi.waitFor(() => expect(clerk.asked).toBe(before + 2));
        await swap(p, sam);
      });
      const hello = (c: typeof old) => c.until((m) => m.type === "hello");
      expect(await hello(now), `${log}`).toMatchObject({ member: sam.user, role: log ? "owner" : "host", admitted: true });
      expect(await hello(old), `${log}`).toMatchObject({ member: p.host.user, role: log ? "owner" : "guest", admitted: true });
      const roles = await runInDurableObject(p.stub, (_, s) => Object.fromEntries(s.getWebSockets().map((ws) => ws.deserializeAttachment() as Msg).map((a) => [a.member, a.role])));
      expect(roles).toEqual({ [sam.user]: "host", [p.host.user]: "guest" });
    }
  });
});

it("doesn't call a project erased because someone who no longer owns it deleted their account", async () => {
  const p = await project();
  const sam = await p.member("sam");
  const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName(p.host.user));
  await runInDurableObject(directory, (_, s) => s.storage.put("account_deleted", true));
  const read = await atList("accountDeleted", () => p.api(sam, "GET", "/tasks"), () => swap(p, sam));
  expect(read.body).toMatchObject({ tasks: [] });
  expect(read.status).toBe(200);
  expect(await rows(p, "SELECT v FROM meta WHERE k = 'shares_closed'")).toEqual([]);
  // The new Owner's own deletion still erases it.
  await runInDurableObject(env.DIRECTORY.get(env.DIRECTORY.idFromName(sam.user)), (_, s) => s.storage.put("account_deleted", true));
  expect((await p.api(sam, "GET", "/tasks")).body).toEqual({ error: "project_erased" });
});

it("lets the new Owner read every private channel, and the old one only those they are in", async () => {
  const p = await project();
  const [sam, bo] = [await p.member("sam"), await p.member("bo", "owner")];
  const made = await p.api(bo, "POST", "/channels", { name: "Plans", people: [bo.user] });
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  const sees = async (who: Someone) => JSON.stringify((await p.api(who, "GET", "/channels")).body).includes("Plans");
  expect([await sees(p.host), await sees(sam)]).toEqual([true, false]);
  await swap(p, sam);
  expect([await sees(p.host), await sees(sam)]).toEqual([false, true]);
});

it("refuses what only the Owner may do to an Admin, whose stored role is `owner`", async () => {
  const p = await project();
  const ada = await p.member("ada", "owner");
  const sam = await p.member("sam");
  for (const [method, path] of [["DELETE", `/members/${sam.user}`], ["POST", `/members/${sam.user}/admit`], ["GET", "/invites"], ["GET", "/domains"]]) {
    expect(await p.api(ada, method, path), path).toEqual({ status: 403, body: { error: "host_only" } });
  }
  expect(await memberRow(p, sam)).toHaveLength(1);
});
