import { SELF, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Directory } from "../src/mail";
import { ProjectLog } from "../src/projectLog";
import { Room } from "../src/room";
import { StreamView } from "../src/streamView";
import { BASE, call, clerk, joinTeam, mockClerk, named, person, project, socket, teams, type Msg } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => {
  vi.restoreAllMocks();
  named.clear();
});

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
  // A Team lead sees what a Viewer or Collaborator sees: no emails, nobody waiting.
  const lee = await p.member("lee", "lead");
  const led = await people(lee);
  expect(led.members.map((m: Msg) => m.role)).toEqual(["owner", "viewer", "owner", "lead"]);
  expect(JSON.stringify(led)).not.toMatch(/@|wim/);
});

it("never gives anyone an email address for a name, even someone Clerk has no name for", async () => {
  const p = await project();
  const vic = await p.member("vic", "viewer");
  const nora = await person("nora");
  named.set(nora.user, { first_name: null, last_name: null, username: null });
  // Someone who typed their address where Clerk asks for a name.
  const ed = await person("ed");
  named.set(ed.user, { first_name: "ed@example.org", last_name: null });
  for (const who of [nora, ed]) await p.join(who, "collaborator");
  // A name stored before the relay stopped falling back to the email, of someone Clerk still has no name for.
  const lee = await p.member("lee", "collaborator");
  named.set(lee.user, { first_name: null });
  await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE people SET name = email WHERE id = ?", lee.user));
  await p.join(lee, "viewer");
  const emailShaped = /[^\s@]+@[^\s@]+/;
  const names = (members: Msg[]) => Object.fromEntries(members.map((m) => [m.id, m.name]));
  for (const who of [vic, nora, p.host]) {
    const { members } = (await p.api(who, "GET", "/members")).body;
    expect(names(members)).toMatchObject({ [nora.user]: "", [ed.user]: "", [lee.user]: "" });
    expect(members.map((m: Msg) => m.name).join(" ")).not.toMatch(emailShaped);
  }
  expect(JSON.stringify((await p.api(vic, "GET", "/members")).body)).not.toMatch(emailShaped);
  const { events } = (await p.api(vic, "GET", "/events")).body;
  expect(events.filter((e: Msg) => e.kind === "member").map((e: Msg) => e.ref)).toEqual(expect.arrayContaining([vic.user, nora.user, ed.user, lee.user]));
  expect(JSON.stringify(events)).not.toMatch(emailShaped);
  // What the host's app reads, and passes on to everyone it shares the project with, names them
  // with a label: released apps leave someone with an empty name out of who can be Accountable.
  const labelled = { [nora.user]: "Someone with no name", [ed.user]: "Someone with no name", [lee.user]: "Someone with no name" };
  const { members } = (await p.rooms("GET", "/members")).body;
  expect(names(members)).toMatchObject(labelled);
  expect(members.find((m: Msg) => m.id === nora.user).email).toBe(`${nora.user}@example.com`);
  const host = await socket(p.room, p.host, 0, false);
  await host.until((m) => m.type === "member" && m.member === lee.user && m.role === "viewer");
  const told = host.got.filter((m) => m.type === "member" && m.name !== undefined);
  expect(told.map((m) => m.member)).toEqual(expect.arrayContaining([nora.user, ed.user, lee.user]));
  for (const m of told) expect(m.name, m.member).not.toMatch(emailShaped);
  const latest = Object.fromEntries(told.map((m) => [m.member, m.name]));
  expect(latest).toMatchObject(labelled);
  await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec(
    "INSERT INTO join_requests (id, name, email, photo, share, created) VALUES ('user_asker1', 'asker@example.com', 'asker@example.com', NULL, 's1', 1)",
  ));
  const { requests } = (await p.rooms("GET", "/join-requests")).body;
  expect(requests).toMatchObject([{ member: "user_asker1", name: "Someone with no name", email: "asker@example.com" }]);
});

it("tells the host's app the label for a stored email-shaped name when a profile is checked again", async () => {
  const p = await project();
  const lee = await p.member("lee", "collaborator");
  named.set(lee.user, { first_name: null });
  // Stored before the relay stopped using the email for a name, and due to be asked of Clerk again.
  await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE people SET name = email, checked = 0 WHERE id = ?", lee.user));
  const host = await socket(p.room, p.host, 0, false);
  await p.api(lee, "GET", "/members");
  // A recheck's frame names no invite; one from joining does.
  const told = await host.until((m) => m.type === "member" && m.member === lee.user && m.invite === undefined && m.left === undefined);
  expect(told).toMatchObject({ name: "Someone with no name", role: "collaborator" });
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

it("asks Clerk's team list each time someone comes in to an older team's room, however new its last answer", async () => {
  const p = await project({ team: true });
  const [ada, bea] = [await person("ada"), await person("bea")];
  for (const who of [ada, bea]) joinTeam("org_t", who);
  const { body: link } = await p.rooms("POST", "/invites", { role: "collaborator", reusable: true });
  const open = () => call(ada, "POST", `/api/rooms/${p.room}/redeem`, { invite: link.secret });
  const share = "5".repeat(32);
  await runInDurableObject(p.stub, (_, state) => void state.storage.sql.exec("INSERT INTO item_shares (id, visibility, sealed, level) VALUES (?, 'anyone', 'x', 'full')", share));
  const stands = (method: string) => call(bea, method, `/api/rooms/${p.room}/shares/${share}/join`, method === "POST" ? {} : undefined);
  expect((await open()).status).toBe(201);
  expect((await open()).status).toBe(201);
  expect(await stands("GET")).toEqual({ status: 200, body: { status: "none" } });
  teams.get("org_t")!.delete(ada.user);
  teams.get("org_t")!.delete(bea.user);
  for (let i = 0; i < 2; i++) expect(await open()).toEqual({ status: 403, body: { error: "not_member" } });
  expect((await p.api(ada, "GET", "/members")).body).toEqual({ error: "not_member" });
  // Reading where they stand changes nothing, so the last answer will do.
  expect((await stands("GET")).status).toBe(200);
  expect(await stands("POST")).toEqual({ status: 403, body: { error: "not_member" } });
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
  expect(await write).toEqual({ status: 404, body: { error: "project_erased" } });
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

it("says a log erased with its creator's account apart from one the caller isn't in and a deleted room", async () => {
  const erased = await project();
  const ada = await erased.member("ada");
  const outsider = await person("eve");
  const live = await project();
  expect(await live.api(outsider, "GET", "/events")).toEqual({ status: 403, body: { error: "not_member" } });
  await erased.stub.closeItemShares(erased.host.user);
  // Its creator's token may outlive the account; a member, an outsider and no sign-in at all hear the same.
  for (const who of [erased.host, ada, outsider, null]) {
    expect(await erased.api(who, "GET", "/events")).toEqual({ status: 404, body: { error: "project_erased" } });
  }
  expect(await live.api(outsider, "GET", "/events")).toEqual({ status: 403, body: { error: "not_member" } });
  expect((await live.rooms("DELETE", "?erase=project")).status).toBe(204);
  expect(await live.api(live.host, "GET", "/events")).toEqual({ status: 404, body: { error: "no_room" } });
});

it("names those taken out, as the log holds their names, until their account is deleted", async () => {
  const p = await project();
  const [vic, ada, bo] = [await p.member("vic", "viewer"), await p.member("ada"), await p.member("bo")];
  await p.member("wim", "collaborator", false);
  const former = async (who = vic) => (await p.api(who, "GET", "/members")).body.former;
  expect(await former()).toEqual([]);
  const { members } = (await p.api(vic, "GET", "/members")).body;
  const [adas, bos] = [ada, bo].map((x) => ({ id: x.user, name: members.find((m: Msg) => m.id === x.user).name }));
  for (const who of [ada, bo]) expect((await p.rooms("DELETE", `/members/${who.user}`)).status).toBe(204);
  // Nothing but the id and name: no email, for an Owner either.
  for (const who of [vic, p.host]) expect((await former(who)).sort((a: Msg, b: Msg) => a.name.localeCompare(b.name))).toEqual([adas, bos]);
  await p.stub.forgetJoined(ada.user);
  expect(await former()).toEqual([bos]);
  // Back in, they are a member again.
  await p.join(bo, "collaborator");
  expect(await former()).toEqual([]);
});

it("names someone taken out by the last name the log recorded for them", async () => {
  const p = await project();
  const [vic, ada] = [await p.member("vic", "viewer"), await p.member("ada")];
  await p.rooms("DELETE", `/members/${ada.user}`);
  named.set(ada.user, { first_name: "Adele", last_name: null });
  await p.join(ada, "viewer");
  await p.rooms("DELETE", `/members/${ada.user}`);
  expect((await p.api(vic, "GET", "/members")).body.former).toEqual([{ id: ada.user, name: "Adele" }]);
});

it("names someone taken out who was let in before the project moved here", async () => {
  const p = await project({ moved: false });
  const [vic, ada] = [await p.member("vic", "viewer"), await p.member("ada")];
  await p.move([]);
  const { members } = (await p.api(vic, "GET", "/members")).body;
  const { name } = members.find((m: Msg) => m.id === ada.user);
  expect(name).not.toBe("");
  expect((await p.rooms("DELETE", `/members/${ada.user}`)).status).toBe(204);
  expect((await p.api(vic, "GET", "/members")).body.former).toEqual([{ id: ada.user, name }]);
});

it("tells no one the name of someone whose account is deleted while they are a member", async () => {
  const p = await project();
  const [vic, ada] = [await p.member("vic", "viewer"), await p.member("ada")];
  const c = await socket(p.room, vic);
  await c.until((m) => m.type === "live");
  await p.stub.forgetJoined(ada.user);
  const gone = await c.until((m) => m.type === "event" && m.kind === "member" && m.ref === ada.user && m.data.role === null);
  expect(gone.data).toEqual({ role: null });
  expect((await p.api(vic, "GET", "/members")).body.former).toEqual([]);
});

it("gives no email address for the name of someone taken out, though an old event holds one", async () => {
  const p = await project();
  const [vic, ada] = [await p.member("vic", "viewer"), await p.member("ada")];
  await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE events SET data = json_set(data, '$.name', 'ada@example.com') WHERE kind = 'member' AND ref = ?", ada.user));
  await p.rooms("DELETE", `/members/${ada.user}`);
  expect((await p.api(vic, "GET", "/members")).body.former).toEqual([]);
});

it("keeps in the log each name someone redeems an invite under, at the role they already have", async () => {
  const p = await project();
  const lee = await person("lee");
  const names = async () => (await p.api(p.host, "GET", "/events")).body.events
    .filter((e: Msg) => e.kind === "member" && e.ref === lee.user).map((e: Msg) => [e.data.role, e.data.name]);
  const redeem = async (first_name: string) => {
    named.set(lee.user, { first_name });
    await p.join(lee, "collaborator");
  };
  await redeem("Lee Alder");
  await redeem("Lee Birch");
  // Neither name nor role moved: nothing new to keep.
  await redeem("Lee Birch");
  await redeem("Lee Cedar");
  expect(await names()).toEqual([["collaborator", "Lee Alder"], ["collaborator", "Lee Birch"], ["collaborator", "Lee Cedar"]]);
});

it("keeps no name of someone still waiting for Admit until they are let in", async () => {
  const p = await project();
  const lee = await person("lee");
  const names = async () => (await p.api(p.host, "GET", "/events")).body.events
    .filter((e: Msg) => e.kind === "member" && e.ref === lee.user).map((e: Msg) => [e.data.role, e.data.name]);
  named.set(lee.user, { first_name: "Lee Alder" });
  await p.join(lee, "collaborator", false);
  named.set(lee.user, { first_name: "Lee Birch" });
  await p.join(lee, "collaborator", false);
  expect(await names()).toEqual([]);
  expect((await p.rooms("POST", `/members/${lee.user}/admit`)).status).toBe(204);
  expect(await names()).toEqual([["collaborator", "Lee Birch"]]);
});

it("tells no one the new name of a member who waits for Admit again, until they are let in", async () => {
  const p = await project();
  const ada = await p.member("ada", "viewer");
  const lee = await person("lee");
  named.set(lee.user, { first_name: "Lee Alder" });
  await p.join(lee, "viewer");
  named.set(lee.user, { first_name: "Lee Birch" });
  await p.join(lee, "collaborator", false);
  expect((await p.api(lee, "GET", "/events")).status).toBe(403);
  const said = async () => (await p.api(ada, "GET", "/events")).body.events
    .filter((e: Msg) => e.kind === "member" && e.ref === lee.user).map((e: Msg) => e.data);
  expect(await said()).toEqual([{ role: "viewer", name: "Lee Alder" }, { role: null }]);
  expect((await p.rooms("POST", `/members/${lee.user}/admit`)).status).toBe(204);
  expect((await said()).at(-1)).toEqual({ role: "collaborator", name: "Lee Birch" });
});

it("keeps the names of those let in before the project moved here, so a stream hides one they change later", async () => {
  const p = await project({ moved: false });
  const lee = await person("lee");
  named.set(lee.user, { first_name: "Lee Alder" });
  await p.join(lee, "viewer");
  const wim = await person("wim");
  named.set(wim.user, { first_name: "Wim Cedar" });
  await p.join(wim, "viewer", false);
  const c = await socket(p.room, p.host);
  await c.until((m) => m.type === "live");
  await p.move([]);
  expect((await p.api(p.host, "POST", "/messages", { text: "Lee Alder ships today" })).status).toBe(201);
  named.set(lee.user, { first_name: "Robin Birch" });
  await p.join(lee, "viewer");
  const { events } = (await p.api(p.host, "GET", "/events")).body;
  // Not the one still waiting.
  expect(events.filter((e: Msg) => e.kind === "member").map((e: Msg) => [e.ref, e.data])).toEqual([
    [lee.user, { role: "viewer", name: "Lee Alder" }],
    [lee.user, { role: "viewer", name: "Robin Birch" }],
  ]);
  await c.until((m) => m.kind === "member" && m.data.name === "Robin Birch");
  expect(c.got.filter((m) => m.type === "event").map((m) => m.seq)).toEqual(events.map((e: Msg) => e.seq));
  const host = { id: p.host.user, name: "Hollis Quent" };
  const said = await runInDurableObject(p.stub, (_, state) =>
    new StreamView(new ProjectLog(state.storage, {}, () => host.id, () => {}), "s1")
      .messages({ level: "full", host, members: [host, { id: lee.user, name: "Robin Birch" }], project: "Launch" }, "general", Number.MAX_SAFE_INTEGER).messages.at(-1)!.data.text);
  expect(said).toBe("\uE000n12\uE001 ships today");
});

it("names those let in to a project an older relay moved here, once, so a stream hides a name they change later", async () => {
  const p = await project({ moved: false });
  const lee = await person("lee");
  named.set(lee.user, { first_name: "Lee Alder" });
  await p.join(lee, "viewer");
  const wim = await person("wim");
  named.set(wim.user, { first_name: "Wim Cedar" });
  await p.join(wim, "viewer", false);
  await p.move([]);
  expect((await p.api(p.host, "POST", "/messages", { text: "Lee Alder ships today" })).status).toBe(201);
  const c = await socket(p.room, p.host);
  await c.until((m) => m.type === "live");
  const said = async () => (await p.api(p.host, "GET", "/events")).body.events
    .filter((e: Msg) => e.kind === "member").map((e: Msg) => [e.ref, e.data]);
  const wake = () => runInDurableObject(p.stub, (_, state) => void new Room(state, env as never));
  // As the older relay left it: no one let in before the move is in the log.
  await runInDurableObject(p.stub, (_, state) => void state.storage.sql.exec("DELETE FROM events WHERE kind = 'member'"));
  await wake();
  // Not the one still waiting.
  expect(await said()).toEqual([[lee.user, { role: "viewer", name: "Lee Alder" }]]);
  // A client already up to date is told, too.
  await c.until((m) => m.kind === "member" && m.data.name === "Lee Alder");
  named.set(lee.user, { first_name: "Robin Birch" });
  await p.join(lee, "viewer");
  await wake();
  expect(await said()).toEqual([[lee.user, { role: "viewer", name: "Lee Alder" }], [lee.user, { role: "viewer", name: "Robin Birch" }]]);
  const host = { id: p.host.user, name: "Hollis Quent" };
  const shown = await runInDurableObject(p.stub, (_, state) =>
    new StreamView(new ProjectLog(state.storage, {}, () => host.id, () => {}), "s1")
      .messages({ level: "full", host, members: [host, { id: lee.user, name: "Robin Birch" }], project: "Launch" }, "general", Number.MAX_SAFE_INTEGER).messages.at(-1)!.data.text);
  expect(shown).toBe("\uE000n12\uE001 ships today");
});

it("wakes a project whose log was erased with its creator's account, and one still on a Mac, without naming anyone", async () => {
  const erased = await project();
  await erased.member("lee", "viewer");
  await runInDurableObject(erased.stub, (room) => room.closeItemShares(erased.host.user));
  const onMac = await project({ moved: false });
  await onMac.member("ada", "viewer");
  for (const p of [erased, onMac]) {
    const tables = await runInDurableObject(p.stub, (_, state) => {
      new Room(state, env as never);
      return state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'events'").toArray();
    });
    expect(tables).toEqual([]);
  }
});
