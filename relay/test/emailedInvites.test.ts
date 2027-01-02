// A single-use link the host had emailed to an address: which account the relay vouches for as that
// address's owner, so the host's app can let them in with no Admit. The relay itself never does.
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Env } from "../src/index";
import { addresses, call, clerk, gone, mockClerk, named, person, project, socket, type Msg, type Someone } from "./projectFixture";

let sent: Msg[] = [];
/** What Resend answers. */
let resend = 200;
beforeEach(() => {
  mockClerk();
  sent = [];
  resend = 200;
  const rest = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input) !== "https://api.resend.com/emails") return rest(input, init);
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ id: "em_1" }, { status: resend });
  });
});
afterEach(() => { vi.restoreAllMocks(); addresses.clear(); gone.clear(); named.clear(); });

type Project = Awaited<ReturnType<typeof project>>;
/** The address the fixture's Clerk has verified for `who`. */
const mail = (who: Someone) => `${who.user}@example.com`;
const verified = (email_address: string, status = "verified") => ({ id: "more", email_address, verification: { status, strategy: "email_code" } });

async function emailed(p: Project, to: string, opts: { role?: string; admit?: unknown } = {}) {
  const { role, admit } = { role: "viewer", admit: true, ...opts };
  const { body: made } = await p.rooms("POST", "/invites", { role });
  const link = `https://yoke.is/join/site/${role}/${p.room}#i=${made.secret}&w=${"t".repeat(43)}`;
  const res = await p.rooms("POST", "/invite-email", { to, link, project: "Site", ...(admit !== undefined && { admit }) });
  return { id: made.id as string, secret: made.secret as string, link, res };
}
const redeem = (p: Project, who: Someone, secret: string) => call(who, "POST", `/api/rooms/${p.room}/redeem`, { invite: secret });
const listed = async (p: Project, who: Someone) => (await p.rooms("GET", "/members")).body.members.find((m: Msg) => m.id === who.user);
/** Every stored value of the room's invites and members, as text. */
const kept = (p: Project) => runInDurableObject(p.stub, (_, ctx) =>
  JSON.stringify([ctx.storage.sql.exec("SELECT * FROM invites").toArray(), ctx.storage.sql.exec("SELECT * FROM meta").toArray()]));
const fingerprints = (p: Project) => runInDurableObject(p.stub, (_, ctx) =>
  ctx.storage.sql.exec<{ sent_to: string | null }>("SELECT sent_to FROM invites ORDER BY rowid").toArray().map((r) => r.sent_to));

it.each([["a sealed project", false], ["a project on the server", true]])("vouches for the address's owner in %s, and leaves letting them in to the host", async (_, moved) => {
  const p = await project({ moved });
  const ada = await person("ada");
  const i = await emailed(p, ` ${mail(ada).toUpperCase()} `);
  expect(i.res).toEqual({ status: 200, body: { sent: true } });
  const joined = await redeem(p, ada, i.secret);
  expect(joined).toMatchObject({ status: 201, body: { role: "viewer", admitted: false } });
  expect(await listed(p, ada)).toMatchObject({ admitted: false, returning: false, addressed: i.id });
  expect((await p.rooms("POST", `/members/${ada.user}/admit`)).status).toBe(204);
  expect(await listed(p, ada)).toMatchObject({ admitted: true });
});

it("vouches for any address Clerk verified as theirs, not only the primary one", async () => {
  const p = await project();
  const ada = await person("ada");
  addresses.set(ada.user, [verified("Ada@Work.example")]);
  const i = await emailed(p, "ada@work.example");
  await redeem(p, ada, i.secret);
  expect((await listed(p, ada)).addressed).toBe(i.id);
});

it("vouches for nobody else who opens the link, tells them nothing, and spends it", async () => {
  const p = await project();
  const [ada, eve] = [await person("ada"), await person("eve")];
  const i = await emailed(p, mail(ada));
  const joined = await redeem(p, eve, i.secret);
  expect(joined).toMatchObject({ status: 201, body: { admitted: false } });
  expect(JSON.stringify(joined.body)).not.toContain(mail(ada));
  expect(await listed(p, eve)).toMatchObject({ admitted: false, addressed: null });
  expect(await redeem(p, ada, i.secret)).toEqual({ status: 403, body: { error: "invite_used_or_unknown" } });
  expect(await listed(p, ada)).toBeUndefined();
});

it.each(["unverified", "expired", "failed"])("doesn't vouch for an address Clerk calls %s", async (status) => {
  const p = await project();
  const eve = await person("eve");
  addresses.set(eve.user, [verified("ada@home.example", status)]);
  const i = await emailed(p, "ada@home.example");
  expect((await redeem(p, eve, i.secret)).body.admitted).toBe(false);
  expect((await listed(p, eve)).addressed).toBeNull();
});

it("doesn't vouch for an address with no verification at all, or a lookalike", async () => {
  const p = await project();
  const eve = await person("eve");
  addresses.set(eve.user, [{ id: "more", email_address: "ada@home.example", verification: null }, verified("\u212Aim@home.example")]);
  for (const to of ["ada@home.example", "kim@home.example"]) {
    const i = await emailed(p, to);
    await redeem(p, eve, i.secret);
    expect((await listed(p, eve)).addressed, to).toBeNull();
  }
});

it("lets a used, withdrawn or expired link in for no one, its owner included", async () => {
  const p = await project();
  const ada = await person("ada");
  const used = await emailed(p, mail(ada));
  expect((await redeem(p, ada, used.secret)).status).toBe(201);
  expect((await redeem(p, ada, used.secret)).body).toEqual({ error: "invite_used_or_unknown" });

  const bo = await person("bo");
  const withdrawn = await emailed(p, mail(bo));
  expect((await p.rooms("DELETE", `/invites/${withdrawn.id}`)).status).toBe(204);
  expect((await redeem(p, bo, withdrawn.secret)).body).toEqual({ error: "invite_used_or_unknown" });

  const old = await emailed(p, mail(bo));
  await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE invites SET expires = ? WHERE id = ?", Date.now() - 1, old.id));
  expect(await redeem(p, bo, old.secret)).toEqual({ status: 410, body: { error: "invite_expired" } });
  expect(await listed(p, bo)).toBeUndefined();
});

it("lets only one of two people who open it at once use it", async () => {
  const p = await project();
  const [ada, eve] = [await person("ada"), await person("eve")];
  const i = await emailed(p, mail(ada));
  const both = await Promise.all([redeem(p, eve, i.secret), redeem(p, ada, i.secret)]);
  expect(both.map((r) => r.status).sort()).toEqual([201, 403]);
  const eves = await listed(p, eve);
  if (eves) expect(eves.addressed).toBeNull();
});

it("marks someone the host removed as back, whoever the link was sent to", async () => {
  const p = await project();
  const ada = await p.member("ada", "viewer");
  expect((await p.rooms("DELETE", `/members/${ada.user}`)).status).toBe(204);
  const i = await emailed(p, mail(ada));
  expect((await redeem(p, ada, i.secret)).body.admitted).toBe(false);
  expect(await listed(p, ada)).toMatchObject({ admitted: false, returning: true });
});

it("holds someone already in whose emailed link raises their role, and vouches for them", async () => {
  const p = await project();
  const ada = await p.member("ada", "viewer");
  const i = await emailed(p, mail(ada), { role: "owner" });
  expect((await redeem(p, ada, i.secret)).body).toMatchObject({ role: "owner", admitted: false });
  expect(await listed(p, ada)).toMatchObject({ role: "owner", admitted: false, addressed: i.id });
});

it("vouches for the invite they came in by last, not one before it", async () => {
  const p = await project();
  const ada = await person("ada");
  await redeem(p, ada, (await emailed(p, mail(ada))).secret);
  const { body: plain } = await p.rooms("POST", "/invites", { role: "viewer" });
  await redeem(p, ada, plain.secret);
  expect((await listed(p, ada)).addressed).toBeNull();
});

it("doesn't vouch for an address only another sign-in provider says is theirs", async () => {
  const p = await project();
  const eve = await person("eve");
  addresses.set(eve.user, [{ id: "more", email_address: "ada@home.example", verification: { status: "verified", strategy: "from_oauth_microsoft" } }]);
  const i = await emailed(p, "ada@home.example");
  expect((await redeem(p, eve, i.secret)).status).toBe(201);
  expect(await listed(p, eve)).toMatchObject({ admitted: false, addressed: null });
});

it("names no address in a room that goes by its organization, where it can't vouch", async () => {
  const p = await project();
  await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'guest_scope'"));
  await emailed(p, "ada@home.example");
  expect(sent.at(-1)!.text).toContain("Whoever opens it first can join");
  expect(await fingerprints(p)).toEqual([null]);
});

it.each([["no sign-in", undefined], ["only a sign-in it doesn't take", "https://clerk.next.test"]])("names no address and vouches for nobody on a relay that counts %s", async (_, issuers) => {
  const p = await project();
  const ada = await person("ada");
  const set = (value: string | undefined) => runInDurableObject(p.stub, (room) => {
    const at = room as unknown as { env: Env };
    at.env = { ...at.env, CLERK_DOMAIN_ISSUERS: value };
  });
  // Emailed while the sign-in counted, and used once it no longer does.
  const before = await emailed(p, mail(ada));
  await set(issuers);
  await redeem(p, ada, before.secret);
  expect(await listed(p, ada)).toMatchObject({ admitted: false, addressed: null });
  const after = await emailed(p, mail(ada));
  expect(sent.at(-1)!.text).toContain("Whoever opens it first can join");
  expect((await fingerprints(p)).at(-1)).toBeNull();
  await redeem(p, ada, after.secret);
  expect((await listed(p, ada)).addressed).toBeNull();
});

it("vouches for no one by an invite sent before a removal, whose address another account can hold by now", async () => {
  const p = await project();
  const [ada, again, bo] = [await person("ada"), await person("ada"), await person("bo")];
  addresses.set(ada.user, [verified("ada@home.example")]);
  const [used, unused] = [await emailed(p, "ada@home.example"), await emailed(p, "ada@home.example")];
  await redeem(p, ada, used.secret);
  await p.rooms("POST", `/members/${ada.user}/admit`);
  // Bo has used theirs, and the host's app hasn't let them in yet.
  await redeem(p, bo, (await emailed(p, mail(bo))).secret);
  expect((await p.rooms("DELETE", `/members/${ada.user}`)).status).toBe(204);
  expect((await listed(p, bo)).addressed).toBeNull();
  addresses.set(ada.user, []);
  addresses.set(again.user, [verified("ada@home.example")]);
  expect((await redeem(p, again, unused.secret)).status).toBe(201);
  expect(await listed(p, again)).toMatchObject({ admitted: false, returning: false, addressed: null });
  // One sent after the removal is the host's new word.
  const after = await emailed(p, mail(bo));
  await redeem(p, bo, after.secret);
  expect((await listed(p, bo)).addressed).toBe(after.id);
});

it("vouches for no one by an invite made before a removal and emailed after it", async () => {
  const p = await project();
  const [ada, bo] = [await p.member("ada", "viewer"), await person("bo")];
  const { body: made } = await p.rooms("POST", "/invites", { role: "viewer" });
  const link = `https://yoke.is/join/site/viewer/${p.room}#i=${made.secret}&w=${"t".repeat(43)}`;
  expect((await p.api(p.host, "DELETE", `/members/${ada.user}`)).status).toBe(204);
  expect((await p.rooms("POST", "/invite-email", { to: mail(bo), link, project: "Site", admit: true })).body).toEqual({ sent: true });
  expect(sent.at(-1)!.text).toContain("Whoever opens it first can join");
  expect((await redeem(p, bo, made.secret)).body.admitted).toBe(false);
  expect((await listed(p, bo)).addressed).toBeNull();
});

it("keeps the link for its owner while they have no name, and vouches once they do", async () => {
  const p = await project();
  const ada = await person("ada");
  const i = await emailed(p, mail(ada));
  const use = () => call(ada, "POST", `/api/rooms/${p.room}/redeem`, { invite: i.secret, asks_name: true });
  named.set(ada.user, { first_name: null, last_name: null, username: null });
  expect(await use()).toEqual({ status: 409, body: { error: "name_needed" } });
  expect(await fingerprints(p)).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
  expect(await listed(p, ada)).toBeUndefined();
  named.set(ada.user, { first_name: "Ada" });
  expect((await use()).status).toBe(201);
  expect((await listed(p, ada)).addressed).toBe(i.id);
});

it("vouches for no one by an invite sent before a domain was closed, which takes people out", async () => {
  const p = await project();
  const [ada, bo] = [await person("ada"), await person("bo")];
  addresses.set(ada.user, [verified("ada@ibm.com")]);
  expect((await p.api(p.host, "POST", "/domains", { domain: "ibm.com", role: "viewer" })).status).toBe(201);
  expect((await p.api(ada, "POST", "/join", { domain: "ibm.com" })).status).toBe(201);
  const { secret } = await emailed(p, mail(bo));
  expect((await p.api(p.host, "DELETE", "/domains/ibm.com")).body).toEqual({ domain: "ibm.com", removed: [ada.user] });
  expect((await redeem(p, bo, secret)).status).toBe(201);
  expect(await listed(p, bo)).toMatchObject({ admitted: false, addressed: null });
});

it("vouches for nobody when the app didn't ask for it, as an older one doesn't", async () => {
  const p = await project();
  for (const admit of [undefined, false]) {
    const ada = await person("ada");
    const i = await emailed(p, mail(ada), { admit });
    expect(i.res.status).toBe(200);
    expect(sent.at(-1)!.text).toContain("Whoever opens it first can join");
    await redeem(p, ada, i.secret);
    expect((await listed(p, ada)).addressed).toBeNull();
  }
  expect(await fingerprints(p)).toEqual([null, null]);
  const bad = await emailed(p, "ada@home.example", { admit: "yes" });
  expect(bad.res).toEqual({ status: 400, body: { error: "bad_admit" } });
});

it("says in the email which address to sign in with", async () => {
  const p = await project();
  const i = await emailed(p, "ada@home.example");
  expect(sent.at(-1)!.text).toContain(i.link);
  expect(sent.at(-1)!.text).toContain("Sign in with ada@home.example, the address this went to: with any other account you wait to be let in.");
  expect(sent.at(-1)!.text).not.toContain("Whoever opens it first can join");
});

it("keeps no address or secret, only a fingerprint that goes once the link is used", async () => {
  const p = await project();
  const [ada, bo] = [await person("ada"), await person("bo")];
  const [a, b] = [await emailed(p, mail(ada)), await emailed(p, mail(ada))];
  const text = await kept(p);
  for (const never of [ada.user, a.secret, b.secret]) expect(text).not.toContain(never);
  const [one, two] = await fingerprints(p);
  expect(one).toMatch(/^[0-9a-f]{64}$/);
  expect(two).toMatch(/^[0-9a-f]{64}$/);
  // The same address under two invites can't be told to be the same.
  expect(one).not.toBe(two);
  await redeem(p, ada, a.secret);
  await redeem(p, bo, b.secret);
  expect(await fingerprints(p)).toEqual([null, null]);
});

it("goes by the address it was last sent to", async () => {
  const p = await project();
  const [ada, bo] = [await person("ada"), await person("bo")];
  const i = await emailed(p, mail(ada));
  expect((await p.rooms("POST", "/invite-email", { to: mail(bo), link: i.link, project: "Site", admit: true })).status).toBe(200);
  await redeem(p, ada, i.secret);
  expect((await listed(p, ada)).addressed).toBeNull();
});

it("still vouches when Resend didn't confirm the email, which may have gone out all the same", async () => {
  const p = await project();
  const ada = await person("ada");
  resend = 500;
  const i = await emailed(p, mail(ada));
  expect(i.res).toEqual({ status: 502, body: { error: "email_failed" } });
  await redeem(p, ada, i.secret);
  expect((await listed(p, ada)).addressed).toBe(i.id);
});

it("doesn't spend the link while Clerk can't be asked", async () => {
  const p = await project();
  const ada = await person("ada");
  const i = await emailed(p, mail(ada));
  clerk.answers = 0;
  expect(await redeem(p, ada, i.secret)).toEqual({ status: 503, body: { error: "identity_unavailable" } });
  clerk.answers = Infinity;
  expect((await redeem(p, ada, i.secret)).status).toBe(201);
  expect((await listed(p, ada)).addressed).toBe(i.id);
});

it("sends nothing sealed to someone it vouches for until the host lets them in", async () => {
  const p = await project({ moved: false });
  const ada = await person("ada");
  const i = await emailed(p, mail(ada));
  await redeem(p, ada, i.secret);
  const ws = await socket(p.room, ada, 0, false);
  expect(await ws.until((m) => m.type === "hello")).toMatchObject({ admitted: false });
});

it("reads a room made before fingerprints were kept", async () => {
  const p = await project();
  const ada = await person("ada");
  await runInDurableObject(p.stub, (room, ctx) => {
    ctx.storage.sql.exec("ALTER TABLE invites DROP COLUMN sent_to");
    ctx.storage.sql.exec("ALTER TABLE members DROP COLUMN addressed");
    (room as unknown as { upgrade(): void }).upgrade();
  });
  const i = await emailed(p, mail(ada));
  await redeem(p, ada, i.secret);
  expect((await listed(p, ada)).addressed).toBe(i.id);
});
