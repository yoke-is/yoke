import { afterEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ state: { role: "host", joined: [] as unknown[], selected: null as string | null, projects: [{ id: "own" }, { id: "room" }] } }));
vi.mock("./app", () => app);
const HOST = { name: "", role: "host" };
vi.mock("./chat", () => ({ chat: { viewer: HOST } }));
const { accessIn, admittedOwner, guestHere, guestShutOut, isGuestIn, ownProjects, roleIn, viewerIn } = await import("./role");

const joined = { room: "room", member: "user_ana", name: "Ana Lee" };
const is = (role: string, rooms: unknown[], selected: string | null = null) => Object.assign(app.state, { role, joined: rooms, selected });
afterEach(() => is("host", []));

describe("what this Mac is in a project", () => {
  it("is a host in its own and a guest in the one it joined", () => {
    is("host", [joined]);
    expect([roleIn("own"), roleIn("room")]).toEqual(["host", "guest"]);
    expect(ownProjects().map((p) => p.id)).toEqual(["own"]);
    // Nothing named, as on Settings: the Mac's own.
    expect([isGuestIn(null), isGuestIn(undefined), isGuestIn("")]).toEqual([false, false, false]);
  });

  it("is a host everywhere until it joins one", () => {
    expect([roleIn("own"), roleIn("room")]).toEqual(["host", "host"]);
    expect(ownProjects()).toHaveLength(2);
  });

  it("is a guest everywhere when it hosts nothing, and neither before that is chosen", () => {
    is("guest", [joined]);
    expect([roleIn("own"), roleIn("room"), roleIn(null)]).toEqual(["guest", "guest", "guest"]);
    expect(ownProjects()).toEqual([]);
    is("fresh", []);
    expect(roleIn("own")).toBe("fresh");
  });

  it("follows the project on screen", () => {
    is("host", [joined], "own");
    expect(guestHere()).toBe(false);
    is("host", [joined], "room");
    expect(guestHere()).toBe(true);
  });

  it("knows the person by their room name only in the project they joined", () => {
    is("host", [joined]);
    expect(viewerIn("own")).toBe(HOST);
    expect(viewerIn("room")).toEqual({ id: "user_ana", name: "Ana Lee", role: "guest" });
  });

  it("is what each of several joined rooms says, never what another one does", () => {
    const owner = { ...joined, access: "owner", admitted: true };
    const viewer = { room: "own", member: "user_ana2", name: "Ana V", access: "viewer", admitted: true, removed: true };
    for (const rooms of [[owner, viewer], [viewer, owner]]) for (const role of ["host", "guest"]) {
      is(role, rooms);
      expect([accessIn("room"), accessIn("own")]).toEqual(["owner", "viewer"]);
      expect([admittedOwner("room"), admittedOwner("own")]).toEqual([owner, null]);
      expect([guestShutOut("room"), guestShutOut("own")]).toEqual([false, true]);
      expect([viewerIn("room").name, viewerIn("own").name]).toEqual(["Ana Lee", "Ana V"]);
    }
  });
});
