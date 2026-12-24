// Someone who never joins a project: what its room learns about them on the way is not kept, or is
// deleted with their account. Mostly older teams' rooms, which ask Clerk's team list about every caller.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Directory } from "../src/mail";
import { JOIN_REQUESTS_MAX } from "../src/room";
import { call, clerk, gone, joinTeam, mockClerk, named, person, project, type Msg, type Someone } from "./projectFixture";

beforeEach(() => {
  mockClerk();
  // Deleting an account purges Memory first, at Sparkle.
  const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) =>
    new URL(input instanceof Request ? input.url : String(input)).origin === "https://sparkle.test" ? new Response(null, { status: 204 }) : answer(input, init));
});
afterEach(() => { vi.restoreAllMocks(); gone.clear(); named.clear(); });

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

/** Runs `request` and, once Clerk has been asked, does `meanwhile` before it answers. */
async function whileAsking<T>(request: () => Promise<T>, meanwhile: () => Promise<unknown>): Promise<T> {
  let open = () => {};
  clerk.gate = new Promise((done) => { open = done; });
  const before = clerk.asked;
  const waiting = request();
  await vi.waitFor(() => expect(clerk.asked).toBe(before + 1));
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
    const proto = await runInDurableObject(directory(ann), (d) => Object.getPrototypeOf(d) as { joinedRooms(): Promise<unknown[]> });
    const read = proto.joinedRooms;
    let asked = 0;
    vi.spyOn(proto, "joinedRooms").mockImplementation(async function (this: unknown) {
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
      const [read] = await d.joinedRooms();
      await note();
      await d.clearedRoom("r", read.at, read.left);
      const now = await d.joinedRooms();
      expect(now.map((r) => r.room)).toEqual(["r"]);
      await d.clearedRoom("r", now[0].at, now[0].left);
      expect(await d.joinedRooms()).toEqual([]);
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
  expect(clerk.asked - before).toBe(1);
  expect(await kept(p, ann)).toEqual([]);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 60_000 + 1);
  expect((await stands(p, ann)).status).toBe(200);
  expect(clerk.asked - before).toBe(2);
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
  expect(clerk.asked - before).toBe(1);
});
