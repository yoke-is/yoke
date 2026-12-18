// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), state: { role: "host", joined: null as unknown, projects: [] as unknown[] } }));
vi.mock("../app", () => app);
const room = vi.hoisted(() => ({ members: null as unknown, shared: false }));
vi.mock("../room", () => ({ roomMembers: () => room.members, isShared: () => room.shared }));
const dm = vi.hoisted(() => ({ lists: new Map<string, unknown>(), openDm: vi.fn() }));
vi.mock("../dm", () => ({ dmLists: dm.lists, openDm: dm.openDm }));
vi.mock("../role", () => ({ isGuestIn: () => app.state.role === "guest" }));

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const sam = { id: "g1", name: "Sam", role: "guest" as const };

describe("person pill", () => {
  it("opens a card with the person's photo, name and role, and closes on Escape", async () => {
    const { personPill } = await import("./personPill");
    room.members = [{ id: "g1", name: "Sam Lee", photo: "https://img.clerk.com/sam", admitted: true, role: "collaborator" }];
    const closed = personPill(p as never, sam, "p:m1");
    expect(closed.querySelector(".person-card")).toBeNull();
    const pill = closed.querySelector<HTMLButtonElement>(".person-pill")!;
    expect(pill.textContent).toBe("Sam Lee");
    expect(pill.getAttribute("aria-expanded")).toBe("false");
    pill.click();
    expect(app.render).toHaveBeenCalled();
    const open = personPill(p as never, sam, "p:m1");
    document.body.replaceChildren(open);
    const card = open.querySelector(".person-card")!;
    expect(card.getAttribute("role")).toBe("dialog");
    expect(card.textContent).toBe("SLSam LeeCollaborator, invited");
    // The photo loads from its address through the app; until then the avatar shows initials.
    expect(card.querySelector(".member-avatar")?.textContent).toBe("SL");
    expect(personPill(p as never, sam, "p:m2").querySelector(".person-card")).toBeNull();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(personPill(p as never, sam, "p:m1").querySelector(".person-card")).toBeNull();
  });

  it("in an invited person's window, shows the host from what the room gave it", async () => {
    const { personPill } = await import("./personPill");
    app.state.role = "guest";
    app.state.joined = { host: { name: "DROdio", photo: null } };
    room.members = [{ id: "g1", name: "Should not be read", admitted: true }];
    const pill = personPill(p as never, { name: "", role: "host" }, "p:h1");
    pill.querySelector<HTMLButtonElement>(".person-pill")!.click();
    const card = personPill(p as never, { name: "", role: "host" }, "p:h1").querySelector(".person-card")!;
    expect(card.textContent).toContain("DROdioOwner, runs this project");
    app.state.role = "host";
  });

  it("offers Message to someone let in to a shared project, and opens that conversation", async () => {
    const { messageTarget, personPill } = await import("./personPill");
    app.state.role = "host";
    app.state.joined = null;
    room.members = [{ id: "g1", name: "Sam Lee", admitted: true, role: "collaborator" }];
    // Not shared: no one to write to.
    room.shared = false;
    expect(messageTarget(p as never, sam, null)).toBeNull();
    room.shared = true;
    expect(messageTarget(p as never, sam, null)).toBe("g1");
    // Not let in, gone, or the host themselves.
    expect(messageTarget(p as never, sam, "Waiting to be let in.")).toBeNull();
    expect(messageTarget(p as never, { name: "", role: "host" }, null)).toBeNull();
    personPill(p as never, sam, "p:dm").querySelector<HTMLButtonElement>(".person-pill")!.click();
    const card = personPill(p as never, sam, "p:dm");
    card.querySelector<HTMLButtonElement>(".person-message")!.click();
    expect(dm.openDm).toHaveBeenCalledWith("p", "g1");
  });

  it("in an invited person's window, writes to the host by the id the relay named, never to themselves", async () => {
    const { messageTarget } = await import("./personPill");
    app.state.role = "guest";
    app.state.joined = { member: "me", host_id: "h1", access: "collaborator", host: { name: "DROdio" } };
    expect(messageTarget(p as never, { name: "DROdio", role: "host" }, null)).toBe("h1");
    expect(messageTarget(p as never, { id: "me", name: "Me", role: "guest" }, null)).toBeNull();
    // A host on an older relay has no id yet: nothing to write to.
    app.state.joined = { member: "me", access: "collaborator" };
    expect(messageTarget(p as never, { name: "DROdio", role: "host" }, null)).toBeNull();
  });

  it("lets a Viewer answer a conversation but not start one", async () => {
    const { messageTarget } = await import("./personPill");
    app.state.role = "guest";
    app.state.joined = { member: "me", host_id: "h1", access: "viewer" };
    dm.lists.clear();
    expect(messageTarget(p as never, sam, null)).toBeNull();
    dm.lists.set("p", { me: "me", conversations: [{ with: "g1", last: { from: "g1" }, unread: 1 }] });
    expect(messageTarget(p as never, sam, null)).toBe("g1");
  });
});
