// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), state: { role: "host", joined: [] as unknown[], projects: [] as unknown[] } }));
vi.mock("../app", () => app);
const room = vi.hoisted(() => ({ members: null as unknown, shared: false }));
vi.mock("../room", () => ({ roomMembers: () => room.members, isShared: () => room.shared }));
const dm = vi.hoisted(() => ({ lists: new Map<string, unknown>(), openDm: vi.fn() }));
vi.mock("../dm", () => ({ dmLists: dm.lists, openDm: dm.openDm }));

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const sam = { id: "g1", name: "Sam", role: "guest" as const };

vi.mock("../role", () => ({ admittedOwner: () => null, joinedIn: (id: string) => (app.state.joined as { room: string }[]).find((v) => v.room === id), isGuestIn: () => app.state.role === "guest", featuresIn: () => ({ library: false }) }));
// The panel's sections read the chat, the Inbox's lists and the Library, which these tests don't.
vi.mock("../chat", () => ({ chat: { threads: new Map() }, threadTurns: () => [], writableAgents: () => new Set(), beadPriority: () => null }));
vi.mock("./chatView", () => ({ showInChat: vi.fn(), showAnswerInChat: vi.fn() }));
vi.mock("./hands", () => ({ handsIn: () => [], handsItems: () => [], handsTaskIds: () => new Set() }));
vi.mock("./libraryView", () => ({ libraryItemsIn: () => [], libraryTile: vi.fn() }));
vi.mock("./beadChip", () => ({ beadChip: vi.fn() }));
vi.mock("./needsYouTasks", () => ({ needsYouTasks: () => [] }));

describe("person pill", () => {
  it("opens the person's side panel, and closes it when pressed again", async () => {
    const { personPill } = await import("./personPill");
    const { personPanelOpen } = await import("./personPanel");
    room.members = [{ id: "g1", name: "Sam Lee", photo: "https://img.clerk.com/sam", admitted: true, role: "collaborator" }];
    const pill = personPill(p as never, sam);
    expect(pill.textContent).toBe("Sam Lee");
    expect(pill.getAttribute("aria-pressed")).toBe("false");
    pill.click();
    expect(app.render).toHaveBeenCalled();
    expect(personPanelOpen("p", sam)).toBe(true);
    expect(personPill(p as never, sam).getAttribute("aria-pressed")).toBe("true");
    // Another person's pill names someone else; their panel isn't open.
    expect(personPanelOpen("p", { id: "g2", name: "Ana", role: "guest" })).toBe(false);
    personPill(p as never, sam).click();
    expect(personPanelOpen("p", sam)).toBe(false);
  });

  it("in an invited person's window, names the host from what the room gave it", async () => {
    const { personPill } = await import("./personPill");
    app.state.role = "guest";
    app.state.joined = [{ room: "p", host: { name: "DROdio", photo: null } }];
    room.members = [{ id: "g1", name: "Should not be read", admitted: true }];
    expect(personPill(p as never, { name: "", role: "host" }).textContent).toBe("DROdio");
    app.state.role = "host";
  });

  it("offers Message to someone let in to a shared project", async () => {
    const { messageTarget } = await import("./personPill");
    app.state.role = "host";
    app.state.joined = [];
    room.members = [{ id: "g1", name: "Sam Lee", admitted: true, role: "collaborator" }];
    // Not shared: no one to write to.
    room.shared = false;
    expect(messageTarget(p as never, sam, null)).toBeNull();
    room.shared = true;
    expect(messageTarget(p as never, sam, null)).toBe("g1");
    // Not let in, gone, or the host themselves.
    expect(messageTarget(p as never, sam, "Waiting to be let in.")).toBeNull();
    expect(messageTarget(p as never, { name: "", role: "host" }, null)).toBeNull();
  });

  it("in an invited person's window, writes to the host by the id the relay named, never to themselves", async () => {
    const { messageTarget } = await import("./personPill");
    app.state.role = "guest";
    app.state.joined = [{ room: "p", member: "me", host_id: "h1", access: "collaborator", host: { name: "DROdio" } }];
    expect(messageTarget(p as never, { name: "DROdio", role: "host" }, null)).toBe("h1");
    expect(messageTarget(p as never, { id: "me", name: "Me", role: "guest" }, null)).toBeNull();
    // A host on an older relay has no id yet: nothing to write to.
    app.state.joined = [{ room: "p", member: "me", access: "collaborator" }];
    expect(messageTarget(p as never, { name: "DROdio", role: "host" }, null)).toBeNull();
  });

  it("lets a Viewer answer a conversation but not start one", async () => {
    const { messageTarget } = await import("./personPill");
    app.state.role = "guest";
    app.state.joined = [{ room: "p", member: "me", host_id: "h1", access: "viewer" }];
    dm.lists.clear();
    expect(messageTarget(p as never, sam, null)).toBeNull();
    dm.lists.set("p", { me: "me", conversations: [{ with: "g1", last: { from: "g1" }, unread: 1 }] });
    expect(messageTarget(p as never, sam, null)).toBe("g1");
  });
});
