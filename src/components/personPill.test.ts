// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), state: { role: "host", joined: null as unknown, projects: [] as unknown[] } }));
vi.mock("../app", () => app);
const room = vi.hoisted(() => ({ members: null as unknown }));
vi.mock("../room", () => ({ roomMembers: () => room.members }));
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
});
