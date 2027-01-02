// A project deleted while Clerk is asked about someone joining it: every way in answers as a deleted room does.
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addresses, call, clerk, joinTeam, mockClerk, person, project, type Msg, type Someone } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => { vi.restoreAllMocks(); addresses.clear(); });

type Project = Awaited<ReturnType<typeof project>>;
type Ask = () => Promise<{ status: number; body: Msg }>;

const link = (reusable: boolean) => async (p: Project, who: Someone): Promise<Ask> => {
  const { body } = await p.rooms("POST", "/invites", { role: "collaborator", ...(reusable && { reusable: true }) });
  return () => call(who, "POST", `/api/rooms/${p.room}/redeem`, { invite: body.secret });
};
/** Each way in: makes what lets `who` in, and gives the request that uses it. */
const ways: Record<string, (p: Project, who: Someone) => Promise<Ask>> = {
  "a single-use link": link(false),
  "a secret link": link(true),
  "an email invite": async (p, who) => {
    expect((await p.invite(`${who.user}@example.com`)).status).toBe(201);
    return () => p.api(who, "POST", "/join", {});
  },
  "a domain": async (p, who) => {
    expect((await p.api(p.host, "POST", "/domains", { domain: "ibm.com", role: "collaborator" })).status).toBe(201);
    addresses.set(who.user, [{ id: "work", email_address: "ada@ibm.com", verification: { status: "verified", strategy: "email_code" } }]);
    return () => p.api(who, "POST", "/join", { domain: "ibm.com" });
  },
};

type Room = { erase(): Promise<void> };
const erase = (p: Project) => runInDurableObject(p.stub, (room) => (room as unknown as Room).erase());
/** Deletes the project while Clerk's answer number `nth` to `ask` is held, then lets everything go. */
async function deletedDuring(p: Project, ask: Ask, nth: number) {
  const first = clerk.asked;
  let open = () => {};
  const hold = () => { clerk.gate = new Promise((done) => { open = done; }); };
  hold();
  const asking = ask();
  for (let n = 1; ; n++) {
    await vi.waitFor(() => expect(clerk.asked).toBe(first + n));
    if (n === nth) break;
    const release = open;
    hold();
    release();
  }
  await erase(p);
  open();
  clerk.gate = null;
  const answer = await asking;
  return { answer, asked: clerk.asked - first };
}
const tables = (p: Project) =>
  runInDurableObject(p.stub, (_, ctx) => ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name IN ('people', 'members')").toArray());
const NO_ROOM = { status: 404, body: { error: "no_room" } };
/** Makes `p` a project from before projects had members of their own: only its Clerk team gets in. */
async function older(p: Project, ...who: Someone[]) {
  await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'guest_scope'"));
  for (const one of who) joinTeam("org_t", one);
}

// Each wait on Clerk a join has, by project and way in.
describe.each([
  ["a project", "a single-use link", 1], ["a project", "a secret link", 1], ["a project", "an email invite", 1], ["a project", "a domain", 1],
  ["an older team's project", "a single-use link", 1],
  ["an older team's project", "a secret link", 1], ["an older team's project", "a secret link", 2],
  ["an older team's project", "an email invite", 1], ["an older team's project", "an email invite", 2],
  ["an older team's project", "a domain", 1], ["an older team's project", "a domain", 2],
] as const)("joining %s by %s", (kind, way, nth) => {
  it(`answers no_room when it is deleted during Clerk lookup ${nth}, asks no more and stores nothing`, async () => {
    const p = await project();
    const ada = await person("ada");
    const join = await ways[way](p, ada);
    if (kind !== "a project") await older(p, ada);
    expect(await deletedDuring(p, join, nth)).toEqual({ answer: NO_ROOM, asked: nth });
    expect(await tables(p)).toEqual([]);
  });
});

it.each([["an email invite", "ownerDeleted"], ["a domain", "ownerDeleted"], ["a secret link", "listFor"], ["an email invite", "listFor"]] as const)(
  "joining by %s answers no_room when the project is deleted during %s", async (way, wait) => {
    const p = await project();
    const ada = await person("ada");
    const join = await ways[way](p, ada);
    await runInDurableObject(p.stub, (it) => {
      const room = it as unknown as Room & Record<typeof wait, (member?: string) => Promise<unknown>>;
      const real = room[wait].bind(room) as (member?: string) => Promise<unknown>;
      let done = false;
      // Both ask another object, so the deletion can land before they answer. ownerDeleted is also
      // asked before Clerk is; the one after it is meant.
      (room as Record<string, unknown>)[wait] = async (member?: string) => {
        const answer = await real(member);
        if (!done && clerk.asked > before) { done = true; await room.erase(); }
        return answer;
      };
    });
    const before = clerk.asked;
    expect(await join()).toEqual(NO_ROOM);
    expect(await tables(p)).toEqual([]);
  });

it.each(["the note in their own list", "taking them out"])("answers no_room when a joiner deleted their account and the project is deleted during %s", async (wait) => {
  const p = await project();
  const ada = await person("ada");
  const join = await ways["a secret link"](p, ada);
  await runInDurableObject(p.stub, (it) => {
    const room = it as unknown as Room & { env: { DIRECTORY: DurableObjectNamespace }; forget(...a: unknown[]): Promise<void> };
    const { env } = room;
    const { DIRECTORY } = env;
    // What a directory answers once its person's account is deleted.
    const noteProject = async () => {
      room.env = env;
      if (wait === "the note in their own list") await room.erase();
      return false;
    };
    const get = (id: DurableObjectId) => new Proxy(DIRECTORY.get(id), { get: (real, k) => (k === "noteProject" ? noteProject : (...a: unknown[]) => (real as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[k](...a)) });
    room.env = { ...env, DIRECTORY: { idFromName: (name: string) => DIRECTORY.idFromName(name), get } as unknown as DurableObjectNamespace };
    const forget = room.forget.bind(room);
    room.forget = async (...a) => { await forget(...a); await room.erase(); };
  });
  expect(await join()).toEqual(NO_ROOM);
  expect(await tables(p)).toEqual([]);
});

/** Clerk is asked about everyone again, as once its last answer is old. */
const forget = (p: Project) => runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE people SET checked = 0"));

it.each([["their membership", 1], ["their address at the domain that let them in", 2]] as const)(
  "tells a member of an older team's project that it is gone when it is deleted while Clerk is asked about %s", async (_, nth) => {
    const p = await project();
    const ada = await person("ada");
    expect((await (await ways["a domain"](p, ada))()).status).toBe(201);
    await older(p, ada);
    await forget(p);
    expect(await deletedDuring(p, () => call(ada, "GET", `/api/rooms/${p.room}/members`), nth)).toEqual({ answer: NO_ROOM, asked: nth });
    expect(await tables(p)).toEqual([]);
  });

it("answers a member saving a new name as a deleted project does", async () => {
  const p = await project();
  const ada = await p.member("ada", "collaborator");
  expect(await deletedDuring(p, () => call(ada, "POST", `/api/rooms/${p.room}/profile-changed`), 1)).toEqual({ answer: NO_ROOM, asked: 1 });
});

it("says a shared item is not found, not that its creator is no member, when the project is deleted meanwhile", async () => {
  const p = await project();
  const share = "5".repeat(32);
  await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("INSERT INTO item_shares (id, visibility, sealed, level) VALUES (?, 'members', 'x', 'full')", share));
  await forget(p);
  const revoke = () => p.rooms("DELETE", `/shares/${share}`);
  expect(await deletedDuring(p, revoke, 1)).toEqual({ answer: { status: 404, body: { error: "not_found" } }, asked: 1 });
});
