import { afterEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(async () => null), render: vi.fn(), state: { role: "host", joined: null as object | null } }));
vi.mock("./app", () => app);
vi.mock("./signin", () => ({ signedInPerson: () => ({ user_id: "me", name: "Ana", ring: "#a61b1b" }) }));
vi.mock("./role", () => ({ isGuestIn: () => app.state.role === "guest", joinedIn: () => app.state.joined ?? undefined }));
vi.mock("./room", () => ({ admittedMembers: () => [], roomMembers: () => [{ id: "m1", name: "Sam", ring: "#0284c7" }, { id: "m2", name: "Kim" }] }));

const { ringIn } = await import("./people");
const { ringFor } = await import("./ringLogic");
const p = { id: "p" } as never;

afterEach(() => { app.state.role = "host"; app.state.joined = null; });

describe("the colour someone is drawn in", () => {
  it("is the one they chose, as the host's room has it", () => {
    expect(ringIn(p, { id: "m1", name: "An old name" })).toBe("var(--ring-sky)");
    expect(ringIn(p, { id: "m2", name: "Kim" })).toBe(ringFor({ id: "m2", name: "Kim" }));
    expect(ringIn(p, { name: "Zed" })).toBe(ringFor({ name: "Zed" }));
  });

  it("is the same in an invited person's window, from what the host sends", () => {
    app.state.role = "guest";
    app.state.joined = { member: "me", host_id: "h", host: { name: "Dan", ring: "#92400e" }, rings: { m1: "#0284c7", me: "#7c3aed" } };
    expect(ringIn(p, { id: "m1", name: "Sam" })).toBe("var(--ring-sky)");
    expect(ringIn(p, { id: "h", name: "An old name" })).toBe("var(--ring-brown)");
    // The host as an agent's owner comes without an id.
    expect(ringIn(p, { name: "Dan" })).toBe("var(--ring-brown)");
    expect(ringIn(p, { id: "m3", name: "Dan" })).toBe(ringFor({ id: "m3", name: "Dan" }));
    // Their own as it is now, not as the host last heard.
    expect(ringIn(p, { id: "me", name: "Ana" })).toBe("#a61b1b");
  });

  it("falls back to the one they start with when the host's Yoke is older", () => {
    app.state.role = "guest";
    app.state.joined = { member: "me", host_id: "h", host: null };
    expect(ringIn(p, { id: "m1", name: "Sam" })).toBe(ringFor({ id: "m1", name: "Sam" }));
  });
});
