import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { addresses, call, gone, mockClerk, person, project, type Msg, type Someone } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => { vi.restoreAllMocks(); addresses.clear(); gone.clear(); });

type Project = Awaited<ReturnType<typeof project>>;
const AGAIN = { status: 409, body: expect.objectContaining({ error: "joined_again" }) };

/** Both routes a leave takes. */
const routes = {
  "the room's": (p: Project, who: Someone, body?: Msg) => call(who, "POST", `/api/rooms/${p.room}/leave`, body),
  "the project's": (p: Project, who: Someone, body?: Msg) => p.api(who, "POST", "/leave", body),
};
const link = async (p: Project, reusable: boolean) =>
  (await p.rooms("POST", "/invites", { role: "collaborator", reusable })).body.secret as string;
const redeem = async (p: Project, who: Someone, invite: string) => {
  const answer = await call(who, "POST", `/api/rooms/${p.room}/redeem`, { invite });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  expect(answer.body.membership).toMatch(/^[0-9a-f]{32}$/);
  return answer.body.membership as string;
};
const accept = async (p: Project, who: Someone) => {
  expect((await p.invite(`${who.user}@example.com`)).status).toBe(201);
  const answer = await p.api(who, "POST", "/join");
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  expect(answer.body.membership).toMatch(/^[0-9a-f]{32}$/);
  return answer.body.membership as string;
};
const isIn = async (p: Project, who: Someone) => (await p.api(who, "GET", "/events")).status === 200;

it('a reopened waiting project lists only its caller own membership and keeps a join made during token renewal', async () => {
  const p = await project({ moved: false });
  const [ada, bo] = [await person('ada'), await person('bo')];
  const first = await redeem(p, ada, await link(p, false));
  const his = await redeem(p, bo, await link(p, false));
  await p.move([]);
  expect((await p.api(ada, 'GET', '/members')).status).toBe(403);
  const listed = async (who: Someone) => (await call(who, 'GET', '/api/projects')).body.projects.find((r: Msg) => r.project === p.room);
  const reopened = await listed(ada);
  expect(reopened).toMatchObject({ admitted: false, membership: first });
  expect((await listed(bo)).membership).toBe(his);
  expect((await listed(p.host)).membership).toBeUndefined();
  // Leave captured the reopened list before its sign-in wait; another device joined meanwhile.
  const newer = await redeem(p, ada, await link(p, false));
  expect(await routes["the room's"](p, ada, { membership: reopened.membership })).toEqual({ status: 409, body: { error: 'joined_again', membership: newer } });
  const refreshed = await listed(ada);
  expect(refreshed.membership).toBe(newer);
  expect((await routes["the room's"](p, ada, { membership: refreshed.membership })).status).toBe(204);
  expect((await listed(bo)).membership).toBe(his);
});

it('a waiting caller can refresh its own join from a refused leave, then leave on a second press', async () => {
  const p = await project({ moved: false });
  const ada = await person('ada');
  const first = await redeem(p, ada, await link(p, false));
  const again = await redeem(p, ada, await link(p, false));
  expect((await p.api(ada, 'GET', '/members')).status).toBe(403);
  const refused = await routes["the room's"](p, ada, { membership: first });
  expect(refused).toEqual({ status: 409, body: { error: 'joined_again', membership: again } });
  expect((await routes["the room's"](p, ada, { membership: refused.body.membership })).status).toBe(204);
});

it('an explicit empty join names only an older membership with no id', async () => {
  const p = await project();
  const ada = await person('ada');
  await accept(p, ada); await olderRelayJoin(p, ada);
  expect((await p.api(ada, 'GET', '/members')).body).not.toHaveProperty('membership');
  expect((await routes["the project's"](p, ada, { membership: '' })).status).toBe(204);
  const again = await accept(p, ada);
  expect(await routes["the project's"](p, ada, { membership: '' })).toEqual({ status: 409, body: { error: 'joined_again', membership: again } });
});
/** Someone already in joins again on a relay from before joins had ids: that relay's own statement. */
const olderRelayJoin = (p: Project, who: Someone) => runInDurableObject(p.stub, (_, state) => {
  state.storage.sql.exec(
    "INSERT INTO members (id, created, role, invite, domain, came) VALUES (?1, ?2, ?3, ?4, ?6, ?7) ON CONFLICT (id) DO UPDATE SET role = ?3, invite = ?4, domain = ?6, admitted = CASE WHEN ?5 THEN 0 ELSE admitted END",
    who.user, Date.now(), "collaborator", "a".repeat(16), 0, null, "reusable",
  );
});

for (const [name, leave] of Object.entries(routes)) {
  it(`${name} refusal returns only the signed-in caller's current join`, async () => {
    const p = await project();
    const [ada, bo] = [await person("ada"), await person("bo")];
    const [hers, his] = [await accept(p, ada), await accept(p, bo)];
    expect(await leave(p, ada, { membership: his })).toEqual({ status: 409, body: { error: "joined_again", membership: hers } });
    expect(await isIn(p, bo)).toBe(true);
    await olderRelayJoin(p, ada);
    expect(await leave(p, ada, { membership: hers })).toEqual({ status: 409, body: { error: "joined_again", membership: null } });
  });

  it(`${name} leave that names an older join leaves the newer one alone, and ends the one it names`, async () => {
    const p = await project();
    const ada = await person("ada");
    const secret = await link(p, true);
    const first = await redeem(p, ada, secret);
    // Joined again elsewhere before the leave arrived: by an emailed invite, then by the same link.
    const second = await accept(p, ada);
    expect(await leave(p, ada, { membership: first })).toEqual(AGAIN);
    const third = await redeem(p, ada, secret);
    expect(new Set([first, second, third]).size).toBe(3);
    expect(await leave(p, ada, { membership: second })).toEqual(AGAIN);
    expect(await isIn(p, ada)).toBe(true);
    expect((await leave(p, ada, { membership: third })).status).toBe(204);
    expect(await isIn(p, ada)).toBe(false);
  });

  it(`${name} leave spares a join made after an earlier leave went through`, async () => {
    const p = await project();
    const ada = await person("ada");
    const first = await accept(p, ada);
    expect((await leave(p, ada, { membership: first })).status).toBe(204);
    await accept(p, ada);
    expect(await leave(p, ada, { membership: first })).toEqual(AGAIN);
    expect(await isIn(p, ada)).toBe(true);
  });

  it(`${name} leave spares a join a relay from before joins had ids took, after a rollback and forward again`, async () => {
    const p = await project();
    const [ada, bo] = [await person("ada"), await person("bo")];
    const [first, his] = [await redeem(p, ada, await link(p, true)), await accept(p, bo)];
    await olderRelayJoin(p, ada);
    await runInDurableObject(p.stub, (room) => (room as unknown as { upgrade(): void }).upgrade());
    expect((await p.api(ada, "GET", "/members")).body).not.toHaveProperty("membership");
    expect(await leave(p, ada, { membership: first })).toEqual(AGAIN);
    expect(await isIn(p, ada)).toBe(true);
    // Bo didn't join again, so his is still the join he is in.
    expect((await leave(p, bo, { membership: his })).status).toBe(204);
    // She can still leave, and a join from here on has an id.
    const again = await accept(p, ada);
    expect((await leave(p, ada, { membership: again })).status).toBe(204);
  });

  it(`${name} leave that names no join ends whichever there is`, async () => {
    const p = await project();
    for (const body of [undefined, {}]) {
      const ada = await person("ada");
      await accept(p, ada);
      expect((await leave(p, ada, body)).status).toBe(204);
      expect(await isIn(p, ada)).toBe(false);
    }
  });

  it(`${name} leave refuses a name that isn't text, and changes nothing`, async () => {
    const p = await project();
    const ada = await person("ada");
    await accept(p, ada);
    for (const membership of [null, 7, ["x"], {}]) expect(await leave(p, ada, { membership })).toEqual({ status: 400, body: { error: "bad_membership" } });
    expect(await isIn(p, ada)).toBe(true);
  });
}

it("spares a newer join still waiting for Admit", async () => {
  const p = await project();
  const ada = await person("ada");
  const first = await redeem(p, ada, await link(p, false));
  const second = await redeem(p, ada, await link(p, false));
  const waiting = async () => (await p.rooms("GET", "/members")).body.members.some((m: Msg) => m.id === ada.user);
  expect(await routes["the room's"](p, ada, { membership: first })).toEqual(AGAIN);
  expect(await waiting()).toBe(true);
  expect((await routes["the room's"](p, ada, { membership: second })).status).toBe(204);
  expect(await waiting()).toBe(false);
});

it("spares someone already in who joined again through the project's domain", async () => {
  const p = await project();
  const ada = await person("ada");
  addresses.set(ada.user, [{ id: "work", email_address: "ada@ibm.com", verification: { status: "verified", strategy: "email_code" } }]);
  expect((await p.api(p.host, "POST", "/domains", { domain: "ibm.com", role: "viewer" })).status).toBe(201);
  const join = async () => (await p.api(ada, "POST", "/join", { domain: "ibm.com" })).body;
  const first = await join(), again = await join();
  expect(again).toMatchObject({ already: true, role: "viewer", admitted: true });
  expect(await routes["the project's"](p, ada, { membership: first.membership })).toEqual(AGAIN);
  expect((await routes["the project's"](p, ada, { membership: again.membership })).status).toBe(204);
});

it("tells each person their own join, and no one else's", async () => {
  const p = await project();
  const [ada, bo] = [await person("ada"), await person("bo")];
  const [hers, his] = [await accept(p, ada), await accept(p, bo)];
  const seen = async (who: Someone) => (await p.api(who, "GET", "/members")).body;
  expect((await seen(ada)).membership).toBe(hers);
  expect((await seen(bo)).membership).toBe(his);
  expect(await seen(p.host)).not.toHaveProperty("membership");
  expect(JSON.stringify([await seen(ada), await seen(p.host), (await p.rooms("GET", "/members")).body])).not.toContain(his);
});

it("works in a room made before joins had ids", async () => {
  const p = await project();
  const [ada, bo] = [await person("ada"), await person("bo")];
  for (const who of [ada, bo]) await accept(p, who);
  await runInDurableObject(p.stub, (room, state) => {
    state.storage.sql.exec("DROP TRIGGER membership_per_join");
    state.storage.sql.exec("ALTER TABLE members DROP COLUMN membership");
    (room as unknown as { upgrade(): void }).upgrade();
  });
  expect((await p.api(ada, "GET", "/members")).body).not.toHaveProperty("membership");
  expect((await p.api(ada, "POST", "/leave")).status).toBe(204);
  const before = await accept(p, bo);
  await olderRelayJoin(p, bo);
  expect(await routes["the project's"](p, bo, { membership: before })).toEqual(AGAIN);
  const again = await accept(p, bo);
  expect((await p.api(bo, "POST", "/leave", { membership: again })).status).toBe(204);
});
