import { SELF, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Directory } from "../src/mail";
import { BASE, call, clerk, mockClerk, person, project, socket, type Msg } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => vi.restoreAllMocks());

it("lists who is in the project, with emails and who is waiting for Owners alone", async () => {
  const p = await project();
  const [vic, olive, wim] = [await p.member("vic", "viewer"), await p.member("olive", "owner"), await p.member("wim", "collaborator", false)];
  const c = await socket(p.room, vic);
  await c.until((m) => m.type === "live");
  const people = async (who: typeof vic) => (await p.api(who, "GET", "/members")).body;
  const seen = await people(vic);
  expect(seen.host).toBe(p.host.user);
  expect(seen.members.map((m: Msg) => [m.id, m.role, m.online])).toEqual([[p.host.user, "owner", false], [vic.user, "viewer", true], [olive.user, "owner", false]]);
  expect(JSON.stringify(seen)).not.toMatch(/@|wim/);
  for (const who of [p.host, olive]) {
    const { members } = await people(who);
    expect(members.map((m: Msg) => [m.id, m.admitted, m.email])).toEqual([p.host, vic, olive, wim].map((x) => [x.user, x !== wim, `${x.user}@example.com`]));
  }
  for (const who of [wim, await person("eve")]) expect((await p.api(who, "GET", "/members")).body).toEqual({ error: "not_member" });
});

it("tells the log's clients each time someone's place changes, once", async () => {
  const p = await project();
  const c = await socket(p.room, p.host);
  await c.until((m) => m.type === "live");
  const ada = await p.member("ada", "viewer", false);
  // Someone only waiting isn't anyone else's to know.
  expect(c.got.filter((m) => m.type === "event")).toEqual([]);
  const admit = () => p.rooms("POST", `/members/${ada.user}/admit`);
  await admit();
  await admit();
  await p.join(ada, "collaborator", false);
  await admit();
  await p.join(ada, "viewer", false);
  await p.rooms("DELETE", `/members/${ada.user}`);
  await c.until((m) => m.seq === 5 && m.type === "event");
  expect(c.got.filter((m) => m.type === "event").map((e) => [e.kind, e.ref, e.by, e.data.role])).toEqual(["viewer", null, "collaborator", "viewer", null].map((role) => ["member", ada.user, "server", role]));
});

it("tells them once about someone let in at once by a reusable link", async () => {
  const p = await project();
  const ada = await person("ada");
  const { body } = await p.rooms("POST", "/invites", { role: "collaborator", reusable: true });
  expect((await call(ada, "POST", `/api/rooms/${p.room}/redeem`, { invite: body.secret })).body.admitted).toBe(true);
  expect((await p.api(ada, "GET", "/events")).body.events).toMatchObject([{ kind: "member", ref: ada.user, data: { role: "collaborator" } }]);
});

it("doesn't tell anyone when the host removes someone who was only waiting", async () => {
  const p = await project();
  const wim = await p.member("wim", "collaborator", false);
  await p.rooms("DELETE", `/members/${wim.user}`);
  expect((await p.api(p.host, "GET", "/events")).body.events).toEqual([]);
});

it("doesn't make the log again for a write under way when the creator deletes their account", async () => {
  const p = await project();
  const ada = await p.member("ada");
  // The room asks Clerk about her again, and the deletion lands while it waits.
  await runInDurableObject(p.stub, (_, state) => void state.storage.sql.exec("UPDATE people SET checked = 0 WHERE id = ?", ada.user));
  let answer!: () => void;
  clerk.gate = new Promise((r) => (answer = r));
  const asked = clerk.asked;
  const write = p.api(ada, "POST", "/messages", { text: "between us" });
  await vi.waitFor(() => expect(clerk.asked).toBeGreaterThan(asked));
  await p.stub.closeItemShares(p.host.user);
  answer();
  expect(await write).toEqual({ status: 404, body: { error: "not_found" } });
  const tables = await runInDurableObject(p.stub, (_, state) =>
    state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name IN ('events', 'requests')").toArray());
  expect(tables).toEqual([]);
});

it("refuses a socket opened while the creator deletes their account", async () => {
  const p = await project();
  let answer!: () => void;
  const gate = new Promise<void>((r) => (answer = r));
  // The directory answers "not deleted", and the deletion lands before the room hears it.
  const asked = vi.spyOn(Directory.prototype, "accountDeleted").mockImplementationOnce(async () => {
    await gate;
    return false;
  });
  const opening = SELF.fetch(`${BASE}/api/projects/${p.room}/ws`, { headers: { upgrade: "websocket" } });
  await vi.waitFor(() => expect(asked).toHaveBeenCalled());
  await p.stub.closeItemShares(p.host.user);
  answer();
  const res = await opening;
  expect(res.status).toBe(404);
});

it("takes someone removed out of a log made before it had every table", async () => {
  const p = await project();
  const ada = await p.member("ada");
  const { id } = (await p.api(p.host, "POST", "/channels", { name: "Two", people: [ada.user] })).body;
  await runInDurableObject(p.stub, (room, ctx) => {
    ctx.storage.sql.exec("DROP TABLE requests");
    (room as unknown as { projectLog: unknown }).projectLog = undefined;
  });
  expect((await p.rooms("DELETE", `/members/${ada.user}`)).status).toBe(204);
  expect((await p.api(p.host, "GET", "/channels")).body.channels.find((c: { id: string }) => c.id === id).people).toEqual([]);
});
