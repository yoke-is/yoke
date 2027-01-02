// Which projects can get a new Owner, and a project whose Owner isn't who made it. Nothing hands a
// project over yet, so `handOver` writes what accepting one will leave.
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Room } from "../src/room";
import { MEMBER_TTL_MS } from "../src/room";
import { STREAM_LIFE_MS } from "../src/streams";
import { joinTeam, mockClerk, project, socket, type Msg, type Someone } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => { vi.restoreAllMocks(); });

type Project = Awaited<ReturnType<typeof project>>;
const sealed = "A".repeat(40);
const newId = () => crypto.randomUUID().replaceAll("-", "");
const sql = (p: Project, query: string, ...args: SqlStorageValue[]) => runInDurableObject(p.stub, (_, s) => s.storage.sql.exec(query, ...args).toArray());
const why = (p: Project) => runInDurableObject(p.stub, (room: Room) => room.cantTransfer());
/** A call that must work; its answer. */
const ok = async (answer: Promise<{ status: number; body: Msg }>) => {
  const { status, body } = await answer;
  expect(status, JSON.stringify(body)).toBeLessThan(300);
  return body;
};
const share = async (p: Project) => {
  const at = `/shares/${newId()}`;
  await ok(p.rooms("POST", at, { visibility: "members", sealed }));
  return at;
};
const video = async (p: Project) => {
  const at = `/videos/${newId()}`;
  await ok(p.rooms("POST", at, { visibility: "members", sealed, bytes: 5 }));
  return at;
};
const stream = async (p: Project) => {
  const at = `/streams/${newId()}`;
  await ok(p.rooms("PUT", at, { visibility: "members", hide: false, token_hash: "a".repeat(64) }));
  return at;
};

describe("a project can get a new Owner", () => {
  it("when it was made in the browser, whatever is in it and whoever it invited by address", async () => {
    const p = await project();
    await p.member("sam", "owner");
    await ok(p.api(p.host, "POST", "/tasks", { title: "Dig" }));
    await ok(p.api(p.host, "POST", "/messages", { text: "hi" }));
    await ok(p.invite("pat@example.org"));
    expect(await why(p)).toBeNull();
  });

  it("when its links no longer work", async () => {
    const p = await project();
    for (const body of [{ reusable: true }, {}]) {
      const { id } = await ok(p.rooms("POST", "/invites", body));
      await sql(p, "UPDATE invites SET expires = ? WHERE id = ?", Date.now() - 1, id);
    }
    // Used: its one person is in.
    await p.member("sam");
    for (const make of [share, video, stream]) await ok(p.rooms("DELETE", await make(p)));
    await stream(p);
    await sql(p, "UPDATE streams SET ends_at = ends_at - ? WHERE ended = 0", STREAM_LIFE_MS);
    expect(await why(p)).toBeNull();
  });
});

describe("a project can't get a new Owner", () => {
  const meta = (k: string) => (p: Project) => sql(p, "INSERT INTO meta (k, v) VALUES (?, '1')", k);
  const notBrowserMade = { error: "not_browser_made" };
  const links = { error: "has_links" };

  it.each<[string, (p: Project) => Promise<unknown>, Msg]>([
    ["a Mac's app hosted it", meta("host_app"), notBrowserMade],
    ["a Mac sent what it is made of", meta("registry"), notBrowserMade],
    ["only its first Owner's team can be in it", (p) => sql(p, "DELETE FROM meta WHERE k = 'guest_scope'"), notBrowserMade],
    ["it was erased with an account", meta("shares_closed"), notBrowserMade],
    ["it holds a Mac's wrapped key", (p) => sql(p, "INSERT INTO room_keys (epoch, member, device, wrapped, signer, signature, created, host) VALUES (1, 'm', 'd', 'w', 's', 'g', 0, 1)"), notBrowserMade],
    ["it holds a Mac's key announcement", (p) => sql(p, "INSERT INTO epochs (epoch, announcement, created) VALUES (1, 'a', 0)"), notBrowserMade],
    ["it holds a Mac's own key", (p) => sql(p, "INSERT INTO device_chain (member, device, statement, signature, signer, created, host) VALUES ('m', 'd', 's', 'g', 'r', 0, 1)"), notBrowserMade],
    ["a reusable link lets people in", (p) => ok(p.rooms("POST", "/invites", { reusable: true })), links],
    ["a single-use link is still unused", (p) => ok(p.rooms("POST", "/invites", {})), links],
    ["an item in it is shared", share, links],
    ["a video in it is shared", video, links],
    ["an ended video's chunks are still to delete", async (p) => { await video(p); await sql(p, "UPDATE video_links SET state = 'going'"); }, links],
    ["it has a live stream", stream, links],
    ["it has a paused stream", async (p) => ok(p.rooms("PATCH", await stream(p), { state: "paused", change: 1 })), links],
    ["it is open to a domain", async (p) => {
      for (const domain of ["ibm.com", "acme.com"]) await ok(p.api(p.host, "POST", "/domains", { domain }));
    }, { error: "open_domain", domain: "ibm.com" }],
  ])("when %s", async (_, change, answer) => {
    const p = await project();
    await ok(p.api(p.host, "POST", "/tasks", { title: "Dig" }));
    expect(await why(p)).toBeNull();
    await change(p);
    expect(await why(p)).toEqual(answer);
  });

  it("while it is still on a Mac, or when one of its tasks came from there", async () => {
    const p = await project({ moved: false });
    expect(await why(p)).toEqual(notBrowserMade);
    await p.move([{ id: "garden-1", title: "Dig" }]);
    expect(await why(p)).toEqual(notBrowserMade);
  });
});

/** `to`, let in already, becomes the Owner, looked up in `org`; who was the Owner is an Admin. */
const handOver = (p: Project, to: Someone, org: string) => runInDurableObject(p.stub, (room: Room, { storage }) => storage.transactionSync(() => {
  const run = (query: string, ...args: SqlStorageValue[]) => storage.sql.exec(query, ...args);
  const from = p.host.user;
  run("UPDATE meta SET v = ? WHERE k = 'owner'", to.user);
  run("UPDATE meta SET v = ? WHERE k = 'org'", org);
  for (const table of ["members", "removed", "join_requests", "unlisted"]) run(`DELETE FROM ${table} WHERE id = ?`, to.user);
  run("INSERT INTO members (id, admitted, created, role, membership) VALUES (?, 1, ?, 'owner', ?)", from, Date.now(), crypto.randomUUID());
  // What Clerk said of either was the answer to another question: about a guest, or about the Owner.
  run("UPDATE people SET checked = 0 WHERE id IN (?, ?)", to.user, from);
  run("DELETE FROM invites WHERE used = 1 OR expires <= ?", Date.now());
  for (const c of run("SELECT id, people FROM channels WHERE people IS NOT NULL").toArray()) {
    const people = (JSON.parse(c.people as string) as string[]).filter((id) => id !== to.user);
    run("UPDATE channels SET people = ? WHERE id = ?", JSON.stringify([...people, from]), c.id);
  }
  // It remembers the Owner it was made with.
  (room as unknown as { projectLog: unknown }).projectLog = undefined;
}));

describe("an Owner who didn't make the project", () => {
  /** Sam, on no team of Dana's, owns what Dana made. */
  const handed = async (listed = true) => {
    const p = await project();
    const sam = await p.member("sam");
    await ok(p.api(p.host, "POST", "/channels", { name: "Money", people: [p.host.user] }));
    // Kept a moment ago, as a guest's.
    await ok(p.api(sam, "GET", "/tasks"));
    if (listed) joinTeam("org_sam", sam);
    await handOver(p, sam, "org_sam");
    return { p, sam };
  };
  const channels = async (p: Project, who: Someone) => (await ok(p.api(who, "GET", "/channels"))).channels.map((c: Msg) => c.name);

  it("works in it, invites and connects, also once what Clerk said of them has run out", async () => {
    const { p, sam } = await handed();
    for (const email of ["ada@example.com", "bob@example.com"]) {
      await ok(p.api(sam, "GET", "/tasks"));
      await ok(p.api(sam, "POST", "/tasks", { title: "Plant" }));
      await ok(p.api(sam, "POST", "/invites", { email }));
      expect(await channels(p, sam)).toContain("Money");
      const live = await socket(p.room, sam);
      expect(await live.until((m) => m.type === "hello")).toMatchObject({ host: sam.user, role: "owner" });
      await live.until((m) => m.type === "live");
      await sql(p, "UPDATE people SET checked = ?", Date.now() - MEMBER_TTL_MS - 1);
    }
    expect((await ok(p.api(sam, "GET", "/members"))).host).toBe(sam.user);
  });

  it("is refused at once when their own organization doesn't list them, whatever was kept of them as a guest", async () => {
    const { p, sam } = await handed(false);
    expect(await p.api(sam, "GET", "/tasks")).toEqual({ status: 403, body: { error: "not_member" } });
  });

  it("leaves who made it an Admin, who works in it and reads its private channels but invites no one", async () => {
    const { p } = await handed();
    for (let i = 0; i < 2; i++) {
      await ok(p.api(p.host, "GET", "/tasks"));
      await ok(p.api(p.host, "POST", "/tasks", { title: "Weed" }));
      expect(await channels(p, p.host)).toContain("Money");
      expect(await p.api(p.host, "POST", "/invites", { email: "eve@example.com" })).toEqual({ status: 403, body: { error: "host_only" } });
      expect(await p.rooms("POST", "/invites", { reusable: true })).toEqual({ status: 403, body: { error: "host_only" } });
      await sql(p, "UPDATE people SET checked = ?", Date.now() - MEMBER_TTL_MS - 1);
    }
  });
});
