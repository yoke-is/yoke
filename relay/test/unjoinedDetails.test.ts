// Someone who never joins a project: what its room learns about them on the way is not kept, or is
// deleted with their account. Mostly older teams' rooms, which ask Clerk's team list about every caller.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Directory } from "../src/mail";
import { JOIN_REQUESTS_MAX, RETRY_MS } from "../src/room";
import { addresses, banned, call, clerk, gone, joinTeam, mockClerk, named, person, project, socket, type Msg, type Someone } from "./projectFixture";

beforeEach(() => {
  mockClerk();
  // Deleting an account purges Memory first, at Sparkle.
  const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) =>
    new URL(input instanceof Request ? input.url : String(input)).origin === "https://sparkle.test" ? new Response(null, { status: 204 }) : answer(input, init));
});
afterEach(() => { vi.restoreAllMocks(); gone.clear(); named.clear(); addresses.clear(); banned.clear(); });

type Project = Awaited<ReturnType<typeof project>>;
const SHARE = "7".repeat(32);

const sql = <T extends Record<string, SqlStorageValue>>(p: Project, query: string, ...with_: unknown[]) =>
  runInDurableObject(p.stub, (_, ctx) => ctx.storage.sql.exec<T>(query, ...with_).toArray());
const shared = async (p: Project) => {
  await sql(p, "INSERT INTO item_shares (id, visibility, sealed, level) VALUES (?, 'anyone', 'x', 'full')", SHARE);
  return p;
};
/** An older team's room with a shared item. */
const team = async () => {
  const p = await shared(await project());
  await sql(p, "DELETE FROM meta WHERE k = 'guest_scope'");
  return p;
};
const onTeam = async (name: string) => {
  const who = await person(name);
  joinTeam("org_t", who);
  return who;
};
const nameless = (who: Someone) => void named.set(who.user, { first_name: null, last_name: null, username: null });
const at = (p: Project) => `/api/rooms/${p.room}/shares/${SHARE}/join`;
const stands = (p: Project, who: Someone) => call(who, "GET", at(p));
const ask = (p: Project, who: Someone, body: Msg = {}) => call(who, "POST", at(p), body);
const directory = (who: Someone) => env.DIRECTORY.get(env.DIRECTORY.idFromName(who.user));
const deleteAccount = async (who: Someone) => expect((await call(who, "DELETE", "/api/account")).status).toBe(204);

/** The room's tables that name `who` in any row. */
const kept = (p: Project, who: Someone) => runInDurableObject(p.stub, (_, ctx) =>
  ctx.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_*' ORDER BY name").toArray()
    .map((t) => t.name)
    .filter((t) => JSON.stringify(ctx.storage.sql.exec(`SELECT * FROM "${t}"`).toArray()).includes(who.user)));

/** Those of them that hold more than the record that someone was here, by id: the project log's member
 *  event and the frame that tells the host they left. */
const held = async (p: Project, who: Someone) => (await kept(p, who)).filter((t) => !["events", "frames", "sender_counts"].includes(t));

/** What an older team's room asks Clerk about someone: the team list, and their own record for the colour
 *  they chose, which the list leaves out. */
const LOOKUP = 2;

/** Runs `request` and, once Clerk has been asked, does `meanwhile` before it answers. */
async function whileAsking<T>(request: () => Promise<T>, meanwhile: () => Promise<unknown>): Promise<T> {
  let open = () => {};
  clerk.gate = new Promise((done) => { open = done; });
  const before = clerk.asked;
  const waiting = request();
  await vi.waitFor(() => expect(clerk.asked).toBe(before + LOOKUP));
  clerk.gate = null;
  await meanwhile();
  open();
  return waiting;
}

/** Each way to be asked about in an older team's room without joining it. */
const passing: Record<string, (p: Project, who: Someone) => Promise<void>> = {
  "reading where they stand": async (p, who) => {
    expect(await stands(p, who)).toEqual({ status: 200, body: { status: "none" } });
  },
  "reading it again after being refused for having no name": async (p, who) => {
    nameless(who);
    expect((await ask(p, who, { asks_name: true })).body).toEqual({ error: "name_needed" });
    expect((await stands(p, who)).status).toBe(200);
  },
  "a read still waiting on Clerk when they are refused": async (p, who) => {
    nameless(who);
    const read = await whileAsking(() => stands(p, who), async () => {
      expect((await ask(p, who, { asks_name: true })).body).toEqual({ error: "name_needed" });
    });
    expect(read.status).toBe(200);
  },
  "asking when too many requests wait": async (p, who) => {
    await runInDurableObject(p.stub, (_, ctx) => {
      for (let i = 0; i < JOIN_REQUESTS_MAX; i++) ctx.storage.sql.exec("INSERT INTO join_requests (id, name, email, share, created) VALUES (?, 'x', 'x', 's', ?)", `user_full${i}`, Date.now());
    });
    expect((await ask(p, who)).body).toEqual({ error: "requests_full" });
  },
  "an invite used up while Clerk was asked": async (p, who) => {
    const { body } = await p.rooms("POST", "/invites", { role: "collaborator" });
    const used = await whileAsking(() => call(who, "POST", `/api/rooms/${p.room}/redeem`, { invite: body.secret }), () => sql(p, "UPDATE invites SET used = 1"));
    expect(used.body).toEqual({ error: "invite_used_or_unknown" });
  },
  "a link revoked while Clerk was asked": async (p, who) => {
    expect((await whileAsking(() => ask(p, who), () => sql(p, "UPDATE item_shares SET sealed = NULL"))).status).toBe(404);
  },
  "a route that is the creator's alone": async (p, who) => {
    expect((await call(who, "GET", `/api/rooms/${p.room}/members`)).status).toBe(403);
  },
};

describe("someone on the team who doesn't join", () => {
  it.each(Object.entries(passing))("leaves nothing in the room by %s", async (_, pass) => {
    const p = await team();
    const ann = await onTeam("ann");
    await pass(p, ann);
    expect(await kept(p, ann)).toEqual([]);
    await deleteAccount(ann);
    expect(await kept(p, ann)).toEqual([]);
  });
});

it("someone not on the team leaves nothing either", async () => {
  const p = await team();
  const ann = await person("ann");
  expect((await stands(p, ann)).status).toBe(403);
  expect((await ask(p, ann)).status).toBe(403);
  expect(await kept(p, ann)).toEqual([]);
});

describe.each([["an older team's room", team], ["a project's room", async () => shared(await project())]])("a request to join %s that is never accepted", (_, make) => {
  it("goes with the account of whoever made it, and nobody else's does", async () => {
    const p = await make();
    const [ann, bo] = [await onTeam("ann"), await onTeam("bo")];
    for (const who of [ann, bo]) expect((await ask(p, who)).status).toBe(201);
    expect(await kept(p, ann)).toEqual(["join_requests"]);
    await deleteAccount(ann);
    expect(await kept(p, ann)).toEqual([]);
    expect(await kept(p, bo)).toEqual(["join_requests"]);
  });

  it("is found by the deletion after they list their projects, where it never shows", async () => {
    const p = await make();
    const ann = await onTeam("ann");
    expect((await ask(p, ann)).status).toBe(201);
    expect((await call(ann, "GET", "/api/projects")).body).toMatchObject({ projects: [], invites: [] });
    await deleteAccount(ann);
    expect(await kept(p, ann)).toEqual([]);
  });

  it("isn't taken when the deletion couldn't find it later, and is once it can", async () => {
    const p = await make();
    const ann = await onTeam("ann");
    const rename = (from: string, to: string) => runInDurableObject(directory(ann), (_, ctx) => void ctx.storage.sql.exec(`ALTER TABLE ${from} RENAME TO ${to}`));
    await rename("left_rooms", "left_away");
    expect((await ask(p, ann)).status).toBe(503);
    expect(await kept(p, ann)).toEqual([]);
    await rename("left_away", "left_rooms");
    expect((await ask(p, ann)).status).toBe(201);
  });

  it("goes too when it is made while their account is being deleted", async () => {
    const p = await make();
    const ann = await onTeam("ann");
    const proto = await runInDurableObject(directory(ann), (d) => Object.getPrototypeOf(d) as { notedRooms(): Promise<unknown[]> });
    const read = proto.notedRooms;
    let asked = 0;
    vi.spyOn(proto, "notedRooms").mockImplementation(async function (this: unknown) {
      const rooms = await read.call(this as never);
      if (!asked) asked = (await ask(p, ann)).status;
      return rooms;
    });
    await deleteAccount(ann);
    expect(asked).toBe(201);
    expect(await kept(p, ann)).toEqual([]);
  });

  it("goes too when it is made again just after their account's deletion cleared the first one", async () => {
    const p = await make();
    const ann = await onTeam("ann");
    expect((await ask(p, ann)).status).toBe(201);
    const proto = await runInDurableObject(p.stub, (room) => Object.getPrototypeOf(room) as { forgetJoined(user: string): Promise<void> });
    const forget = proto.forgetJoined;
    let again = 0;
    vi.spyOn(proto, "forgetJoined").mockImplementation(async function (this: unknown, user: string) {
      await forget.call(this as never, user);
      if (!again) again = (await ask(p, ann)).status;
    });
    await deleteAccount(ann);
    expect(again).toBe(201);
    expect(await kept(p, ann)).toEqual([]);
  });

  it("isn't taken from an account already deleted", async () => {
    const p = await make();
    const ann = await onTeam("ann");
    await directory(ann).markDeleted();
    expect((await ask(p, ann)).status).toBe(503);
    expect(await kept(p, ann)).toEqual([]);
  });
});

it("someone who joins again just after their account's deletion took them out is taken out again", async () => {
  const p = await team();
  const ann = await onTeam("ann");
  await p.join(ann, "viewer");
  const { body } = await p.rooms("POST", "/invites", { role: "viewer", reusable: true });
  const proto = await runInDurableObject(p.stub, (room) => Object.getPrototypeOf(room) as { forgetJoined(user: string): Promise<void> });
  const forget = proto.forgetJoined;
  let again = 0;
  vi.spyOn(proto, "forgetJoined").mockImplementation(async function (this: unknown, user: string) {
    await forget.call(this as never, user);
    if (!again) again = (await call(ann, "POST", `/api/rooms/${p.room}/redeem`, { invite: body.secret })).status;
  });
  await deleteAccount(ann);
  expect(again).toBe(201);
  expect(await sql(p, "SELECT id FROM members")).toEqual([]);
  expect(await sql(p, "SELECT id FROM people")).toEqual([{ id: p.host.user }]);
});

it("a deletion drops only the notes it read, not ones made since in the same millisecond", async () => {
  const ann = await person("ann");
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  await runInDurableObject(directory(ann), async (d: Directory) => {
    for (const note of [() => d.noteProject("r"), () => d.noteAsked("r"), async () => {
      await d.noteProject("r");
      await d.leaveProject("r", (await d.notedProjects())[0].at);
    }]) {
      await note();
      const [read] = await d.notedRooms();
      await note();
      await d.clearedRoom("r", read.at, read.left);
      const now = await d.notedRooms();
      expect(now.map((r) => r.room)).toEqual(["r"]);
      await d.clearedRoom("r", now[0].at, now[0].left);
      expect(await d.notedRooms()).toEqual([]);
    }
  });
});

it("a room that kept such details before drops them once, and keeps those of its creator and members", async () => {
  const p = await team();
  const [ann, bo] = [await onTeam("ann"), await onTeam("bo")];
  await p.join(ann, "collaborator");
  await p.join(bo, "viewer", false);
  const upgrade = () => runInDurableObject(p.stub, (room) => (room as unknown as { upgrade(): void }).upgrade());
  const ids = async () => (await sql<{ id: string }>(p, "SELECT id FROM people")).map((r) => r.id).sort();
  await sql(p, "DROP TABLE unjoined_dropped");
  await sql(p, "INSERT INTO people (id, role, name, email, checked) VALUES ('user_passed', 'org:member', 'Pat', 'pat@example.com', 0)");
  await upgrade();
  expect(await ids()).toEqual([ann.user, bo.user, p.host.user].sort());
  expect(await sql(p, "SELECT * FROM unjoined_dropped")).toEqual([]);
});

it("someone on the team who hasn't joined is asked about once in 5 minutes however often they call, with nothing stored", async () => {
  const p = await team();
  const ann = await onTeam("ann");
  const before = clerk.asked;
  for (let i = 0; i < 4; i++) expect((await stands(p, ann)).status).toBe(200);
  expect(clerk.asked - before).toBe(LOOKUP);
  expect(await kept(p, ann)).toEqual([]);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 60_000 + 1);
  expect((await stands(p, ann)).status).toBe(200);
  expect(clerk.asked - before).toBe(2 * LOOKUP);
});

it("someone who gives a name after opening the shared item asks to join under it", async () => {
  const p = await team();
  const ann = await onTeam("ann");
  nameless(ann);
  expect((await stands(p, ann)).status).toBe(200);
  named.set(ann.user, { first_name: "Ann" });
  // From a page that doesn't say `asks_name`, so no second lookup finds the name.
  expect((await ask(p, ann)).status).toBe(201);
  expect(await sql(p, "SELECT name FROM join_requests")).toEqual([{ name: "Ann" }]);
});

it("a member's previews ask Clerk about them once in 5 minutes", async () => {
  const p = await team();
  const ann = await onTeam("ann");
  await p.join(ann, "viewer");
  await sql(p, "UPDATE people SET checked = 0");
  const before = clerk.asked;
  for (let i = 0; i < 3; i++) expect(await p.stub.canViewDeploy(p.host.user, ann.user)).toBe(true);
  expect(clerk.asked - before).toBe(LOOKUP);
});

describe.each([["joined", (p: Project, who: Someone) => p.join(who, "viewer")], ["asked to join", ask]])("someone who %s a room from before rooms kept their own id", (_, come) => {
  it("is taken out with their account, and a note that names no room is no obstacle", async () => {
    const p = await team();
    const ann = await onTeam("ann");
    await sql(p, "DELETE FROM meta WHERE k = 'room'");
    await come(p, ann);
    // As a relay left them for such a room, before it learned its id.
    await runInDurableObject(directory(ann), (_, ctx) => {
      ctx.storage.sql.exec("INSERT INTO listed (room, at) VALUES (NULL, 1)");
      ctx.storage.sql.exec("INSERT INTO left_rooms (room) VALUES (NULL)");
    });
    await runInDurableObject(directory(ann), (_, ctx) => ctx.abort("evicted")).catch(() => {});
    await deleteAccount(ann);
    expect(await held(p, ann)).toEqual([]);
  });
});

it.each(["closeItemShares", "revokeAll"])("someone who joins again as their account's deletion runs %s isn't let in", async (step) => {
  const p = await team();
  const ann = await onTeam("ann");
  await p.join(ann, "viewer");
  const { body } = await p.rooms("POST", "/invites", { role: "viewer", reusable: true });
  const own = await call(ann, "POST", "/api/rooms", { org: "org_t", guest_scope: "project" });
  const stub = step === "revokeAll" ? env.NODES.get(env.NODES.idFromName(ann.user)) : env.ROOMS.get(env.ROOMS.idFromName(own.body.room as string));
  const proto = await runInDurableObject(stub as typeof p.stub, (o) => Object.getPrototypeOf(o) as Record<string, (...a: unknown[]) => Promise<unknown>>);
  const real = proto[step];
  let again = 0;
  vi.spyOn(proto, step).mockImplementation(async function (this: unknown, ...a: unknown[]) {
    if (!again) again = (await call(ann, "POST", `/api/rooms/${p.room}/redeem`, { invite: body.secret })).status;
    return real.apply(this, a);
  });
  await deleteAccount(ann);
  expect(again).toBe(403);
  expect(await held(p, ann)).toEqual([]);
});

it.each<[string, (p: Project, who: Someone) => Promise<unknown>]>([
  ["left the project", async (p, who) => { await p.join(who, "viewer"); expect((await p.api(who, "POST", "/leave")).status).toBe(204); }],
  ["only asked to join it", async (p, who) => expect((await ask(p, who)).status).toBe(201)],
])("an invite waiting for the address of someone who %s ends with their account, and nobody else's does", async (_, before) => {
  const p = await team();
  const ann = await onTeam("ann");
  await before(p, ann);
  for (const address of [`${ann.user}@example.com`, "bo@example.com"]) expect((await p.invite(address)).status).toBe(201);
  expect((await stands(p, ann)).status).toBe(200);
  await deleteAccount(ann);
  expect(await held(p, ann)).toEqual([]);
  expect(await sql(p, "SELECT address FROM address_invites")).toEqual([{ address: "bo@example.com" }]);
});

it("an invite waiting for another address of a member ends with their account too", async () => {
  const p = await team();
  const ann = await onTeam("ann");
  addresses.set(ann.user, [{ id: "w", email_address: "ann@work.test", verification: { status: "verified" } }]);
  await p.join(ann, "viewer");
  // As someone let in before the room learned a newcomer's addresses.
  await sql(p, "UPDATE people SET checked = 0, addresses = '[]'");
  await stands(p, ann);
  expect(await sql(p, "SELECT addresses FROM people WHERE id = ?", ann.user)).toEqual([{ addresses: "[]" }]);
  expect((await p.invite("ann@work.test")).status).toBe(201);
  await deleteAccount(ann);
  expect(await sql(p, "SELECT address FROM address_invites")).toEqual([]);
});

it("a member who connects once their account is deleted is taken out, and one whose directory gives no answer isn't", async () => {
  const p = await team();
  const [ann, bo] = [await onTeam("ann"), await onTeam("bo")];
  for (const who of [ann, bo]) await p.join(who, "viewer");
  // Even when Clerk, asked for their addresses as an invite waits here, can't answer.
  await sql(p, "UPDATE people SET addresses = '[]' WHERE id = ?", ann.user);
  for (const address of [`${ann.user}@example.com`, "cy@example.com"]) expect((await p.invite(address)).status).toBe(201);
  const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
  const down = vi.fn(async () => new Response(null, { status: 503 }));
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => (String(input instanceof Request ? input.url : input).includes(`/v1/users/${ann.user}`) ? down() : answer(input, init)));
  await runInDurableObject(directory(ann), async (_, ctx) => {
    ctx.storage.sql.exec("DELETE FROM listed");
    await ctx.storage.put("account_deleted", true);
  });
  expect(await (await socket(p.room, ann, 0, false)).closed).toBe(4003);
  expect(down).toHaveBeenCalled();
  expect(await held(p, ann)).toEqual([]);
  expect(await sql(p, "SELECT address FROM address_invites")).toEqual([{ address: "cy@example.com" }]);

  // As a directory on the code before this did.
  const proto = await runInDurableObject(directory(bo), (d) => Object.getPrototypeOf(d) as { noteProject(room: string): Promise<unknown> });
  const noted = vi.spyOn(proto, "noteProject").mockResolvedValue(undefined);
  const s = await socket(p.room, bo, 0, false);
  await vi.waitFor(() => expect(noted).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 50));
  expect(await sql(p, "SELECT id FROM members")).toEqual([{ id: bo.user }]);
  s.ws.close();
});

describe.each(["banned", "locked"])("deleting the account of someone Clerk has %s", (state) => {
  it("ends the invites waiting for their verified addresses, and nobody else's", async () => {
    const p = await team();
    const ann = await onTeam("ann");
    expect((await ask(p, ann)).status).toBe(201);
    for (const email of [`${ann.user}@example.com`, "ann@work.test", "not-hers@work.test"]) expect((await p.invite(email)).status).toBe(201);
    addresses.set(ann.user, [
      { id: "w", email_address: "Ann@Work.test", verification: { status: "verified" } },
      { id: "x", email_address: "not-hers@work.test", verification: { status: "unverified" } },
    ]);
    if (state === "banned") banned.add(ann.user);
    else named.set(ann.user, { first_name: "Ann", locked: true } as { first_name: string });
    await deleteAccount(ann);
    expect(await sql(p, "SELECT address FROM address_invites")).toEqual([{ address: "not-hers@work.test" }]);
    expect(await held(p, ann)).toEqual([]);
  });
});

it.each(["deleting their account", "removing them"])("%s ends no invite at a member's unverified account email", async (how) => {
  const p = await project();
  const ann = await person("ann");
  const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    if (!String(input instanceof Request ? input.url : input).endsWith(`/v1/users/${ann.user}`) || init?.method === "DELETE") return answer(input, init);
    return Response.json({ id: ann.user, first_name: "Ann", primary_email_address_id: "m", email_addresses: [
      { id: "m", email_address: "someone@work.test", verification: { status: "unverified" } },
      { id: "p", email_address: "ann@work.test", verification: { status: "verified", strategy: "email_code" } },
    ] });
  });
  await p.join(ann, "viewer");
  for (const email of ["someone@work.test", "ann@work.test"]) expect((await p.invite(email)).status).toBe(201);
  if (how === "removing them") expect((await p.rooms("DELETE", `/members/${ann.user}`)).status).toBe(204);
  else await deleteAccount(ann);
  expect(await sql(p, "SELECT address FROM address_invites")).toEqual([{ address: "someone@work.test" }]);
});

describe("a member whose own list couldn't be reached as they joined", () => {
  const listed = (who: Someone) => runInDurableObject(directory(who), (_, ctx) => ctx.storage.sql.exec<{ room: string }>("SELECT room FROM listed").toArray().map((r) => r.room));
  const unlisted = async (p: Project) => (await sql<{ id: string }>(p, "SELECT id FROM unlisted")).map((r) => r.id);
  /** A member `who` let in while their directory failed, with the room's next try due. */
  const joined = async () => {
    const p = await project();
    const ann = await person("ann");
    const { body } = await p.rooms("POST", "/invites", { role: "viewer", reusable: true });
    const proto = await runInDurableObject(directory(ann), (d) => Object.getPrototypeOf(d) as { noteProject(room: string): Promise<boolean> });
    const failing = vi.spyOn(proto, "noteProject").mockRejectedValue(new Error("storage"));
    const from = Date.now();
    expect((await call(ann, "POST", `/api/rooms/${p.room}/redeem`, { invite: body.secret })).body).toMatchObject({ admitted: true });
    expect(await listed(ann)).toEqual([]);
    const alarm = await runInDurableObject(p.stub, (_, ctx) => ctx.storage.getAlarm());
    expect(alarm).toBeGreaterThanOrEqual(from + RETRY_MS);
    expect(alarm).toBeLessThanOrEqual(Date.now() + RETRY_MS);
    const retry = async () => {
      await sql(p, "UPDATE unlisted SET due = 0");
      await runDurableObjectAlarm(p.stub);
    };
    return { p, ann, failing, retry };
  };

  it("is listed by a later try, so their account's deletion reaches the room", async () => {
    const { p, ann, failing, retry } = await joined();
    await retry();
    expect(await sql(p, "SELECT id FROM unlisted WHERE due > ?", Date.now())).toEqual([{ id: ann.user }]);
    failing.mockRestore();
    await retry();
    expect(await listed(ann)).toEqual([p.room]);
    expect(await unlisted(p)).toEqual([]);
    await deleteAccount(ann);
    expect(await held(p, ann)).toEqual([]);
  });

  it("is taken out by that try when they deleted their account first", async () => {
    const { p, ann, failing, retry } = await joined();
    failing.mockRestore();
    await deleteAccount(ann);
    expect(await held(p, ann)).not.toEqual([]);
    await retry();
    expect(await held(p, ann)).toEqual([]);
  });

  it("has their name scrubbed from the log when they are removed while that try is under way", async () => {
    const { p, ann, failing } = await joined();
    failing.mockRestore();
    const proto = await runInDurableObject(directory(ann), (d) => Object.getPrototypeOf(d) as Directory);
    const note = proto.noteProject;
    let answers = false;
    const noting = vi.spyOn(proto, "noteProject").mockImplementation(async function (this: Directory, room) {
      while (!answers) await new Promise((r) => setTimeout(r, 5));
      return note.call(this, room);
    });
    await sql(p, "UPDATE unlisted SET due = 0");
    const trying = runDurableObjectAlarm(p.stub);
    await vi.waitFor(() => expect(noting).toHaveBeenCalled());
    expect((await p.rooms("DELETE", `/members/${ann.user}`)).status).toBe(204);
    answers = true;
    await trying;
    expect(await unlisted(p)).toEqual([]);
    // Their list forgets a project they are out of; the note for the deletion stays.
    expect((await call(ann, "GET", "/api/projects")).body).toMatchObject({ projects: [] });
    await deleteAccount(ann);
    expect(await sql(p, "SELECT data FROM events WHERE kind = 'member' AND ref = ? AND json_extract(data, '$.name') IS NOT NULL", ann.user)).toEqual([]);
  });

  it("is tried again too when it is a connection that couldn't list them", async () => {
    const { p, ann } = await joined();
    // As a member let in before the room kept this.
    await sql(p, "DELETE FROM unlisted");
    await runInDurableObject(p.stub, (_, ctx) => ctx.storage.deleteAlarm());
    const s = await socket(p.room, ann, 0, false);
    await vi.waitFor(async () => expect(await unlisted(p)).toEqual([ann.user]));
    expect(await runInDurableObject(p.stub, (_, ctx) => ctx.storage.getAlarm())).toBeLessThanOrEqual(Date.now() + RETRY_MS);
    s.ws.close();
  });

  it.each(["before", "after"])("has their name scrubbed from the log when they are removed and delete their account %s the next try", async (when) => {
    const { p, ann, failing, retry } = await joined();
    const names = () => sql(p, "SELECT data FROM events WHERE kind = 'member' AND ref = ? AND json_extract(data, '$.name') IS NOT NULL", ann.user);
    expect((await p.rooms("DELETE", `/members/${ann.user}`)).status).toBe(204);
    expect(await names()).not.toEqual([]);
    failing.mockRestore();
    if (when === "before") await deleteAccount(ann);
    await retry();
    if (when === "after") {
      // Noted for the deletion alone, however often they list their projects.
      expect((await call(ann, "GET", "/api/projects")).body).toMatchObject({ projects: [] });
      expect(await listed(ann)).toEqual([]);
      await deleteAccount(ann);
    }
    expect(await names()).toEqual([]);
    expect(await unlisted(p)).toEqual([]);
  });

  /** Someone joining, whose directory answers only once `answer` is called. */
  const joining = async (moved = true) => {
    const p = await project({ moved });
    const ann = await person("ann");
    const { body } = await p.rooms("POST", "/invites", { role: "viewer", reusable: true });
    const proto = await runInDurableObject(directory(ann), (d) => Object.getPrototypeOf(d) as { noteProject(room: string): Promise<boolean> });
    let answers = false;
    const noting = vi.spyOn(proto, "noteProject").mockImplementation(async () => {
      while (!answers) await new Promise((r) => setTimeout(r, 5));
      return true;
    });
    const redeemed = call(ann, "POST", `/api/rooms/${p.room}/redeem`, { invite: body.secret });
    await vi.waitFor(() => expect(noting).toHaveBeenCalled());
    return { p, ann, redeemed, answer: () => { answers = true; } };
  };

  it("is tried again even when the room restarts before it is listed", async () => {
    const { p, ann, redeemed, answer } = await joining();
    // What a restart here would leave: the member to list, and the alarm that does it.
    expect(await unlisted(p)).toEqual([ann.user]);
    expect(await runInDurableObject(p.stub, (_, ctx) => ctx.storage.getAlarm())).toBeLessThanOrEqual(Date.now() + RETRY_MS);
    answer();
    expect((await redeemed).status).toBe(201);
    expect(await unlisted(p)).toEqual([]);
  });

  it("isn't logged as a failure when the project is deleted meanwhile", async () => {
    const logged = vi.spyOn(console, "error");
    const { p, redeemed, answer } = await joining(false);
    expect((await call(p.host, "DELETE", `/api/rooms/${p.room}`)).status).toBe(204);
    answer();
    expect((await redeemed).status).toBe(201);
    expect(logged).not.toHaveBeenCalled();
  });
});

it("a deleted member's other addresses are asked of the Clerk instance that knew them", async () => {
  const p = await team();
  const ann = await onTeam("ann");
  await p.join(ann, "viewer");
  await sql(p, "UPDATE people SET addresses = '[]', issuer = 'https://next.clerk.test' WHERE id = ?", ann.user);
  expect((await p.invite("ann@work.test")).status).toBe(201);
  await runInDurableObject(directory(ann), (_, ctx) => ctx.storage.put("account_deleted", true));
  const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    if (!String(input instanceof Request ? input.url : input).includes(`/v1/users/${ann.user}`)) return answer(input, init);
    if (new Headers(init?.headers).get("authorization") !== "Bearer sk_test_next_fake") return new Response(null, { status: 404 });
    return Response.json({ id: ann.user, first_name: "Ann", primary_email_address_id: "w", email_addresses: [{ id: "w", email_address: "ann@work.test", verification: { status: "verified", strategy: "email_code" } }] });
  });
  await runInDurableObject(p.stub, async (room) => {
    const it = room as unknown as { env: typeof env; listFor(user: string): Promise<boolean> };
    const was = it.env;
    it.env = { ...was, CLERK_ALT_ISSUER: "https://next.clerk.test", CLERK_ALT_AUDIENCE: "yoke-next", CLERK_ALT_SECRET_KEY: "sk_test_next_fake", CLERK_ALT_JWT_KEY: "unused" } as typeof env;
    expect(await it.listFor(ann.user)).toBe(false);
    it.env = was;
  });
  expect(await sql(p, "SELECT address FROM address_invites")).toEqual([]);
});

it("two asks at once are each told whether their own was taken", async () => {
  const p = await team();
  const ann = await onTeam("ann");
  await stands(p, ann);
  const proto = await runInDurableObject(directory(ann), (d) => Object.getPrototypeOf(d) as { noteAsked(room: string): Promise<boolean> });
  const real = proto.noteAsked;
  let fail = false;
  let notes = 0;
  vi.spyOn(proto, "noteAsked").mockImplementation(async function (this: unknown, room: string) {
    if (++notes > 1) return real.call(this as never, room);
    while (!fail) await new Promise((r) => setTimeout(r, 5));
    throw new Error("storage");
  });
  const first = ask(p, ann);
  await vi.waitFor(() => expect(notes).toBe(1));
  const second = ask(p, ann);
  await new Promise((r) => setTimeout(r, 100));
  fail = true;
  expect((await first).status).toBe(503);
  // Taken on its own: a new request, noted.
  expect((await second).status).toBe(201);
  expect((await stands(p, ann)).body).toEqual({ status: "requested" });
  await deleteAccount(ann);
  expect(await held(p, ann)).toEqual([]);
});

it("asking again for a request nothing notes yet isn't taken either, and keeps the request", async () => {
  const p = await team();
  const ann = await onTeam("ann");
  expect((await ask(p, ann)).status).toBe(201);
  const proto = await runInDurableObject(directory(ann), (d) => Object.getPrototypeOf(d) as { noteAsked(room: string): Promise<boolean> });
  vi.spyOn(proto, "noteAsked").mockRejectedValueOnce(new Error("storage"));
  expect((await ask(p, ann)).status).toBe(503);
  expect((await stands(p, ann)).body).toEqual({ status: "requested" });
  expect((await ask(p, ann)).status).toBe(200);
});

describe("the answers a room holds in memory", () => {
  type Held = { passing: Map<string, { person: { name: string }; asked: string | undefined; checked: number }> };
  const answers = <T>(p: Project, read: (m: Held["passing"]) => T) => runInDurableObject(p.stub, (room) => read((room as unknown as Held).passing));

  it("are of 200 people at most, the oldest going first", async () => {
    const p = await team();
    const ann = await onTeam("ann");
    await answers(p, (m) => { for (let i = 0; i < 200; i++) m.set(`user_old${i}`, { person: { name: "x" }, asked: undefined, checked: Date.now() }); });
    expect((await stands(p, ann)).status).toBe(200);
    expect(await answers(p, (m) => [m.size, m.has("user_old0"), m.has("user_old1"), m.has(ann.user)])).toEqual([200, false, true, true]);
  });

  it("are used only for the Clerk instance that gave them", async () => {
    const p = await team();
    const ann = await onTeam("ann");
    expect((await stands(p, ann)).status).toBe(200);
    await answers(p, (m) => { m.get(ann.user)!.asked = "https://another.clerk.test"; });
    const before = clerk.asked;
    expect((await stands(p, ann)).status).toBe(200);
    expect(clerk.asked - before).toBe(LOOKUP);
  });

  it("go with the person's account", async () => {
    const p = await team();
    const ann = await onTeam("ann");
    expect((await ask(p, ann)).status).toBe(201);
    expect(await answers(p, (m) => m.has(ann.user))).toBe(true);
    await deleteAccount(ann);
    expect(await answers(p, (m) => m.has(ann.user))).toBe(false);
  });
});

it("a note made after an earlier one was dropped isn't taken for it", async () => {
  const ann = await person("ann");
  await runInDurableObject(directory(ann), async (d: Directory) => {
    await d.noteAsked("r");
    const [old] = await d.notedRooms();
    await d.clearedRoom("r", old.at, old.left);
    await new Promise((r) => setTimeout(r, 5));
    await d.noteAsked("r");
    await d.clearedRoom("r", old.at, old.left);
    expect((await d.notedRooms()).map((r) => r.room)).toEqual(["r"]);
  });
});

describe("while a deploy still has the Worker from before running", () => {
  /** What that Worker does with the directory before it deletes the Clerk user. */
  const olderDeletion = async (who: Someone) => {
    const d = directory(who);
    for (const room of await d.joinedRooms()) {
      await env.ROOMS.get(env.ROOMS.idFromName(room)).forgetJoined(who.user);
      await d.forgetProject(room);
    }
    await d.markDeleted();
  };

  it("its deletion takes them out of each room, and drops their request to join", async () => {
    const [p, q] = [await team(), await team()];
    const ann = await onTeam("ann");
    await p.join(ann, "viewer");
    expect((await ask(q, ann)).status).toBe(201);
    await olderDeletion(ann);
    expect(await held(p, ann)).toEqual([]);
    expect(await kept(q, ann)).toEqual([]);
    expect(await directory(ann).accountDeleted()).toBe(true);
  });

  it("its deletion stops, marking nothing, when a room is noted meanwhile, and a retry finishes", async () => {
    const p = await team();
    const ann = await onTeam("ann");
    const proto = await runInDurableObject(p.stub, (room) => Object.getPrototypeOf(room) as { forgetJoined(user: string): Promise<void> });
    const forget = proto.forgetJoined;
    expect((await ask(p, ann)).status).toBe(201);
    const q = await team();
    let again = 0;
    vi.spyOn(proto, "forgetJoined").mockImplementation(async function (this: unknown, user: string) {
      await forget.call(this as never, user);
      if (!again) again = (await ask(q, ann)).status;
    });
    await olderDeletion(ann).then(() => expect.fail("it went on to delete the Clerk user"), (e: Error) => expect(e.message).toContain("still hold something"));
    expect(again).toBe(201);
    expect(await directory(ann).accountDeleted()).toBe(false);
    await olderDeletion(ann);
    expect(await kept(q, ann)).toEqual([]);
  });

  it("a room on older code that doesn't know its own id notes nothing", async () => {
    const ann = await person("ann");
    expect(await directory(ann).noteProject(undefined)).toBe(true);
    expect(await directory(ann).notedRooms()).toEqual([]);
  });
});

it("an ask whose note throws is told so, and neither one waiting for it nor the next fails with it", async () => {
  const p = await team();
  const ann = await onTeam("ann");
  await stands(p, ann);
  let fail = false;
  let notes = 0;
  await runInDurableObject(p.stub, (room) => {
    const it = room as unknown as { noteAsked(user: string): Promise<boolean> };
    vi.spyOn(it, "noteAsked").mockImplementationOnce(async () => {
      notes++;
      while (!fail) await new Promise((r) => setTimeout(r, 5));
      throw new Error("storage");
    });
  });
  const first = ask(p, ann);
  await vi.waitFor(() => expect(notes).toBe(1));
  const waiting = stands(p, ann);
  await new Promise((r) => setTimeout(r, 100));
  fail = true;
  expect((await first).status).toBe(503);
  expect(await waiting).toEqual({ status: 200, body: { status: "none" } });
  expect((await ask(p, ann)).status).toBe(201);
});

describe("a request to join whose room restarts while it is noted", () => {
  /** Ann's request is written, and the room goes away before her directory answers. */
  const cutShort = async () => {
    const p = await shared(await project());
    const ann = await onTeam("ann");
    await runInDurableObject(p.stub, (room, ctx) => {
      void ctx.storage.deleteAlarm();
      vi.spyOn(room as unknown as { noteAsked(user: string): Promise<boolean> }, "noteAsked").mockImplementationOnce(() => new Promise(() => {}));
    });
    void ask(p, ann).catch(() => {});
    await vi.waitFor(async () => expect(await kept(p, ann)).toEqual(["join_requests"]));
    return { p, ann };
  };
  const restart = (p: Project) => runInDurableObject(p.stub, (room) => void (room as unknown as { noting: Map<string, unknown> }).noting.clear());

  it("still runs out", async () => {
    const { p, ann } = await cutShort();
    await sql(p, "UPDATE join_requests SET created = 0");
    expect(await runDurableObjectAlarm(p.stub), "an alarm is set").toBe(true);
    expect(await kept(p, ann)).toEqual([]);
  });

  it("goes with their account, and still runs out, once they ask again", async () => {
    const { p, ann } = await cutShort();
    await restart(p);
    await runInDurableObject(p.stub, (_, ctx) => ctx.storage.deleteAlarm());
    expect((await ask(p, ann)).status).toBe(200);
    expect(await runInDurableObject(p.stub, (_, ctx) => ctx.storage.getAlarm())).not.toBeNull();
    await deleteAccount(ann);
    expect(await kept(p, ann)).toEqual([]);
  });
});

it("a request to join is run out by the room itself, with nothing else to wake it", async () => {
  const p = await shared(await project());
  const ann = await onTeam("ann");
  await runInDurableObject(p.stub, (_, ctx) => ctx.storage.deleteAlarm());
  expect((await ask(p, ann)).status).toBe(201);
  await sql(p, "UPDATE join_requests SET created = 0");
  expect(await runDurableObjectAlarm(p.stub)).toBe(true);
  expect(await kept(p, ann)).toEqual([]);
});

describe("an account email Clerk never verified", () => {
  /** Ann's account email is `mine@`, unverified, beside a verified one when `also`; an invite waits for each. */
  const setUp = async (also: boolean, join: boolean) => {
    const p = await shared(await project());
    const ann = await onTeam("ann");
    const mine = `mine-${ann.user}@example.com`.toLowerCase(), proven = `proven-${ann.user}@example.com`.toLowerCase();
    const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      if (!String(input instanceof Request ? input.url : input).endsWith(`/v1/users/${ann.user}`) || init?.method === "DELETE") return answer(input, init);
      return Response.json({ id: ann.user, first_name: "Ann", primary_email_address_id: "m", ...(banned.has(ann.user) && { banned: true }), email_addresses: [
        { id: "m", email_address: mine, verification: { status: "unverified", strategy: "email_code" } },
        ...(also ? [{ id: "p", email_address: proven, verification: { status: "verified", strategy: "email_code" } }] : []),
      ] });
    });
    if (join) await p.join(ann, "viewer");
    else expect((await ask(p, ann)).status).toBe(201);
    for (const address of [mine, proven]) expect((await p.invite(address)).status).toBe(201);
    return { p, ann, mine, proven, waiting: async () => (await sql<{ address: string }>(p, "SELECT address FROM address_invites ORDER BY address")).map((r) => r.address) };
  };

  it.each([
    ["who asked to join", true, false], ["who joined", true, true],
    ["who asked to join, with no verified address", false, false], ["who joined, with no verified address", false, true],
  ])("ends no invite when the account of someone %s is deleted", async (_, also, join) => {
    const { p, ann, mine, proven, waiting } = await setUp(also, join);
    await deleteAccount(ann);
    expect(await waiting()).toEqual(also ? [mine] : [mine, proven]);
    expect(await sql(p, "SELECT id FROM people WHERE id = ?", ann.user)).toEqual([]);
  });

  it.each(["banned", "gone"])("is told apart from a verified one for someone Clerk calls %s", async (how) => {
    const { p, ann, mine, proven, waiting } = await setUp(true, true);
    await sql(p, "UPDATE people SET addresses = '[]' WHERE id = ?", ann.user);
    if (how === "banned") banned.add(ann.user);
    else {
      // Deleted there, so the account email the room kept is all that says who they were.
      const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
      vi.mocked(globalThis.fetch).mockImplementation(async (input, init) =>
        String(input instanceof Request ? input.url : input).endsWith(`/v1/users/${ann.user}`) ? Response.json({}, { status: 404 }) : answer(input, init));
    }
    await p.stub.forgetJoined(ann.user);
    expect(await waiting()).toEqual([how === "banned" ? mine : proven]);
  });

  it.each([["leave", true], ["remove", true], ["leave", false], ["remove", false]])("ends no invite when they go by %s (another one verified: %s)", async (how, also) => {
    const { p, ann, mine, proven, waiting } = await setUp(also, true);
    expect((how === "leave" ? await p.api(ann, "POST", "/leave") : await p.api(p.host, "DELETE", `/members/${ann.user}`)).status).toBe(204);
    expect(await waiting()).toEqual(also ? [mine] : [mine, proven]);
  });

  it.each(["leave", "remove"])("ends its invite when they go by %s and the room never learned which are verified", async (how) => {
    const { p, ann, proven, waiting } = await setUp(false, true);
    // As an older relay, or Clerk's team list, leaves it.
    await sql(p, "UPDATE people SET addresses = '[]' WHERE id = ?", ann.user);
    expect((how === "leave" ? await p.api(ann, "POST", "/leave") : await p.api(p.host, "DELETE", `/members/${ann.user}`)).status).toBe(204);
    expect(await waiting()).toEqual([proven]);
  });

  it("ends no invite when Clerk no longer knows them but had said none is verified", async () => {
    const { p, ann, mine, proven, waiting } = await setUp(false, true);
    const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) =>
      String(input instanceof Request ? input.url : input).endsWith(`/v1/users/${ann.user}`) ? Response.json({}, { status: 404 }) : answer(input, init));
    await p.stub.forgetJoined(ann.user);
    expect(await waiting()).toEqual([mine, proven]);
  });

  it("ends the invite at one they verified after the room last asked, when their account is deleted", async () => {
    const { ann, mine, waiting } = await setUp(false, true);
    const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) =>
      String(input instanceof Request ? input.url : input).endsWith(`/v1/users/${ann.user}`) && init?.method !== "DELETE"
        ? Response.json({ id: ann.user, first_name: "Ann", primary_email_address_id: "m", email_addresses: [{ id: "m", email_address: mine, verification: { status: "verified", strategy: "email_code" } }] })
        : answer(input, init));
    await deleteAccount(ann);
    expect(await waiting()).not.toContain(mine);
  });
});

it("a deletion gives up, touching nothing more, when a room goes on noting itself", async () => {
  const p = await shared(await project());
  const ann = await onTeam("ann");
  expect((await ask(p, ann)).status).toBe(201);
  const proto = await runInDurableObject(directory(ann), (d) => Object.getPrototypeOf(d) as { tryMarkDeleted(): Promise<boolean> });
  let tries = 0;
  // Past the limit it would say yes, so a deletion without one ends too, and is told apart.
  const mark = vi.spyOn(proto, "tryMarkDeleted").mockImplementation(async () => ++tries > 5);
  expect(await call(ann, "DELETE", "/api/account")).toEqual({ status: 502, body: { error: "joined_projects_failed" } });
  expect(tries).toBe(5);
  mark.mockRestore();
  expect(await directory(ann).accountDeleted()).toBe(false);
  await deleteAccount(ann);
});

it("a room that doesn't know its id takes only its own", async () => {
  const [p, other] = [await shared(await project()), await project()];
  const ann = await onTeam("ann");
  await sql(p, "DELETE FROM meta WHERE k = 'room'");
  const read = (room: string) => p.stub.fetch(`https://room/shares/${SHARE}/join`, { headers: { "x-yoke-room": room, authorization: `Bearer ${ann.token}` } });
  const id = () => sql(p, "SELECT v FROM meta WHERE k = 'room'");
  expect((await read(other.room)).status).toBe(200);
  expect(await id()).toEqual([]);
  expect((await read(p.room)).status).toBe(200);
  expect(await id()).toEqual([{ v: p.room }]);
});
