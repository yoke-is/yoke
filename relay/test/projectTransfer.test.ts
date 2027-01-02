// The list of projects a person owns when one is about to become theirs, and deleting their account
// meanwhile. Nothing hands a project over yet, so `accept` does here what accepting an offer will.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETION_MS, Directory } from "../src/mail";
import { ROOM_QUOTA } from "../src/quota";
import { call, joinTeam, mockClerk, person, project, type Someone } from "./projectFixture";

/** While set, Memory's purge waits on it: a deletion is past its comparison and has erased no project. */
let purge: Promise<void> | null = null;
let purging = 0;

beforeEach(() => {
  mockClerk();
  purge = null;
  const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    if (new URL(input instanceof Request ? input.url : String(input)).origin !== "https://sparkle.test") return answer(input, init);
    purging++;
    await purge;
    return new Response(null, { status: 204 });
  });
});
afterEach(() => { vi.restoreAllMocks(); });

type Project = Awaited<ReturnType<typeof project>>;
const OFFER = "offer-1";
const list = (who: Someone) => env.DIRECTORY.get(env.DIRECTORY.idFromName(who.user));
const owned = async (who: Someone) => (await list(who).rooms()).map((r) => r.room);
/** Every row, places held included. */
const rows = (who: Someone) => runInDurableObject(list(who), (_, ctx) => ctx.storage.sql.exec<{ id: string; offer: string | null }>("SELECT id, offer FROM rooms ORDER BY rowid").toArray());
const fill = (who: Someone, n: number) => runInDurableObject(list(who), (_, ctx) => {
  for (let i = 0; i < n; i++) ctx.storage.sql.exec("INSERT INTO rooms (id, org, kind, created) VALUES (?, 'org_t', 'project', 0)", `made-${i}`);
});
const create = (who: Someone) => {
  joinTeam("org_t", who);
  return call(who, "POST", "/api/rooms", { org: "org_t", kind: "project" });
};
const remove = (who: Someone, erases: string[] = []) => call(who, "DELETE", "/api/account", { erases });
const notConfirmed = { status: 409, body: { error: "projects_not_confirmed" } };
/** Dana's project with something in it, and Sam in it. */
const garden = async () => {
  const p = await project();
  expect((await p.api(p.host, "POST", "/tasks", { title: "Dig" })).status).toBe(201);
  return { p, sam: await p.member("sam") };
};
/** The room's side of an acceptance: `who` is its Owner. */
const handOver = (p: Project, who: Someone) => runInDurableObject(p.stub, (_, ctx) => {
  ctx.storage.sql.exec("UPDATE meta SET v = ? WHERE k = 'owner'", who.user);
  ctx.storage.sql.exec("DELETE FROM members WHERE id = ?", who.user);
});
const accept = async (p: Project, who: Someone) => {
  const claim = await list(who).claimOwned(p.room, "org_t", OFFER);
  if (claim !== "claimed") return claim;
  await handOver(p, who);
  await list(who).placeOwned(p.room, "org_t");
  return claim;
};
/** Whether the project still has its task. */
const lives = (p: Project) => runInDurableObject(p.stub, (_, ctx) => {
  try {
    return ctx.storage.sql.exec("SELECT 1 FROM tasks").toArray().length === 1;
  } catch {
    return false;
  }
});

describe("a place held for a project someone is about to own", () => {
  it("counts against their quota, for another one and for Create project", async () => {
    const sam = await person("sam");
    await fill(sam, ROOM_QUOTA - 1);
    expect(await list(sam).claimOwned("a", "org_t", OFFER)).toBe("claimed");
    expect(await list(sam).claimOwned("b", "org_t", "offer-2")).toBe("full");
    expect(await create(sam)).toMatchObject({ status: 403, body: { error: "room_quota" } });
    expect(await list(sam).claimOwned("a", "org_t", OFFER), "the same offer again, at the limit").toBe("claimed");
    expect((await rows(sam)).filter((r) => r.id === "a")).toEqual([{ id: "a", offer: OFFER }]);
    await list(sam).dropClaim("a", OFFER);
    expect((await create(sam)).status).toBe(201);
  });

  it("isn't listed as theirs until it is, once, and then leaves the projects they joined", async () => {
    const { p, sam } = await garden();
    expect(await list(sam).claimOwned(p.room, "org_t", OFFER)).toBe("claimed");
    expect(await owned(sam)).toEqual([]);
    expect((await call(sam, "GET", "/api/rooms")).body.rooms).toEqual([]);
    expect((await list(sam).notedProjects()).map((r) => r.room)).toEqual([p.room]);
    for (let i = 0; i < 2; i++) {
      expect(await list(sam).placeOwned(p.room, "org_t")).toBe(true);
      expect(await rows(sam)).toEqual([{ id: p.room, offer: null }]);
      expect(await list(sam).notedRooms()).toEqual([]);
    }
  });

  it("is given back for its own offer alone, and never once the project is theirs", async () => {
    const sam = await person("sam");
    await list(sam).claimOwned("a", "org_t", OFFER);
    await list(sam).dropClaim("a", "offer-2");
    expect(await rows(sam)).toEqual([{ id: "a", offer: OFFER }]);
    await list(sam).dropClaim("a", OFFER);
    expect(await rows(sam)).toEqual([]);
    // One made with no place held for it is listed all the same.
    await list(sam).placeOwned("a", "org_t");
    expect(await list(sam).claimOwned("a", "org_t", OFFER)).toBe("claimed");
    await list(sam).dropClaim("a", OFFER);
    expect(await owned(sam)).toEqual(["a"]);
  });

  it("works in a list stored before places were held, and waking one reads no row", async () => {
    const sam = await person("sam");
    await fill(sam, 3);
    await runInDurableObject(list(sam), (_, ctx) => {
      ctx.storage.sql.exec("ALTER TABLE rooms DROP COLUMN offer");
      ctx.storage.sql.exec("DROP TABLE deletions");
    });
    await runInDurableObject(list(sam), (_, ctx) => ctx.abort("restarted")).catch(() => {});
    expect(await owned(sam)).toEqual(["made-0", "made-1", "made-2"]);
    expect(await list(sam).claimOwned("a", "org_t", OFFER)).toBe("claimed");
    expect((await list(sam).beginDelete()).pending).toEqual([{ room: "a", offer: OFFER }]);
    const asked = await runInDurableObject(list(sam), (_, ctx) => {
      const exec = vi.spyOn(ctx.storage.sql, "exec");
      new Directory(ctx, env as never);
      const cursors = exec.mock.results.map((r, i) => ({ query: String(exec.mock.calls[i][0]), read: r.type === "return" ? (r.value as SqlStorageCursor<never>).rowsRead : 0 }));
      exec.mockRestore();
      return cursors.filter((c) => /offer|ALTER/.test(c.query));
    });
    expect(asked.map((c) => c.query).filter((q) => q.includes("ALTER")), "the column is there by now").toEqual([]);
    expect(asked.find((c) => c.query.includes("LIMIT 0"))).toMatchObject({ read: 0 });
  });
});

describe("deleting an account while a project is being handed to it", () => {
  /** Starts a deletion and returns once it is past its comparison, held until `finish`. */
  const heldDeletion = async (who: Someone, erases: string[]) => {
    let finish = () => {};
    purge = new Promise((done) => { finish = done; });
    const before = purging;
    const deletion = remove(who, erases);
    await vi.waitFor(() => expect(purging).toBe(before + 1));
    purge = null;
    return { deletion, finish };
  };

  it("takes no project from its comparison on, though a second deletion is refused meanwhile", async () => {
    const { p, sam } = await garden();
    const own = (await create(sam)).body.room as string;
    const write = (path: string, body: object) => call(sam, "POST", `/api/projects/${own}${path}`, { id: crypto.randomUUID(), ...body });
    const { body: held } = await write("/import", { tasks: [], first: true });
    expect((await write("/import/finish", held)).status).toBe(200);
    expect((await write("/tasks", { title: "Mine" })).status).toBe(201);

    const first = await heldDeletion(sam, [own]);
    expect(await remove(sam), "from a page that doesn't show the project").toEqual(notConfirmed);
    const claim = await accept(p, sam);
    first.finish();
    expect((await first.deletion).status).toBe(204);
    expect(await lives(p), "a project nobody was shown isn't erased").toBe(true);
    expect(claim).toBe("going");
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + DELETION_MS + 1);
    expect(await list(sam).claimOwned(p.room, "org_t", OFFER), "nor ever, once the account is gone").toBe("going");
    expect(await list(sam).placeOwned(p.room, "org_t")).toBe(false);
    expect(await owned(sam)).toEqual([own]);
  });

  it("can take one again after a refused deletion, or an hour after one that failed", async () => {
    const { p, sam } = await garden();
    await accept(p, sam);
    expect(await remove(sam)).toEqual(notConfirmed);
    expect(await list(sam).claimOwned("a", "org_t", OFFER)).toBe("claimed");
    vi.mocked(globalThis.fetch).mockImplementation(async () => new Response(null, { status: 500 }));
    expect(await remove(sam, [p.room])).toEqual({ status: 502, body: { error: "memory_purge_failed" } });
    expect(await list(sam).claimOwned("b", "org_t", OFFER)).toBe("going");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + DELETION_MS - 60_000);
    expect(await list(sam).claimOwned("b", "org_t", OFFER)).toBe("going");
    clock.mockReturnValue(now + DELETION_MS + 1);
    expect(await list(sam).claimOwned("b", "org_t", OFFER)).toBe("claimed");
  });

  it("has to name a project that became theirs before their list said so", async () => {
    const { p, sam } = await garden();
    await list(sam).claimOwned(p.room, "org_t", OFFER);
    await handOver(p, sam);
    expect(await remove(sam)).toEqual(notConfirmed);
    expect(await lives(p)).toBe(true);
    expect((await call(sam, "GET", "/api/account/projects")).body.projects).toMatchObject([{ project: p.room }]);
    expect((await remove(sam, [p.room])).status).toBe(204);
    expect(await lives(p)).toBe(false);
  });

  it("gives back the place for one that didn't, and leaves that project alone", async () => {
    const { p, sam } = await garden();
    await list(sam).claimOwned(p.room, "org_t", OFFER);
    expect((await remove(sam)).status).toBe(204);
    expect(await rows(sam)).toEqual([]);
    expect(await lives(p)).toBe(true);
  });

  it("stops, deleting nothing, when that project can't be asked", async () => {
    const { p, sam } = await garden();
    await list(sam).claimOwned(p.room, "org_t", OFFER);
    const room = await runInDurableObject(p.stub, (r) => Object.getPrototypeOf(r) as { endOfferTo(user: string): Promise<string> });
    vi.spyOn(room, "endOfferTo").mockRejectedValueOnce(new Error("down"));
    expect(await remove(sam)).toEqual({ status: 503, body: { error: "projects_unavailable" } });
    expect(await rows(sam)).toEqual([{ id: p.room, offer: OFFER }]);
    expect((await p.api(sam, "GET", "/tasks")).status).toBe(200);
    expect(await list(sam).claimOwned(p.room, "org_t", OFFER), "nothing was deleted, so nothing is held up").toBe("claimed");
  });
});
