import { SELF, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BASE, addresses, call, clerk, gone, joinTeam, mockClerk, named, person, project, requestId, socket, type Msg, type Someone } from "./projectFixture";
import { inviteAddress } from "../src/clerk";
import { INVITE_KEEP_MS } from "../src/room";
import { Directory } from "../src/mail";
import worker, { type Env } from "../src/index";

beforeEach(mockClerk);
afterEach(() => { vi.restoreAllMocks(); addresses.clear(); gone.clear(); named.clear(); });

const mail = (who: Someone) => `${who.user}@example.com`;
const list = async (who: Someone) => (await call(who, "GET", "/api/projects")).body;
const also = (who: Someone, email_address: string, status: string | null) =>
  addresses.set(who.user, [{ id: "more", email_address, verification: status === null ? null : { status } }]);

it("lets someone with only an email identity in: invited, listed, joined, working", async () => {
  const p = await project();
  await p.api(p.host, "PATCH", "/name", { name: "Garden" });
  const ada = await person("ada");
  expect(await list(ada)).toEqual({ projects: [], invites: [] });
  expect(await p.invite(`  ${mail(ada).toUpperCase()} `)).toMatchObject({ status: 201, body: { email: mail(ada), role: "collaborator", emailed: false } });
  expect(await list(ada)).toEqual({ projects: [], invites: [{ project: p.room, name: "Garden", role: "collaborator", host: p.host.user.slice(5) }] });
  // An invite alone shows nothing of the project.
  expect((await p.api(ada, "GET", "/tasks")).status).toBe(403);
  expect((await p.api(ada, "POST", "/join")).body).toMatchObject({ member: ada.user, role: "collaborator", admitted: true });
  expect(await list(ada)).toEqual({ projects: [{ project: p.room, name: "Garden", role: "collaborator", admitted: true, membership: expect.stringMatching(/^[0-9a-f]{32}$/), host: p.host.user.slice(5) }], invites: [] });
  expect((await p.api(ada, "POST", "/messages", { text: "hello" })).status).toBe(201);
  expect((await p.api(ada, "POST", "/tasks", { title: "Plant" })).status).toBe(201);
  expect((await p.api(p.host, "GET", "/invites")).body).toEqual({ invites: [] });
});

it("takes only an address Clerk verified as the caller's", async () => {
  const p = await project();
  await p.invite("ada@work.example");
  const [eve, ada] = [await person("eve"), await person("ada")];
  for (const status of ["unverified", "failed", "expired", null]) {
    also(eve, "ada@work.example", status);
    expect((await p.api(eve, "POST", "/join")).body, String(status)).toEqual({ error: "not_invited" });
    expect((await list(eve)).invites, String(status)).toEqual([]);
  }
  // The body never names who is asking.
  expect((await p.api(eve, "POST", "/join", { email: "ada@work.example", user: ada.user })).status).toBe(403);
  // A second address of theirs counts as well as the primary one.
  also(ada, "Ada@Work.Example", "verified");
  expect((await list(ada)).invites).toHaveLength(1);
  expect((await p.api(ada, "POST", "/join")).status).toBe(201);
  // Once only: someone else who has the address now can't use it again.
  also(eve, "ada@work.example", "verified");
  expect((await p.api(eve, "POST", "/join")).status).toBe(403);
});

it("never takes a lookalike for the address", () => {
  // The Kelvin sign lowercases to a plain k.
  expect("mar\u212a@example.com".toLowerCase()).toBe("mark@example.com");
  for (const bad of ["mar\u212a@example.com", "a\u0131@example.com", "a b@example.com", "nobody", "a@b", "", null, 7]) expect(inviteAddress(bad)).toBeNull();
  expect(inviteAddress(" Mark@Example.com ")).toBe("mark@example.com");
});

it("keeps inviting, admitting and removing the creator's alone", async () => {
  const p = await project();
  const [olive, ada] = [await p.member("olive", "owner"), await p.member("ada")];
  const { body: { id } } = await p.invite("new@example.com");
  for (const who of [olive, ada]) {
    for (const [method, path] of [["GET", "/invites"], ["POST", "/invites"], ["DELETE", `/invites/${id}`], ["DELETE", `/members/${ada.user}`], ["POST", `/members/${ada.user}/admit`]]) {
      expect(await p.api(who, method, path, method === "GET" ? undefined : { email: "x@example.com" }), `${method} ${path}`).toEqual({ status: 403, body: { error: "host_only" } });
    }
  }
  const eve = await person("eve");
  expect((await p.api(eve, "GET", "/invites")).body).toEqual({ error: "not_member" });
  expect((await p.api(p.host, "GET", "/invites")).body.invites).toMatchObject([{ id, email: "new@example.com" }]);
});

it("refuses an invite that was withdrawn, or ran out, even while Clerk is being asked", async () => {
  const p = await project();
  const ada = await person("ada");
  const { body: { id } } = await p.invite(mail(ada));
  let open = () => {};
  const asked = clerk.asked;
  clerk.gate = new Promise((r) => (open = r));
  const joining = p.api(ada, "POST", "/join");
  await vi.waitFor(() => expect(clerk.asked).toBeGreaterThan(asked));
  await runInDurableObject(p.stub, (_, state) => void state.storage.sql.exec("DELETE FROM address_invites WHERE id = ?", id));
  open();
  clerk.gate = null;
  expect((await joining).body).toEqual({ error: "not_invited" });

  await p.invite(mail(ada));
  await runInDurableObject(p.stub, (_, state) => void state.storage.sql.exec("UPDATE address_invites SET created = ?", Date.now() - INVITE_KEEP_MS - 1));
  expect((await p.api(ada, "POST", "/join")).status).toBe(403);
  expect((await list(ada)).invites).toEqual([]);
});

it("makes someone the host removed wait for Admit, whatever invite they hold", async () => {
  const p = await project();
  const ada = await person("ada");
  await p.invite(mail(ada));
  await p.api(ada, "POST", "/join");
  expect((await p.api(p.host, "DELETE", `/members/${ada.user}`)).status).toBe(204);
  await p.invite(mail(ada), "owner");
  expect((await list(ada)).projects).toEqual([]);
  expect((await p.api(ada, "POST", "/join")).body).toMatchObject({ admitted: false });
  expect((await p.api(ada, "GET", "/tasks")).body).toEqual({ error: "not_member" });
  expect((await list(ada)).projects).toMatchObject([{ admitted: false }]);
  expect((await p.api(p.host, "POST", `/members/${ada.user}/admit`)).status).toBe(204);
  expect((await p.api(ada, "GET", "/tasks")).status).toBe(200);
});

it("changes a member's role by a new invite, in their open connection too", async () => {
  const p = await project();
  const ada = await p.member("ada", "viewer");
  const c = await socket(p.room, ada);
  await c.until((m) => m.type === "live");
  await p.invite(mail(ada), "collaborator");
  expect((await p.api(ada, "POST", "/join")).body).toMatchObject({ role: "collaborator", admitted: true });
  await c.until((m) => m.type === "hello" && m.role === "collaborator");
  expect((await p.api(ada, "POST", "/messages", { text: "hi" })).status).toBe(201);
});

it("lists a project still on a Mac by the name its creator's app gave it, which only the creator sets", async () => {
  const unmoved = await project({ moved: false });
  const ada = await unmoved.member("ada", "collaborator");
  expect((await unmoved.api(ada, "PATCH", "/name", { name: "Not hers" })).body).toEqual({ error: "owner_only" });
  expect((await unmoved.api(unmoved.host, "PATCH", "/name", { name: "Launch plan" })).status).toBe(200);
  expect((await list(unmoved.host)).projects).toEqual([{ project: unmoved.room, name: "Launch plan", role: "owner", admitted: true, host: unmoved.host.user.slice(5), onServer: false }]);
  expect((await list(ada)).projects).toEqual([{ project: unmoved.room, name: "Launch plan", role: "collaborator", admitted: true, membership: expect.stringMatching(/^[0-9a-f]{32}$/), host: unmoved.host.user.slice(5), onServer: false }]);
});

it("doesn't count a Mac-kept project's name as something deleting its creator's account erases", async () => {
  const unmoved = await project({ moved: false });
  await unmoved.member("ada", "collaborator");
  expect((await unmoved.api(unmoved.host, "PATCH", "/name", { name: "Launch plan" })).status).toBe(200);
  expect(await unmoved.stub.erasedWith(unmoved.host.user, unmoved.room)).toBeNull();
});

it("forgets a project's name when its creator deletes their account", async () => {
  const unmoved = await project({ moved: false });
  expect((await unmoved.api(unmoved.host, "PATCH", "/name", { name: "Launch plan" })).status).toBe(200);
  await unmoved.stub.closeItemShares(unmoved.host.user);
  const kept = await runInDurableObject(unmoved.stub, (_, state) => state.storage.sql.exec("SELECT v FROM meta WHERE k = 'name'").toArray());
  expect(kept).toEqual([]);
});

it("forgets the name an account deleted before names were erased left behind, once a member lists their projects", async () => {
  const unmoved = await project({ moved: false });
  const ada = await unmoved.member("ada", "collaborator");
  expect((await unmoved.api(unmoved.host, "PATCH", "/name", { name: "Launch plan" })).status).toBe(200);
  await runInDurableObject(unmoved.stub, (_, state) => void state.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('shares_closed', '1')"));
  expect((await list(ada)).projects).toEqual([]);
  const kept = await runInDurableObject(unmoved.stub, (_, state) => state.storage.sql.exec("SELECT v FROM meta WHERE k = 'name'").toArray());
  expect(kept).toEqual([]);
});

it("lists what the creator made and each project someone is in, however they joined, and no others", async () => {
  const [p, other, unmoved] = [await project(), await project(), await project({ moved: false })];
  const ada = await p.member("ada", "viewer");
  await unmoved.join(ada, "viewer");
  const eve = await person("eve");
  expect((await list(p.host)).projects).toEqual([{ project: p.room, name: null, role: "owner", admitted: true, host: p.host.user.slice(5) }]);
  // A project still kept on its creator's Mac is listed too, saying it can't open here yet.
  expect((await list(unmoved.host)).projects).toEqual([{ project: unmoved.room, name: null, role: "owner", admitted: true, host: unmoved.host.user.slice(5), onServer: false }]);
  expect((await list(ada)).projects).toEqual([
    { project: p.room, name: null, role: "viewer", admitted: true, membership: expect.stringMatching(/^[0-9a-f]{32}$/), host: p.host.user.slice(5) },
    { project: unmoved.room, name: null, role: "viewer", admitted: true, membership: expect.stringMatching(/^[0-9a-f]{32}$/), host: unmoved.host.user.slice(5), onServer: false },
  ]);
  expect(await list(eve)).toEqual({ projects: [], invites: [] });
  // A line left in someone's directory lets them see nothing: the room answers.
  await env.DIRECTORY.get(env.DIRECTORY.idFromName(eve.user)).noteProject(other.room);
  expect(await list(eve)).toEqual({ projects: [], invites: [] });
  expect(await env.DIRECTORY.get(env.DIRECTORY.idFromName(eve.user)).notedProjects()).toEqual([]);
  expect((await call(null, "GET", "/api/projects")).status).toBe(401);
});

for (const shareReplies of [true, undefined]) {
  it(`lists a room still on a Mac once its creator's app connected (shareReplies: ${shareReplies}), never one kept for shared links alone`, async () => {
    const [links, used] = [await project({ moved: false }), await project({ moved: false })];
    expect((await list(links.host)).projects).toEqual([]);
    const res = await SELF.fetch(`${BASE}/api/rooms/${used.room}/ws`, { headers: { upgrade: "websocket" } });
    const ws = res.webSocket!;
    ws.accept();
    const got: Msg[] = [];
    ws.addEventListener("message", (e) => void got.push(JSON.parse(e.data as string)));
    ws.send(JSON.stringify({ type: "auth", token: used.host.token, ...(shareReplies && { shareReplies }) }));
    await vi.waitFor(() => { if (!got.some((m) => m.type === "hello")) throw new Error("no hello yet"); }, { timeout: 3000, interval: 10 });
    expect((await list(used.host)).projects).toEqual([{ project: used.room, name: null, role: "owner", admitted: true, host: used.host.user.slice(5), onServer: false }]);
    ws.close();
  });
}

it("lists a project still on a Mac to someone waiting for Admit, as waiting", async () => {
  const unmoved = await project({ moved: false });
  const ada = await person("ada");
  await unmoved.join(ada, "collaborator", false);
  expect((await list(ada)).projects).toEqual([{ project: unmoved.room, name: null, role: "collaborator", admitted: false, membership: expect.stringMatching(/^[0-9a-f]{32}$/), host: unmoved.host.user.slice(5), onServer: false }]);
});

it("never names the host by an email address in anyone's list", async () => {
  const p = await project();
  const vic = await p.member("vic", "viewer");
  const ada = await person("ada");
  expect((await p.invite(mail(ada))).status).toBe(201);
  // A name stored before the relay stopped falling back to the email.
  await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE people SET name = email WHERE id = ?", p.host.user));
  expect((await list(vic)).projects).toMatchObject([{ project: p.room, host: "" }]);
  expect((await list(ada)).invites).toMatchObject([{ project: p.room, host: "" }]);
  for (const who of [vic, ada]) expect(JSON.stringify(await list(who))).not.toContain(mail(p.host));
});

it("keeps a member's device chain through a leave, and ends it at a removal", async () => {
  const p = await project();
  const row = (who: Someone) => ({ member: who.user, device: `dev${"0".repeat(19)}`, statement: "T".repeat(300), signature: "G".repeat(86), signer: "S".repeat(22), revoked: null });
  const count = () => runInDurableObject(p.stub, (_, state) =>
    [state.storage.sql.exec("SELECT count(*) AS c FROM device_chain").one().c, state.storage.sql.exec("SELECT count(*) AS c FROM chain_revocations").one().c]);
  const ada = await p.member("ada"), bo = await p.member("bo");
  for (const who of [ada, bo]) {
    expect((await p.rooms("PUT", "/chain", { rows: [row(who)] })).status).toBe(204);
    expect((await call(who, "PUT", `/api/rooms/${p.room}/chain`, { rows: [{ ...row(who), revoked: "R".repeat(200) }] })).status).toBe(204);
  }
  expect(await count()).toEqual([2, 2]);
  // A leave keeps Ada's chain and what waits on it (K7); a Remove ends Bo's.
  expect((await p.api(ada, "POST", "/leave")).status).toBe(204);
  expect(await count()).toEqual([2, 2]);
  expect((await p.rooms("DELETE", `/members/${bo.user}`)).status).toBe(204);
  expect(await count()).toEqual([1, 1]);
  // While she is away the host confirms her revocation, and writes nothing else for her.
  expect((await p.rooms("PUT", "/chain", { rows: [{ ...row(ada), statement: "U".repeat(300) }] })).status).toBe(409);
  expect((await p.rooms("PUT", "/chain", { rows: [{ ...row(ada), device: `dev${"1".repeat(19)}`, revoked: "R".repeat(200) }] })).status).toBe(409);
  expect((await p.rooms("PUT", "/chain", { rows: [{ ...row(ada), revoked: "R".repeat(200) }] })).status).toBe(204);
  // Back in, Ada finds her chain; a Remove after a leave ends it too.
  await p.join(ada, "collaborator");
  expect((await call(ada, "GET", `/api/rooms/${p.room}/chain`)).body.rows.map((r: Msg) => [r.revoked, r.pending])).toEqual([["R".repeat(200), []]]);
  expect((await p.api(ada, "POST", "/leave")).status).toBe(204);
  await p.rooms("DELETE", `/members/${ada.user}`);
  expect(await count()).toEqual([0, 0]);
});

it("deleting an account takes the person out of a project whose creator deleted theirs first, once their list has dropped it", async () => {
  const p = await project();
  const ada = await p.member("ada"), bo = await p.member("bo");
  const held = (table: string) => runInDurableObject(p.stub, (_, state) =>
    state.storage.sql.exec<{ id: string }>(`SELECT id FROM ${table} WHERE id IN (?, ?) ORDER BY id`, ada.user, bo.user).toArray().map((r) => r.id));
  const remove = async (who: Someone, erases: string[]) => (await worker.fetch(new Request(`${BASE}/api/account`, {
    method: "DELETE", headers: { authorization: `Bearer ${who.token}`, "content-type": "application/json" }, body: JSON.stringify({ erases }),
  }), { ...env, SPARKLE_PARTNER_KEY: undefined } as Env)).status;
  expect(await remove(p.host, [p.room])).toBe(204);
  expect((await list(ada)).projects).toEqual([]);
  expect((await list(ada)).projects, "nor the next time").toEqual([]);
  expect([await held("members"), await held("people")]).toEqual([[ada.user, bo.user], [ada.user, bo.user]]);
  expect(await remove(ada, [])).toBe(204);
  expect([await held("members"), await held("people")]).toEqual([[bo.user], [bo.user]]);
});

it("deleting an account ends the device chain kept in a room the person left, once their list has dropped it", async () => {
  const p = await project();
  const row = (who: Someone) => ({ member: who.user, device: `dev${"0".repeat(19)}`, statement: "T".repeat(300), signature: "G".repeat(86), signer: "S".repeat(22), revoked: null });
  const held = (table: string) => runInDurableObject(p.stub, (_, state) =>
    state.storage.sql.exec<{ member: string }>(`SELECT member FROM ${table} ORDER BY member`).toArray().map((r) => r.member));
  const directory = (who: Someone) => env.DIRECTORY.get(env.DIRECTORY.idFromName(who.user));
  const ada = await p.member("ada"), bo = await p.member("bo"), cy = await p.member("cy");
  for (const who of [ada, bo]) {
    expect((await p.rooms("PUT", "/chain", { rows: [row(who)] })).status).toBe(204);
    expect((await call(who, "PUT", `/api/rooms/${p.room}/chain`, { rows: [{ ...row(who), revoked: "R".repeat(200) }] })).status).toBe(204);
  }
  for (const who of [ada, cy]) {
    expect((await p.api(who, "POST", "/leave")).status).toBe(204);
    // As if they came in with no name: the log keeps none, so Ada's chain alone is left of them.
    await runInDurableObject(p.stub, (_, state) => void state.storage.sql.exec("UPDATE events SET data = json_remove(data, '$.name') WHERE kind = 'member' AND ref = ?", who.user));
    expect((await list(who)).projects).toEqual([]);
    expect(await directory(who).notedProjects(), "off the list, so it isn't asked again").toEqual([]);
  }
  expect(await held("device_chain")).toEqual([ada.user, bo.user]);
  expect(await directory(cy).joinedRooms(), "nothing of Cy's is left there to delete").toEqual([]);
  // Without a partner key: her Memory was never funded, so there is none to purge at Sparkle.
  const deleted = await worker.fetch(new Request(`${BASE}/api/account`, { method: "DELETE", headers: { authorization: `Bearer ${ada.token}` } }), { ...env, SPARKLE_PARTNER_KEY: undefined } as Env);
  expect(deleted.status).toBe(204);
  expect(await held("device_chain")).toEqual([bo.user]);
  expect(await held("chain_revocations")).toEqual([bo.user]);
  expect(await directory(ada).joinedRooms()).toEqual([]);
});

it.each(["left", "were removed from"])("deleting an account clears someone's name from the log of a project they %s, once their list has dropped it", async (how) => {
  const p = await project();
  const ada = await p.member("ada"), bo = await p.member("bo");
  const named = () => runInDurableObject(p.stub, (_, state) =>
    state.storage.sql.exec<{ ref: string }>("SELECT DISTINCT ref FROM events WHERE kind = 'member' AND json_extract(data, '$.name') IS NOT NULL").toArray().map((r) => r.ref).filter((id) => id === ada.user || id === bo.user).sort());
  for (const who of [ada, bo]) expect((how === "left" ? await p.api(who, "POST", "/leave") : await p.rooms("DELETE", `/members/${who.user}`)).status).toBe(204);
  for (const time of ["first", "second"]) expect((await list(ada)).projects, time).toEqual([]);
  expect(await named()).toEqual([ada.user, bo.user]);
  const gone = await worker.fetch(new Request(`${BASE}/api/account`, {
    method: "DELETE", headers: { authorization: `Bearer ${ada.token}`, "content-type": "application/json" }, body: JSON.stringify({ erases: [] }),
  }), { ...env, SPARKLE_PARTNER_KEY: undefined } as Env);
  expect(gone.status).toBe(204);
  expect(await named(), "nobody else's").toEqual([bo.user]);
});

it("lets a member leave, and the creator not", async () => {
  const p = await project();
  const ada = await p.member("ada");
  const c = await socket(p.room, ada);
  await c.until((m) => m.type === "live");
  expect((await p.api(p.host, "POST", "/leave")).body).toEqual({ error: "is_host" });
  expect((await p.api(ada, "POST", "/leave")).status).toBe(204);
  expect(await c.closed).toBe(4001);
  expect((await p.api(ada, "GET", "/events")).status).toBe(403);
  expect((await list(ada)).projects).toEqual([]);
  // Leaving isn't being removed: a new invite lets them straight in.
  await p.invite(mail(ada));
  expect((await p.api(ada, "POST", "/join")).body.admitted).toBe(true);
});

// The Mac app's Leave calls the room's route, wherever the project's tasks are kept.
it("ends the membership of someone let in who leaves a moved project from the Mac app", async () => {
  const p = await project();
  const [ada, bo] = [await p.member("ada"), await p.member("bo")];
  await p.invite(mail(ada));
  const c = await socket(p.room, ada);
  await c.until((m) => m.type === "live");
  const host = await socket(p.room, p.host, undefined, false);
  await host.until((m) => m.type === "hello");
  expect((await call(ada, "POST", `/api/rooms/${p.room}/leave`)).status).toBe(204);
  expect((await p.api(ada, "GET", "/events")).status).toBe(403);
  expect(await c.closed).toBe(4001);
  await host.until((m) => m.type === "member" && m.member === ada.user && m.left === true);
  expect(await list(ada)).toEqual({ projects: [], invites: [] });
  expect(JSON.stringify((await p.api(bo, "GET", "/members")).body.members)).not.toContain(ada.user);
  // Nothing of who they are stays with the room.
  expect(await runInDurableObject(p.stub, (_, state) => state.storage.sql.exec("SELECT count(*) AS c FROM people WHERE id = ?", ada.user).one().c)).toBe(0);
  // A second Leave, and the creator's, change nothing: the host hears only of Ada, then of Bo.
  for (const who of [ada, p.host, bo]) expect((await call(who, "POST", `/api/rooms/${p.room}/leave`)).status).toBe(204);
  await host.until((m) => m.type === "member" && m.member === bo.user && m.left === true);
  expect(host.got.filter((m) => m.left).map((m) => m.member)).toEqual([ada.user, bo.user]);
  expect((await p.api(p.host, "GET", "/tasks")).status).toBe(200);
});

it("still takes them out once the creator's account deletion erased the project", async () => {
  const p = await project();
  const ada = await p.member("ada");
  await p.stub.closeItemShares(p.host.user);
  expect((await call(ada, "POST", `/api/rooms/${p.room}/leave`)).status).toBe(204);
  const kept = await runInDurableObject(p.stub, (_, state) =>
    ["members", "people"].map((t) => state.storage.sql.exec(`SELECT count(*) AS c FROM ${t} WHERE id = ?`, ada.user).one().c));
  expect(kept).toEqual([0, 0]);
});

it("leaves someone let in on the list when they leave a project still on a Mac", async () => {
  const p = await project({ moved: false });
  const ada = await p.member("ada");
  expect((await call(ada, "POST", `/api/rooms/${p.room}/leave`)).status).toBe(204);
  expect((await p.rooms("GET", "/members")).body.members.map((m: Msg) => [m.id, m.admitted])).toEqual([[ada.user, true]]);
});

it("names the project, by an Owner, and refuses what it can't use", async () => {
  const p = await project();
  const [olive, ada, lee] = [await p.member("olive", "owner"), await p.member("ada"), await p.member("lee", "lead")];
  expect((await p.api(ada, "PATCH", "/name", { name: "Mine" })).body).toEqual({ error: "owner_only" });
  // A Team lead writes here as a Collaborator does: the Owner's routes stay the Owner's.
  expect((await p.api(lee, "PATCH", "/name", { name: "Mine" })).body).toEqual({ error: "owner_only" });
  expect((await p.api(lee, "POST", "/tasks", { title: "From a lead" })).status).toBe(201);
  expect((await p.api(olive, "PATCH", "/name", { name: " \n" })).body).toEqual({ error: "bad_name" });
  expect((await p.api(olive, "PATCH", "/name", { name: "Ours" })).status).toBe(200);
  expect((await p.api(ada, "GET", "/events")).body.events.filter((e: Msg) => e.kind === "project")).toMatchObject([{ by: olive.user, data: { name: "Ours" } }]);
  for (const [body, error] of [[{ email: "nope" }, "bad_email"], [{ email: "a@example.com", role: "king" }, "bad_role"]] as const) {
    expect((await p.api(p.host, "POST", "/invites", body)).body).toEqual({ error });
  }
  const sealed = await project({ moved: false });
  expect((await sealed.invite("a@example.com")).body).toEqual({ error: "tasks_not_here" });
});

it("emails the address, with nothing in it that lets anyone else in", async () => {
  const p = await project();
  await p.api(p.host, "PATCH", "/name", { name: "Garden" });
  const sent: Msg[] = [];
  const clerkFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input) !== "https://api.resend.com/emails") return clerkFetch(input, init);
    sent.push(JSON.parse(init!.body as string));
    return Response.json({ id: "x" });
  });
  const invite = (email: string) => SELF.fetch(`${BASE.replace("relay.test", "yoke.is")}/api/projects/${p.room}/invites`, {
    method: "POST", headers: { authorization: `Bearer ${p.host.token}` }, body: JSON.stringify({ id: requestId(), email }),
  });
  expect(await (await invite("ada@example.com")).json()).toMatchObject({ emailed: true });
  expect(sent).toMatchObject([{ to: ["ada@example.com"], reply_to: mail(p.host), subject: `${p.host.user.slice(5)} invited you to Garden on Yoke` }]);
  expect(sent[0].text).toContain("Sign up or log in with ada@example.com to join, in any browser:\nhttps://app.yoke.is\n");
  // Past the room's hourly limit the invite still stands, and the answer says no email went.
  for (let i = 0; i < 9; i++) await invite(`a${i}@example.com`);
  expect(await (await invite("late@example.com")).json()).toMatchObject({ email: "late@example.com", emailed: false });
  expect(sent).toHaveLength(10);
});

it("ends every invite to someone when they join, so none can raise them later", async () => {
  const p = await project();
  const ada = await person("ada");
  also(ada, "ada@home.example", "verified");
  await p.invite("ada@home.example", "owner");
  await p.invite(mail(ada), "viewer");
  expect((await p.api(ada, "POST", "/join")).body).toMatchObject({ role: "viewer", admitted: true });
  expect((await p.api(ada, "POST", "/join")).body).toEqual({ error: "not_invited" });
  expect((await p.api(p.host, "GET", "/invites")).body).toEqual({ invites: [] });
});

it("ends the invites to someone who comes in another way, so the creator doesn't see them still invited", async () => {
  const p = await project();
  expect((await p.api(p.host, "POST", "/domains", { domain: "ibm.com", role: "viewer" })).status).toBe(201);
  const [ada, bo, cy, eli] = [await person("ada"), await person("bo"), await person("cy"), await person("eli")];
  addresses.set(cy.user, [{ id: "more", email_address: "cy@ibm.com", verification: { status: "verified", strategy: "email_code" } }]);
  for (const who of [ada, bo, eli]) await p.invite(mail(who), "owner");
  await p.invite("cy@ibm.com", "owner");
  const noted = async (address: string) => (await env.DIRECTORY.get(env.DIRECTORY.idFromName(`email:${address}`)).notedProjects()).map((r) => r.room);
  const waiting = async () => (await p.api(p.host, "GET", "/invites")).body.invites.map((i: { email: string }) => i.email).sort();
  const reusable = (await p.rooms("POST", "/invites", { role: "viewer", reusable: true })).body;
  expect((await call(ada, "POST", `/api/rooms/${p.room}/redeem`, { invite: reusable.secret })).status).toBe(201);
  expect((await p.api(cy, "POST", "/join", { domain: "ibm.com" })).status).toBe(201);
  // A single-use link lets them wait for Admit: until then the invite to their address still lets them in.
  for (const who of [bo, eli]) {
    const single = (await p.rooms("POST", "/invites", { role: "viewer" })).body;
    expect((await call(who, "POST", `/api/rooms/${p.room}/redeem`, { invite: single.secret })).body).toMatchObject({ admitted: false });
  }
  expect(await waiting()).toEqual([mail(bo), mail(eli)].sort());
  // Nor is the project still noted under the address as one it was invited to (read before any
  // list of theirs, which would settle the note itself).
  for (const address of [mail(ada), "cy@ibm.com"]) expect(await noted(address), address).toEqual([]);
  expect(await noted(mail(bo))).toEqual([p.room]);
  // The creator's Admit, from the web app or the Mac app, ends it as well.
  expect((await p.api(p.host, "POST", `/members/${bo.user}/admit`)).status).toBe(204);
  expect((await p.rooms("POST", `/members/${eli.user}/admit`)).status).toBe(204);
  expect(await waiting()).toEqual([]);
  for (const who of [bo, eli]) expect(await noted(mail(who)), who.user).toEqual([]);
  for (const who of [ada, bo, cy, eli]) expect((await list(who)).invites, who.user).toEqual([]);
  // The invite that would have raised them is gone: each keeps the role they came in at.
  for (const who of [ada, cy]) expect((await p.api(who, "POST", "/join")).body, who.user).toEqual({ error: "not_invited" });
});

it("ends the invites to every address Clerk verified of someone who comes in another way, one that can't take an invite too", async () => {
  const p = await project();
  expect((await p.api(p.host, "POST", "/domains", { domain: "ibm.com", role: "viewer" })).status).toBe(201);
  const waiting = async () => (await p.api(p.host, "GET", "/invites")).body.invites.map((i: { email: string }) => i.email).sort();
  const link = async (who: Someone, reusable: boolean) => {
    const { secret } = (await p.rooms("POST", "/invites", { role: "viewer", ...(reusable && { reusable }) })).body;
    return call(who, "POST", `/api/rooms/${p.room}/redeem`, { invite: secret });
  };
  const ways: [string, (who: Someone) => Promise<{ body: Msg }>][] = [
    ["ada", (who) => link(who, true)],
    ["bo", (who) => p.api(who, "POST", "/join", { domain: "ibm.com" })],
    ["cy", async (who) => {
      expect((await link(who, false)).body).toMatchObject({ admitted: false });
      // Not in yet, so the creator still sees the invite.
      expect(await waiting()).toEqual(["cy@unproved.example", "cy@work.example"]);
      return p.api(p.host, "POST", `/members/${who.user}/admit`);
    }],
  ];
  for (const [name, comeIn] of ways) {
    const who = await person(name);
    addresses.set(who.user, [
      { id: "ibm", email_address: `${name}@ibm.com`, verification: { status: "verified", strategy: "email_code" } },
      { id: "work", email_address: `${name}@work.example`, verification: { status: "verified", strategy: "oauth_microsoft" } },
      { id: "unproved", email_address: `${name}@unproved.example`, verification: { status: "unverified", strategy: "email_code" } },
    ]);
    await p.invite(`${name}@work.example`, "owner");
    await p.invite(`${name}@unproved.example`, "owner");
    expect((await p.api(who, "POST", "/join")).body, name).toEqual({ error: "not_invited" });
    await comeIn(who);
    expect((await list(who)).projects, name).toMatchObject([{ role: "viewer", admitted: true }]);
    // One Clerk hasn't verified is still for whoever proves it is theirs.
    expect(await waiting(), name).toEqual([`${name}@unproved.example`]);
    await p.api(p.host, "DELETE", `/invites/${(await p.api(p.host, "GET", "/invites")).body.invites[0].id}`);
    expect(await waiting(), name).toEqual([]);
  }
});

it("still lets someone waiting for Admit after a single-use link take the invite to their address", async () => {
  const p = await project();
  const ada = await person("ada");
  await p.invite(mail(ada), "owner");
  const single = (await p.rooms("POST", "/invites", { role: "viewer" })).body;
  expect((await call(ada, "POST", `/api/rooms/${p.room}/redeem`, { invite: single.secret })).body).toMatchObject({ role: "viewer", admitted: false });
  expect((await p.api(ada, "POST", "/join")).body).toMatchObject({ role: "owner", admitted: true });
  expect((await p.api(p.host, "GET", "/invites")).body).toEqual({ invites: [] });
});

it("ends the invite to someone who joins a team's project by a link, as Clerk reads their addresses", async () => {
  const host = await person("host");
  joinTeam("org_t", host);
  const { status, body: { room } } = await call(host, "POST", "/api/rooms", { org: "org_t" });
  expect(status).toBe(201);
  const api = (method: string, path: string, body?: Msg) => call(host, method, `/api/projects/${room}${path}`, body && { id: requestId(), ...body });
  const held = (await api("POST", "/import", { tasks: [], first: true })).body;
  expect((await api("POST", "/import/finish", held)).status).toBe(200);
  const ada = await person("ada");
  joinTeam("org_t", ada);
  expect((await api("POST", "/invites", { email: mail(ada), role: "owner" })).status).toBe(201);
  const reusable = (await call(host, "POST", `/api/rooms/${room}/invites`, { role: "viewer", reusable: true })).body;
  expect((await call(ada, "POST", `/api/rooms/${room}/redeem`, { invite: reusable.secret })).body).toMatchObject({ role: "viewer", admitted: true });
  expect((await api("GET", "/invites")).body).toEqual({ invites: [] });
  // One the team's list has no name for is looked up for their username first. An invite to an
  // address that couldn't let them in ends as well.
  const una = await person("una");
  named.set(una.user, { username: "una" });
  joinTeam("org_t", una);
  addresses.set(una.user, [{ id: "work", email_address: "una@work.example", verification: { status: "verified", strategy: "oauth_microsoft" } }]);
  expect((await api("POST", "/invites", { email: "una@work.example", role: "owner" })).status).toBe(201);
  expect((await call(una, "POST", `/api/rooms/${room}/redeem`, { invite: reusable.secret, asks_name: true })).body).toMatchObject({ name: "una", admitted: true });
  expect((await api("GET", "/invites")).body).toEqual({ invites: [] });
});

it("keeps an invite sent again to someone removed while their join was finishing", async () => {
  const p = await project();
  expect((await p.api(p.host, "POST", "/domains", { domain: "ibm.com", role: "viewer" })).status).toBe(201);
  const reusable = (await p.rooms("POST", "/invites", { role: "viewer", reusable: true })).body;
  const ways: [string, (who: Someone) => Promise<{ status: number }>][] = [
    ["ada", (who) => call(who, "POST", `/api/rooms/${p.room}/redeem`, { invite: reusable.secret })],
    ["bo", (who) => p.api(who, "POST", "/join", { domain: "ibm.com" })],
  ];
  for (const [name, comeIn] of ways) {
    const who = await person(name);
    addresses.set(who.user, [{ id: "ibm", email_address: `${name}@ibm.com`, verification: { status: "verified", strategy: "email_code" } }]);
    await p.invite(mail(who), "viewer");
    // The join waits for the project to be noted in their list. The creator acts in that moment.
    const noting = vi.spyOn(Directory.prototype, "noteProject").mockImplementationOnce(async () => {
      expect((await p.api(p.host, "DELETE", `/members/${who.user}`)).status).toBe(204);
      expect((await p.invite(mail(who), "owner")).status).toBe(201);
      return true;
    });
    expect((await comeIn(who)).status, name).toBe(201);
    expect(noting, name).toHaveBeenCalled();
    noting.mockRestore();
    expect((await p.api(p.host, "GET", "/invites")).body.invites, name).toMatchObject([{ email: mail(who), role: "owner" }]);
    expect((await env.DIRECTORY.get(env.DIRECTORY.idFromName(`email:${mail(who)}`)).notedProjects()).map((r) => r.room), name).toEqual([p.room]);
    // It is theirs to take, and waits for Admit, as any invite does after a removal.
    expect((await p.api(who, "POST", "/join")).body, name).toMatchObject({ role: "owner", admitted: false });
  }
});

it("leaves an invite that changes the role of someone already in, and one Clerk couldn't be asked about", async () => {
  const p = await project();
  const ada = await person("ada");
  const reusable = (await p.rooms("POST", "/invites", { role: "viewer", reusable: true })).body;
  expect((await call(ada, "POST", `/api/rooms/${p.room}/redeem`, { invite: reusable.secret })).status).toBe(201);
  await p.invite(mail(ada), "owner");
  // Opening the link again, or an Admit pressed again, doesn't take it from them.
  expect((await call(ada, "POST", `/api/rooms/${p.room}/redeem`, { invite: reusable.secret })).status).toBe(201);
  expect((await p.api(p.host, "POST", `/members/${ada.user}/admit`)).status).toBe(204);
  expect((await p.api(p.host, "GET", "/invites")).body.invites.map((i: { email: string }) => i.email)).toEqual([mail(ada)]);
  expect((await p.api(ada, "POST", "/join")).body).toMatchObject({ role: "owner", admitted: true });
  // Admitted while Clerk can't answer: they are in, and the invite to their address waits.
  const bo = await person("bo");
  await p.invite(mail(bo), "owner");
  const single = (await p.rooms("POST", "/invites", { role: "viewer" })).body;
  expect((await call(bo, "POST", `/api/rooms/${p.room}/redeem`, { invite: single.secret })).status).toBe(201);
  clerk.answers = 0;
  expect((await p.api(p.host, "POST", `/members/${bo.user}/admit`)).status).toBe(204);
  clerk.answers = Infinity;
  expect((await p.api(p.host, "GET", "/invites")).body.invites.map((i: { email: string }) => i.email)).toEqual([mail(bo)]);
});

it("ends the invites to someone the host removes, so another account of theirs can't use one", async () => {
  for (const through of ["address", "link"]) {
    const p = await project();
    const [ada, again] = [await person("ada"), await person("ada")];
    const home = `${through}@home.example`;
    also(ada, home, "verified");
    if (through === "address") {
      await p.invite(mail(ada), "viewer");
      await p.api(ada, "POST", "/join");
    } else await p.join(ada, "viewer");
    await p.invite(home, "owner");
    await p.invite(mail(ada), "owner");
    await p.invite("other@example.com");
    // Clerk no longer knows them, as after they delete their account.
    gone.add(ada.user);
    expect((await p.api(p.host, "DELETE", `/members/${ada.user}`)).status).toBe(204);
    addresses.set(again.user, [home, mail(ada)].map((email_address) => ({ id: email_address, email_address, verification: { status: "verified" } })));
    expect((await p.api(again, "POST", "/join")).body, through).toEqual({ error: "not_invited" });
    expect((await p.api(p.host, "GET", "/invites")).body.invites, through).toMatchObject([{ email: "other@example.com" }]);
  }
});

it("ends an invite to any address of someone removed from a project for the host's team alone", async () => {
  const p = await project({ team: true });
  const ada = await person("ada");
  also(ada, "ada@second.example", "verified");
  await p.invite(mail(ada), "viewer");
  // The team is what lets them in here, and its member list says nothing of their other addresses.
  expect((await p.api(ada, "POST", "/join")).status).toBe(403);
  joinTeam("org_t", ada);
  expect((await p.api(ada, "POST", "/join")).status).toBe(201);
  await p.invite("ada@second.example", "owner");
  await p.invite("other@example.com");
  expect((await p.api(p.host, "DELETE", `/members/${ada.user}`)).status).toBe(204);
  expect((await p.api(p.host, "GET", "/invites")).body.invites).toMatchObject([{ email: "other@example.com" }]);
});

it("makes an invite once, however often it is sent", async () => {
  const p = await project();
  const ada = await person("ada");
  const body = { id: requestId(), email: mail(ada), role: "owner" };
  const first = await p.api(p.host, "POST", "/invites", body);
  await p.api(ada, "POST", "/join");
  const { emailed: _, email: __, ...made } = first.body;
  expect(await p.api(p.host, "POST", "/invites", body)).toEqual({ status: 201, body: made });
  expect((await p.api(p.host, "GET", "/invites")).body).toEqual({ invites: [] });
  await runInDurableObject(p.stub, (_, state) => expect(JSON.stringify(state.storage.sql.exec("SELECT answer FROM request_ids").toArray())).not.toContain(mail(ada)));
});

it("lists the other projects when one can't answer, and says one is missing", async () => {
  const [p, broken] = [await project(), await project()];
  const ada = await p.member("ada");
  await broken.join(ada, "viewer");
  await runInDurableObject(broken.stub, (_, state) => void state.storage.sql.exec("UPDATE people SET checked = 0"));
  // The list's own check of who asks goes through; the room's after it doesn't.
  clerk.answers = 1;
  expect(await list(ada)).toMatchObject({ projects: [{ project: p.room }], invites: [], incomplete: true });
  expect(await env.DIRECTORY.get(env.DIRECTORY.idFromName(ada.user)).notedProjects()).toHaveLength(2);
});

it("still lists an invite whose first try failed after it was kept", async () => {
  const p = await project();
  const ada = await person("ada");
  const body = { id: requestId(), email: mail(ada), role: "viewer" };
  await p.api(p.host, "POST", "/invites", body);
  // As if the relay stopped before it noted the invite for the address.
  await runInDurableObject(env.DIRECTORY.get(env.DIRECTORY.idFromName(`email:${mail(ada)}`)), (_, state) => void state.storage.sql.exec("DELETE FROM listed"));
  expect((await list(ada)).invites).toEqual([]);
  // The same id with another address names the invite it made, never one for that address.
  expect((await p.api(p.host, "POST", "/invites", { ...body, email: "else@example.com", role: "owner" })).body).toEqual({ id: expect.any(String), role: "viewer", created: expect.any(Number) });
  expect((await list(ada)).invites).toMatchObject([{ project: p.room }]);
  expect((await p.api(p.host, "GET", "/invites")).body.invites).toMatchObject([{ email: mail(ada) }]);
});

it("ends a member's other invites when they leave", async () => {
  const p = await project();
  const ada = await p.member("ada", "viewer");
  await p.invite(mail(ada), "owner");
  await p.api(ada, "POST", "/leave");
  expect((await p.api(p.host, "GET", "/invites")).body).toEqual({ invites: [] });
});

it("forgets which project an address was invited to once its invite ends, and keeps a newer one's", async () => {
  const noted = async (address: string) => (await env.DIRECTORY.get(env.DIRECTORY.idFromName(`email:${address}`)).notedProjects()).map((r) => r.room);
  const [p, other] = [await project(), await project()];
  const ada = await person("ada");
  await other.invite(mail(ada));

  const { body: { id } } = await p.invite(mail(ada));
  expect((await p.api(p.host, "DELETE", `/invites/${id}`)).status).toBe(204);
  expect(await noted(mail(ada))).toEqual([other.room]);

  // Sent again, the invite is listed again, and a replaced one leaves it listed.
  await p.invite(mail(ada), "viewer");
  await p.invite(mail(ada), "owner");
  expect(await noted(mail(ada))).toEqual([other.room, p.room]);
  expect((await list(ada)).invites).toHaveLength(2);

  await runInDurableObject(p.stub, (_, state) => void state.storage.sql.exec("UPDATE address_invites SET created = ?", Date.now() - INVITE_KEEP_MS - 1));
  expect(await runDurableObjectAlarm(p.stub)).toBe(true);
  expect(await noted(mail(ada))).toEqual([other.room]);

  also(ada, "ada@home.example", "verified");
  await p.invite("ada@home.example");
  await p.invite(mail(ada));
  expect((await p.api(ada, "POST", "/join")).status).toBe(201);
  expect(await noted(mail(ada))).toEqual([other.room]);
  expect(await noted("ada@home.example")).toEqual([]);

  // Ended by a Remove, and by leaving.
  await p.invite("ada@home.example", "owner");
  expect((await p.api(p.host, "DELETE", `/members/${ada.user}`)).status).toBe(204);
  expect(await noted("ada@home.example")).toEqual([]);
  const bea = await p.member("bea", "viewer");
  await p.invite(mail(bea), "owner");
  expect(await noted(mail(bea))).toEqual([p.room]);
  expect((await p.api(bea, "POST", "/leave")).status).toBe(204);
  expect(await noted(mail(bea))).toEqual([]);
  expect(await noted(mail(ada))).toEqual([other.room]);
});

it("ends an invite even when the address's note can't be forgotten", async () => {
  const p = await project();
  const ada = await person("ada");
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(Directory.prototype, "forgetProject").mockRejectedValue(new Error("directory down"));
  const { body: { id } } = await p.invite(mail(ada));
  expect((await p.api(p.host, "DELETE", `/invites/${id}`)).status).toBe(204);
  await p.invite(mail(ada));
  expect((await p.api(ada, "POST", "/join")).status).toBe(201);
  expect((await p.api(p.host, "GET", "/invites")).body).toEqual({ invites: [] });
  expect(quiet).toHaveBeenCalledWith("forgetting an address's invite failed:", expect.any(Error));
  // The note left behind lists nothing: the room says there is no invite.
  expect((await list(ada)).invites).toEqual([]);
});

it("tells the creator's app how each person came in, and when one leaves", async () => {
  const p = await project();
  const host = await socket(p.room, p.host, undefined, false);
  const [ada, bo, cy] = [await person("ada"), await person("bo"), await person("cy")];
  const told = (who: Someone, more: (m: Msg) => boolean = () => true) =>
    host.until((m) => m.type === "member" && m.member === who.user && more(m));
  await p.invite(mail(ada), "viewer");
  expect((await p.api(ada, "POST", "/join")).status).toBe(201);
  expect(await told(ada)).toMatchObject({ by: "address", admitted: true, role: "viewer" });
  const reusable = (await p.rooms("POST", "/invites", { role: "viewer", reusable: true })).body;
  expect((await call(bo, "POST", `/api/rooms/${p.room}/redeem`, { invite: reusable.secret })).status).toBe(201);
  expect(await told(bo)).toMatchObject({ by: "reusable", admitted: true, invite: reusable.id });
  const single = (await p.rooms("POST", "/invites", { role: "viewer" })).body;
  expect((await call(cy, "POST", `/api/rooms/${p.room}/redeem`, { invite: single.secret })).status).toBe(201);
  const waiting = await told(cy);
  expect(waiting).toMatchObject({ by: "link", invite: single.id });
  expect(waiting).not.toHaveProperty("admitted");
  // A leave says only that they left: no invite, so no route.
  expect((await p.api(ada, "POST", "/leave")).status).toBe(204);
  const left = await told(ada, (m) => m.left === true);
  expect(left).not.toHaveProperty("by");
  expect(left).not.toHaveProperty("invite");
});
