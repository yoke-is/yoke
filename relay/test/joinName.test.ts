// Someone with no name: every way into a project asks for one when the app can, nobody already in is
// put out, and until they give one the host alone is told how they came in.
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { personName } from "../src/text";
import { addresses, call, clerk, gone, mockClerk, named, person, project, socket, type Msg, type Someone } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => { vi.restoreAllMocks(); addresses.clear(); gone.clear(); named.clear(); });

type Project = Awaited<ReturnType<typeof project>>;
const SHARE = "5".repeat(32);

async function nameless(name = "nora", as: Msg = { first_name: null, last_name: null, username: null }): Promise<Someone> {
  const who = await person(name);
  named.set(who.user, as);
  return who;
}
/** Everyone the project lists to its creator, by id. */
const people = async (p: Project, who = p.host) =>
  Object.fromEntries((await p.api(who, "GET", "/members")).body.members.map((m: Msg) => [m.id, m])) as Record<string, Msg>;

const link = (reusable: boolean) => async (p: Project) => {
  const { body } = await p.rooms("POST", "/invites", { role: "collaborator", ...(reusable && { reusable: true }) });
  return (who: Someone, asks: Msg) => call(who, "POST", `/api/rooms/${p.room}/redeem`, { invite: body.secret, ...asks });
};
/** Each way in: makes what lets `who` in, and gives the request that uses it. */
const ways: Record<string, (p: Project, who: Someone) => Promise<(who: Someone, asks: Msg) => Promise<{ status: number; body: Msg }>>> = {
  "a single-use link": link(false),
  "a secret link": link(true),
  "an email invite": async (p, who) => {
    expect((await p.invite(`${who.user}@example.com`)).status).toBe(201);
    return (w, asks) => p.api(w, "POST", "/join", asks);
  },
  "a domain": async (p, who) => {
    expect((await p.api(p.host, "POST", "/domains", { domain: "ibm.com", role: "collaborator" })).status).toBe(201);
    addresses.set(who.user, [{ id: "work", email_address: "nora@ibm.com", verification: { status: "verified", strategy: "email_code" } }]);
    return (w, asks) => p.api(w, "POST", "/join", { domain: "ibm.com", ...asks });
  },
};
const HOW: Record<string, Msg> = {
  "a single-use link": { by: "link" }, "a secret link": { by: "reusable" }, "an email invite": { by: "address" }, "a domain": { by: "domain", domain: "ibm.com" },
};

describe.each(Object.entries(ways))("joining by %s", (way, make) => {
  it("asks someone with no name for one, spends nothing, and lets them in once they have one", async () => {
    const p = await project();
    const nora = await nameless();
    const use = await make(p, nora);
    expect(await use(nora, { asks_name: true })).toEqual({ status: 409, body: { error: "name_needed" } });
    expect(await people(p)).not.toHaveProperty(nora.user);
    named.set(nora.user, { first_name: "Nora" });
    expect(await use(nora, { asks_name: true })).toMatchObject({ status: 201, body: { name: "Nora" } });
    expect((await people(p))[nora.user]).not.toHaveProperty("joined");
  });

  it("lets someone with no name in from an app that can't ask, and tells the host alone how they came in", async () => {
    const p = await project();
    const owner = await p.member("own", "owner");
    const nora = await nameless();
    const host = await socket(p.room, p.host, 0, false), guest = await socket(p.room, owner, 0, false);
    const before = Date.now();
    expect((await (await make(p, nora))(nora, {})).status).toBe(201);
    const joined = { ...HOW[way], at: expect.any(Number) };
    const row = (await people(p))[nora.user];
    expect(row.joined).toEqual(joined);
    expect(row.joined.at).toBeGreaterThanOrEqual(before);
    expect((await p.rooms("GET", "/members")).body.members.find((m: Msg) => m.id === nora.user).joined).toEqual(joined);
    expect((await host.until((m) => m.type === "member" && m.member === nora.user)).joined).toEqual(joined);
    // Not even an invited Owner: neither in what they read nor in what they are sent.
    const seen = await people(p, owner);
    expect(seen).toHaveProperty(nora.user);
    expect(JSON.stringify(seen)).not.toContain('"joined"');
    expect(JSON.stringify([guest.got, (await p.api(owner, "GET", "/events")).body])).not.toContain('"joined"');
  });

  it("doesn't take a failed lookup for no name", async () => {
    const p = await project();
    const nora = await nameless();
    const use = await make(p, nora);
    clerk.answers = 0;
    expect(await use(nora, { asks_name: true })).toEqual({ status: 503, body: { error: "identity_unavailable" } });
    clerk.answers = Infinity;
    expect((await use(nora, {})).status).toBe(201);
  });

  it("never asks someone who is in already", async () => {
    const p = await project();
    const nora = await nameless();
    await p.join(nora, "collaborator");
    const use = await make(p, nora);
    expect([200, 201]).toContain((await use(nora, { asks_name: true })).status);
    expect(await people(p)).toHaveProperty(nora.user);
  });
});

describe("Request to join from a shared item", () => {
  const shared = async () => {
    const p = await project();
    await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("INSERT INTO item_shares (id, visibility, sealed, level) VALUES (?, 'anyone', 'x', 'full')", SHARE));
    return { p, ask: (who: Someone, body?: Msg) => call(who, "POST", `/api/rooms/${p.room}/shares/${SHARE}/join`, body) };
  };

  it("asks for a name first, and records nothing until there is one", async () => {
    const { p, ask } = await shared();
    const nora = await nameless();
    expect(await ask(nora, { asks_name: true })).toEqual({ status: 409, body: { error: "name_needed" } });
    expect((await p.rooms("GET", "/join-requests")).body).toEqual({ requests: [] });
    named.set(nora.user, { first_name: "Nora" });
    expect(await ask(nora, { asks_name: true })).toMatchObject({ status: 201 });
  });

  it("still takes the request of a page that can't ask, and no failed lookup is no name", async () => {
    const { ask } = await shared();
    const nora = await nameless();
    clerk.answers = 0;
    expect((await ask(nora, { asks_name: true })).body).toEqual({ error: "identity_unavailable" });
    clerk.answers = Infinity;
    expect((await ask(nora)).status).toBe(201);
  });
});

it("asks in an older team's room too, going by the username the team list leaves out", async () => {
  const p = await project();
  await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'guest_scope'"));
  const use = await link(true)(p);
  expect((await use(await nameless(), { asks_name: true })).body).toEqual({ error: "name_needed" });
  expect((await use(await nameless("una", { username: "una" }), { asks_name: true })).status).toBe(201);
});

describe("someone already in with no name", () => {
  it("keeps their access, and the host's line goes once they give a name", async () => {
    const p = await project();
    const nora = await nameless();
    await p.join(nora, "collaborator");
    expect((await p.api(nora, "GET", "/tasks")).status).toBe(200);
    const s = await socket(p.room, nora, 0, false);
    await s.until((m) => m.type === "hello");
    const host = await socket(p.room, p.host, 0, false);
    named.set(nora.user, { first_name: "Nora" });
    expect((await call(nora, "POST", `/api/rooms/${p.room}/profile-changed`)).status).toBe(204);
    expect(await host.until((m) => m.type === "member" && m.name === "Nora")).not.toHaveProperty("joined");
    expect((await people(p))[nora.user]).not.toHaveProperty("joined");
  });

  it("says a way in only while the room still knows it", async () => {
    const p = await project();
    const nora = await nameless();
    await p.join(nora, "collaborator");
    const sql = (q: string) => runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec(q));
    const how = async () => (await people(p))[nora.user].joined;
    expect(await how()).toEqual({ by: "link", at: expect.any(Number) });
    // A link made after they joined isn't how they first came in.
    await sql("UPDATE invites SET created = created + 60000");
    expect(await how()).toEqual({ at: expect.any(Number) });
    await sql("DELETE FROM invites");
    expect(await how()).toEqual({ at: expect.any(Number) });
  });
});

describe("what counts as a name", () => {
  it.each([
    "Ada", "X", "李", "李小龍", "Ólafur Þór", "O'Brien-Smith", "Nguyễn Thị Ánh", "محمد", "می‌نا", "עִדּוֹ", "प्रिया", "क्‍षितिज", "ශ්‍රී", "ᠰᠠᠷᠠ᠎ᠠ", "ஸ்ரீ", "สมชาย", "ខេមរា", "မြန်မာ", "ⵣⵉⵔⵉ", "👩‍🚀",
  ])("%j does", (name) => expect(personName(name)).toBe(name));

  it.each([
    ["nothing", ""], ["spaces", "  \u00a0\u3000 "], ["zero-width space", "\u200b"], ["joiners alone", "\u200d\u200c"], ["bidi marks", "\u202e\u2066"],
    ["Hangul fillers", "\u3164\u115f\uffa0"], ["blank braille", "\u2800"], ["a soft hyphen", "\u00ad"], ["an email address", "ada@example.com"], ["one with an email address", "Ada ada@example.com"],
  ])("%s doesn't", (_, name) => expect(personName(name)).toBe(""));
});
