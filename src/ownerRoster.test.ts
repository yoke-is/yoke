// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), setMode: vi.fn(), state: { role: "guest", joined: [] as unknown[], projects: [] as unknown[], mode: { kind: "view" } } }));
vi.mock("./app", () => app);
const platform = vi.hoisted(() => ({ browser: false }));
vi.mock("./platform", () => ({ get browserGuest() { return platform.browser; } }));
vi.mock("./chat", () => ({ chat: { threads: new Map(), viewer: { name: "", role: "host" } }, threadTurns: () => [], writableAgents: () => new Set(), beadPriority: () => null }));
vi.mock("./room", () => ({ roomMembers: () => null, isShared: () => true }));
vi.mock("./dm", () => ({ dmLists: new Map(), openDm: vi.fn() }));
vi.mock("./components/chatView", () => ({ showInChat: vi.fn(), showAnswerInChat: vi.fn(), knownMentions: () => [] }));
vi.mock("./components/hands", () => ({ handsIn: () => [], handsTaskIds: () => new Set() }));
vi.mock("./components/libraryView", () => ({ libraryItemsIn: () => [], libraryTile: vi.fn() }));
vi.mock("./components/beadChip", () => ({ beadChip: vi.fn() }));
vi.mock("./components/needsYouTasks", () => ({ needsYouTasks: () => [] }));

const p = { id: "r", name: "Yoke" } as never;
const kim = { id: "kim", name: "Kim Lee", role: "guest" as const };
const zoe = { id: "zoe", name: "Zoe", role: "guest" as const };
const PHOTO = "https://img.clerk.com/kim";
const list = [{ id: "me", name: "Sam", admitted: true, role: "owner" }, { id: "kim", name: "Kim Lee", admitted: false, role: "viewer", photo: PHOTO }];
const joined = (over: object = {}) => ({ room: "r", member: "me", name: "Sam", connected: true, host_online: true, admitted: true, access: "owner", removed: false, host: { name: "Marlow" }, ...over });
const settle = () => vi.advanceTimersByTimeAsync(0);
const asks = () => app.call.mock.calls.filter(([cmd]) => cmd === "guest_members").length;

let factsIn: typeof import("./components/personPanel").factsIn;
beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ now: 1_000_000 });
  app.call.mockReset().mockResolvedValue(list);
  app.state.joined = [joined()];
  ({ factsIn } = await import("./components/personPanel"));
});
afterEach(() => vi.useRealTimers());

it("gives an invited person their own role in their window, which isn't told anyone else's", () => {
  app.state.joined = [joined({ access: "viewer" })];
  expect(factsIn(p, { id: "me", name: "Sam", role: "guest" }).role).toBe("Viewer");
  expect(factsIn(p, kim).role).toBeNull();
});

describe("another invited person's photo", () => {
  it("shows in an invited Owner's window once the host's app has answered, asked for once", async () => {
    expect(factsIn(p, kim).photo).toBeNull();
    factsIn(p, kim);
    await settle();
    expect(app.render).toHaveBeenCalled();
    // The list may be old by now, so it says nothing of their role or whether they are let in.
    expect(factsIn(p, kim)).toEqual({ name: "Kim Lee", role: null, photo: PHOTO, id: kim.id, note: null });
    expect(app.call.mock.calls).toEqual([["guest_members", { id: "r", act: "list" }]]);
  });

  it("stays initials for a Collaborator, a Viewer and an Owner not let in, who never ask", async () => {
    for (const over of [{ access: "collaborator" }, { access: "viewer" }, { admitted: false }, { removed: true }]) {
      app.state.joined = [joined(over)];
      factsIn(p, kim);
      await settle();
      expect(factsIn(p, kim).photo).toBeNull();
    }
    expect(app.call).not.toHaveBeenCalled();
  });

  it("goes by the project it is shown in, for someone in two", async () => {
    const q = { id: "r2", name: "Site" } as never;
    app.call.mockImplementation(async (_: string, { id }: { id: string }) => [{ ...list[1], photo: `${PHOTO}-${id}` }]);
    // The first project's owner is away; the second's answers.
    app.state.joined = [joined({ host_online: false }), joined({ room: "r2", member: "me2" })];
    factsIn(p, kim);
    factsIn(q, kim);
    await settle();
    expect(app.call.mock.calls).toEqual([["guest_members", { id: "r2", act: "list" }]]);
    expect(factsIn(p, kim).photo).toBeNull();
    expect(factsIn(q, kim).photo).toBe("https://img.clerk.com/kim-r2");
  });

  it("goes when an Owner who had the list becomes a Collaborator", async () => {
    factsIn(p, kim);
    await settle();
    app.state.joined = [joined({ access: "collaborator" })];
    expect(factsIn(p, kim).photo).toBeNull();
  });

  it("asks again for someone the list lacks, once, and never says they left", async () => {
    factsIn(p, kim);
    await settle();
    for (let i = 0; i < 3; i++) {
      expect(factsIn(p, zoe)).toEqual({ name: "Zoe", role: null, photo: null, id: zoe.id, note: null });
      await settle();
    }
    expect(asks()).toBe(2);
  });

  it("asks once for several people the list lacks, drawn together", async () => {
    const gone = ["zoe", "ann", "bob"].map((id) => ({ id, name: id, role: "guest" as const }));
    for (let i = 0; i < 4; i++) {
      for (const who of gone) factsIn(p, who);
      await settle();
    }
    expect(asks()).toBe(1);
  });

  it("isn't asked for in the browser, which can't show members' photos", async () => {
    platform.browser = true;
    try {
      factsIn(p, kim);
      await settle();
      expect(factsIn(p, kim).photo).toBeNull();
      expect(app.call).not.toHaveBeenCalled();
    } finally {
      platform.browser = false;
    }
  });

  it("waits a minute after a failed ask, and doesn't ask while the owner's Yoke is offline", async () => {
    app.state.joined = [joined({ host_online: false })];
    factsIn(p, kim);
    expect(asks()).toBe(0);
    app.state.joined = [joined()];
    app.call.mockRejectedValueOnce({ message: "The project owner's Yoke didn't answer." });
    factsIn(p, kim);
    await settle();
    vi.setSystemTime(1_059_000);
    factsIn(p, kim);
    expect(asks()).toBe(1);
    vi.setSystemTime(1_060_000);
    factsIn(p, kim);
    await settle();
    expect(asks()).toBe(2);
    expect(factsIn(p, kim).photo).toBe(PHOTO);
  });

  it("uses the list Share or People read, and keeps one signed-in person's from another", async () => {
    const { askMembers } = await import("./ownerRoster");
    await askMembers("r", "list");
    expect(factsIn(p, kim).photo).toBe(PHOTO);
    expect(asks()).toBe(1);
    app.state.joined = [joined({ member: "other" })];
    expect(factsIn(p, kim).photo).toBeNull();
  });
});
