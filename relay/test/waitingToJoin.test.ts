// Someone waiting for Admit is told whom they wait for and whether that person is here, and the
// creator's clients of the project's log hear at once that someone waits.
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockClerk, person, project, socket, type Msg, type Someone } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => { vi.restoreAllMocks(); });

const told = (c: { got: Msg[] }) => c.got.filter((m) => m.type === "waiting").map((m) => m.here);
const heard = (c: { got: Msg[] }, here: boolean[]) => vi.waitFor(() => expect(told(c)).toEqual(here), { timeout: 3000, interval: 10 });
/** The creator with a name people know them by. */
async function hosted() {
  const p = await project();
  await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE people SET name = 'Hana Ito' WHERE id = ?", p.host.user));
  return p;
}

for (const log of [false, true]) {
  it(`tells someone waiting ${log ? "on the project's log" : "in the room"} who was asked and whether they are here, as that changes`, async () => {
    const p = await hosted();
    const wim = await p.member("wim", "collaborator", false);
    const w = await socket(p.room, wim, undefined, log);
    expect(await w.until((m) => m.type === "waiting")).toEqual({ v: 1, type: "waiting", name: "Hana Ito", here: false });
    const h = await socket(p.room, p.host, undefined, log);
    await heard(w, [false, true]);
    // A second window of the creator's changes nothing, and neither does closing one of two.
    const second = await socket(p.room, p.host, undefined, false);
    await second.until((m) => m.type === "hello");
    h.ws.close(1000);
    await h.closed;
    expect(told(w)).toEqual([false, true]);
    second.ws.close(1000);
    await heard(w, [false, true, false]);
    // Let in, they hear no more of it.
    expect((await p.rooms("POST", `/members/${wim.user}/admit`)).status).toBe(204);
    await w.until((m) => m.type === "hello" && m.admitted);
    const back = await socket(p.room, p.host, undefined, false);
    await back.until((m) => m.type === "hello");
    expect(told(w)).toEqual([false, true, false]);
  });
}

it("says nothing more than the creator's name and whether they are here", async () => {
  const p = await hosted();
  const vic = await p.member("vic", "viewer");
  const wim = await p.member("wim", "collaborator", false);
  const v = await socket(p.room, vic, undefined, false);
  const h = await socket(p.room, p.host, undefined, false);
  await h.until((m) => m.type === "hello");
  const w = await socket(p.room, wim, undefined, false);
  expect(await w.until((m) => m.type === "waiting")).toEqual({ v: 1, type: "waiting", name: "Hana Ito", here: true });
  expect(JSON.stringify(w.got)).not.toMatch(/@|vic/);
  // Someone let in already isn't told of it.
  await v.until((m) => m.type === "hello");
  expect(told(v)).toEqual([]);
});

it("doesn't count the creator's phone, which can't let anyone in", async () => {
  const p = await hosted();
  const wim = await p.member("wim", "collaborator", false);
  const w = await socket(p.room, wim, undefined, false);
  await heard(w, [false]);
  const phone = await socket(p.room, p.host, undefined, false, "remote");
  await phone.until((m) => m.type === "hello");
  expect(told(w)).toEqual([false]);
});

it("tells only the creator's log clients that who is in the project changed", async () => {
  const p = await hosted();
  const olive: Someone = await p.member("olive", "owner");
  const [h, o] = [await socket(p.room, p.host), await socket(p.room, olive)];
  for (const c of [h, o]) await c.until((m) => m.type === "live");
  const people = (c: { got: Msg[] }) => c.got.filter((m) => m.type === "people").length;
  const wim = await person("wim");
  await p.join(wim, "viewer", false);
  await vi.waitFor(() => expect(people(h)).toBe(1), { timeout: 3000, interval: 10 });
  // Removed from another window before being let in.
  expect((await p.rooms("DELETE", `/members/${wim.user}`)).status).toBe(204);
  await vi.waitFor(() => expect(people(h)).toBe(2), { timeout: 3000, interval: 10 });
  expect(people(o)).toBe(0);
  expect(JSON.stringify([...h.got, ...o.got])).not.toContain(wim.user);
});

it("tells the creator alone who waits after a removal, until they are let in", async () => {
  const p = await hosted();
  const olive = await p.member("olive", "owner");
  const [wim, zoe] = [await person("wim"), await person("zoe")];
  await p.join(wim, "viewer", false);
  await p.join(zoe, "viewer", false);
  const marks = async (who: Someone) => {
    const { body } = await p.api(who, "GET", "/members");
    return body.members.filter((m: Msg) => [wim.user, zoe.user].includes(m.id)).map((m: Msg) => [m.id, m.returning]);
  };
  expect(await marks(p.host)).toEqual([[wim.user, undefined], [zoe.user, undefined]]);
  expect((await p.rooms("DELETE", `/members/${wim.user}`)).status).toBe(204);
  await p.join(wim, "viewer", false);
  expect(new Map(await marks(p.host))).toEqual(new Map([[wim.user, true], [zoe.user, undefined]]));
  expect(new Map(await marks(olive))).toEqual(new Map([[wim.user, undefined], [zoe.user, undefined]]));
  expect((await p.rooms("POST", `/members/${wim.user}/admit`)).status).toBe(204);
  expect(new Map(await marks(p.host))).toEqual(new Map([[wim.user, undefined], [zoe.user, undefined]]));
});
