// Projects made in the browser: whoever their creator invites can join, whatever team they are on. Made by
// the web app's own `create`, and as it made them before it asked for that.
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BASE, call, joinTeam, mockClerk, person, project, requestId, socket, type Msg, type Someone } from "./projectFixture";

/** The part of `src/web/project.ts` used here. Its own types need a browser's, which this folder checks without. */
interface WebApp { ProjectApi: new (env: { fetch: typeof fetch; token: () => Promise<string> }, relay: string) => { create(name: string): Promise<string> } }
// @ts-expect-error Vite's own, in place of an import that would check the web app's types here.
const webApp: Record<string, () => Promise<WebApp>> = import.meta.glob("../../src/web/project.ts");

let from = 0;

beforeEach(() => {
  mockClerk();
  // Everyone's own team, which Clerk already has, and Memory's answer to a deleted account.
  const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://sparkle.test/")) return new Response(null, { status: 204 });
    const user = /\/v1\/users\/(\w+)\/organization_memberships/.exec(url)?.[1];
    return user ? Response.json({ data: [{ role: "org:admin", organization: { id: `org_${user}`, name: "Yoke project", created_at: 1 } }] }) : answer(input, init);
  });
});
afterEach(() => { vi.restoreAllMocks(); });

const stub = (room: string) => env.ROOMS.get(env.ROOMS.idFromName(room));
const scope = (room: string) => runInDurableObject(stub(room), (_, ctx) => ctx.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'guest_scope'").toArray()[0]?.v);
/** The room starts again, as it does after a deploy. */
const restart = (room: string) => runInDurableObject(stub(room), (_, ctx) => ctx.abort("restarted")).catch(() => {});
const list = async (who: Someone) => (await call(who, "GET", "/api/projects")).body;

/** `older`: as a web app from before this sent it. */
async function made(host: Someone, older = false): Promise<string> {
  joinTeam(`org_${host.user}`, host);
  const { ProjectApi } = await Object.values(webApp)[0]();
  const send = async (url: string, init: RequestInit = {}) => {
    const { guest_scope, ...body } = JSON.parse(String(init.body)) as Msg;
    return SELF.fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), "cf-connecting-ip": `203.0.113.${++from}` }, body: JSON.stringify(older ? body : { ...body, guest_scope }) });
  };
  return new ProjectApi({ fetch: send as typeof fetch, token: async () => host.token }, BASE).create("Garden");
}

const ways: Record<string, (host: Someone) => Promise<string>> = {
  "made in the browser": (host) => made(host),
  "made by an older web app tab": (host) => made(host, true),
  "made in the browser before this relay": async (host) => {
    const room = await made(host, true);
    // One in use, with a task and a channel of its own.
    for (const [path, body] of [["tasks", { title: "Dig" }], ["channels", { name: "Beds" }]] as const) {
      expect((await call(host, "POST", `/api/projects/${room}/${path}`, { id: requestId(), ...body })).status).toBe(201);
    }
    await runInDurableObject(stub(room), (_, ctx) => void ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'guest_scope'"));
    await restart(room);
    return room;
  },
};

describe.each(Object.entries(ways))("a project %s", (_, make) => {
  const start = async () => {
    const [dana, sam] = [await person("dana"), await person("sam")];
    const room = await make(dana);
    const api = (who: Someone, method: string, path: string, body?: Msg) => call(who, method, `/api/projects/${room}${path}`, body && { id: requestId(), ...body });
    const link = async (role: string) => (await call(dana, "POST", `/api/rooms/${room}/invites`, { role, reusable: true })).body.secret as string;
    const open = (who: Someone, invite: string) => call(who, "POST", `/api/rooms/${room}/redeem`, { invite });
    return { dana, sam, room, api, link, open };
  };

  it("lets in someone from another team by an emailed invite, who then works in it at their role", async () => {
    const { dana, sam, room, api } = await start();
    expect((await api(dana, "POST", "/invites", { email: `${sam.user}@example.com`, role: "viewer" })).status).toBe(201);
    expect((await list(sam)).invites).toMatchObject([{ project: room, name: "Garden", role: "viewer" }]);
    expect(await api(sam, "POST", "/join", {})).toMatchObject({ status: 201, body: { role: "viewer", admitted: true } });
    expect(await list(sam)).toMatchObject({ projects: [{ project: room, name: "Garden", role: "viewer", admitted: true }], invites: [] });
    expect((await list(dana)).projects).toMatchObject([{ project: room, role: "owner" }]);
    expect((await api(sam, "GET", "/members")).body.members.map((m: Msg) => [m.id, m.role])).toEqual([[dana.user, "owner"], [sam.user, "viewer"]]);
    expect(await api(sam, "POST", "/messages", { text: "hi" })).toEqual({ status: 403, body: { error: "viewer" } });
    const live = await socket(room, sam);
    expect(await live.until((m) => m.type === "hello")).toMatchObject({ role: "viewer", admitted: true });
  });

  it("lets them in by a reusable link, and keeps out a removed person and a private channel's outsiders", async () => {
    const { dana, sam, api, link, open } = await start();
    expect(await open(sam, await link("collaborator"))).toMatchObject({ status: 201, body: { role: "collaborator", admitted: true } });
    expect((await api(sam, "POST", "/messages", { text: "hi" })).status).toBe(201);
    expect((await api(dana, "POST", "/channels", { name: "Money", people: [dana.user] })).status).toBe(201);
    expect((await api(sam, "GET", "/channels")).body.channels.map((c: Msg) => c.name)).not.toContain("Money");
    expect((await api(dana, "DELETE", `/members/${sam.user}`, {})).status).toBe(204);
    expect(await api(sam, "GET", "/tasks")).toEqual({ status: 403, body: { error: "not_member" } });
  });

  it("lets in nobody who wasn't invited", async () => {
    const { dana, sam, room, api, open } = await start();
    await api(dana, "POST", "/invites", { email: `${sam.user}@example.com` });
    const eve = await person("eve");
    expect(await api(eve, "POST", "/join", {})).toEqual({ status: 403, body: { error: "not_invited" } });
    expect(await open(eve, "made-up")).toEqual({ status: 403, body: { error: "invite_used_or_unknown" } });
    for (const path of ["/tasks", "/members", "/channels"]) expect(await api(eve, "GET", path)).toEqual({ status: 403, body: { error: "not_member" } });
    expect(await list(eve)).toEqual({ projects: [], invites: [] });
    const live = await socket(room, eve);
    expect(await live.closed).toBe(4001);
  });

  it("forgets someone who joined when they delete their account", async () => {
    const { dana, sam, api, link, open } = await start();
    expect((await open(sam, await link("collaborator"))).status).toBe(201);
    expect((await call(sam, "DELETE", "/api/account")).status).toBe(204);
    expect((await api(dana, "GET", "/members")).body.members.map((m: Msg) => m.id)).toEqual([dana.user]);
    expect(await api(sam, "GET", "/tasks")).toEqual({ status: 403, body: { error: "not_member" } });
  });
});

describe("an older team's project moved here from a Mac", () => {
  const outsider = async (p: Awaited<ReturnType<typeof project>>) => {
    const sam = await person("sam");
    await p.invite(`${sam.user}@example.com`);
    const { body: link } = await p.rooms("POST", "/invites", { reusable: true });
    expect(await p.api(sam, "POST", "/join")).toEqual({ status: 403, body: { error: "not_member" } });
    expect(await call(sam, "POST", `/api/rooms/${p.room}/redeem`, { invite: link.secret })).toEqual({ status: 403, body: { error: "not_member" } });
    expect(await scope(p.room)).toBeUndefined();
  };

  it("stays its team's alone, with nothing in its tracker and after a restart", async () => {
    const p = await project({ team: true });
    await outsider(p);
    await restart(p.room);
    await outsider(p);
  });

  it("stays its team's alone by its tasks' own ids, were its Mac never seen here", async () => {
    const p = await project({ team: true, moved: false });
    await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'host_app'"));
    await p.move([{ id: "garden-1", title: "Dig" }]);
    await restart(p.room);
    await outsider(p);
  });

  it("stays its team's alone while it is still on the Mac", async () => {
    // One its Mac's app last used before the room kept a mark of that.
    const p = await project({ team: true, moved: false });
    await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'host_app'"));
    await restart(p.room);
    expect(await scope(p.room)).toBeUndefined();
  });
});
