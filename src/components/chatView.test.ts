// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };

describe("the thread's prompt rail", () => {
  it("is the same rail from one render to the next, so a scrub on it survives", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    app.state.projects = [p];
    chat.threads.set("p", [{ type: "sent", id: "m1", at: 1, text: "first", to: "p", label: "Concierge" }]);
    const rail = chatView(p as never).querySelector(".rail");
    chat.threads.set("p", [...chat.threads.get("p")!, { type: "sent", id: "m2", at: 2, text: "second", to: "p", label: "Concierge" }]);
    expect(chatView(p as never).querySelector(".rail")).toBe(rail);
    expect(chatView({ ...p, id: "q" } as never).querySelector(".rail")).not.toBe(rail);
  });
});
