import { SELF, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BASE, addresses, call, clerk, mockClerk, person, project, socket, type Msg, type Someone } from "./projectFixture";
import { inviteAddress } from "../src/clerk";
import { INVITE_KEEP_MS } from "../src/room";

beforeEach(mockClerk);
afterEach(() => { vi.restoreAllMocks(); addresses.clear(); });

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
  expect(await list(ada)).toEqual({ projects: [{ project: p.room, name: "Garden", role: "collaborator", admitted: true, host: p.host.user.slice(5) }], invites: [] });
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
  // A second invite is waiting when they are removed.
  await p.invite(mail(ada), "owner");
  expect((await p.api(p.host, "DELETE", `/members/${ada.user}`)).status).toBe(204);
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

it("lists what the creator made and each project someone is in, however they joined, and no others", async () => {
  const [p, other, unmoved] = [await project(), await project(), await project({ moved: false })];
  const ada = await p.member("ada", "viewer");
  await unmoved.join(ada, "viewer");
  const eve = await person("eve");
  expect((await list(p.host)).projects).toMatchObject([{ project: p.room, role: "owner", admitted: true }]);
  expect((await list(unmoved.host)).projects).toEqual([]);
  expect((await list(ada)).projects).toMatchObject([{ project: p.room, name: null, role: "viewer" }]);
  expect(await list(eve)).toEqual({ projects: [], invites: [] });
  // A line left in someone's directory lets them see nothing: the room answers.
  await env.DIRECTORY.get(env.DIRECTORY.idFromName(eve.user)).noteProject(other.room);
  expect(await list(eve)).toEqual({ projects: [], invites: [] });
  expect(await env.DIRECTORY.get(env.DIRECTORY.idFromName(eve.user)).notedProjects()).toEqual([]);
  expect((await call(null, "GET", "/api/projects")).status).toBe(401);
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

it("names the project, by an Owner, and refuses what it can't use", async () => {
  const p = await project();
  const [olive, ada] = [await p.member("olive", "owner"), await p.member("ada")];
  expect((await p.api(ada, "PATCH", "/name", { name: "Mine" })).body).toEqual({ error: "owner_only" });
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
    method: "POST", headers: { authorization: `Bearer ${p.host.token}` }, body: JSON.stringify({ email }),
  });
  expect(await (await invite("ada@example.com")).json()).toMatchObject({ emailed: true });
  expect(sent).toMatchObject([{ to: ["ada@example.com"], reply_to: mail(p.host), subject: `${p.host.user.slice(5)} invited you to Garden on Yoke` }]);
  expect(sent[0].text).toContain("Sign in with ada@example.com to join, in any browser:\nhttps://app.yoke.is\n");
  // Past the room's hourly limit the invite still stands, and the answer says no email went.
  for (let i = 0; i < 9; i++) await invite(`a${i}@example.com`);
  expect(await (await invite("late@example.com")).json()).toMatchObject({ email: "late@example.com", emailed: false });
  expect(sent).toHaveLength(10);
});
