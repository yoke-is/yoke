// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = { call: vi.fn(async () => []), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };

describe("not filed yet", () => {
  it("marks the answered ask with no bead and not the one that names one", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    app.state.projects = [p];
    chat.beadIds.set("p", new Set(["yoke-7k2"]));
    chat.threads.set("p", [
      { type: "sent", id: "m1", at: 1, text: "Make the board load faster please", to: "p", label: "Concierge" },
      { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: "Done, it pages now." },
      { type: "sent", id: "m2", at: 3, text: "Add a dark mode to the app", to: "p", label: "Concierge" },
      { type: "reply", id: "m2", at: 4, file: "m2.md", seq: null, is_final: true, text: "Filed as yoke-7k2." },
    ]);
    const marks = [...chatView(p as never).querySelectorAll(".not-filed")];
    expect(marks.map((m) => m.textContent)).toEqual(["Not filed yet"]);
    expect(marks[0].previousElementSibling?.textContent).toContain("Done, it pages now.");
  });
  it("waits for the project's bead ids, and marks only the viewer's own asks", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    app.state.projects = [p];
    const guest = { role: "guest", id: "g1", name: "Pat" };
    chat.threads.set("p", [
      { type: "sent", id: "m1", at: 1, text: "Make the board load faster please", to: "p", label: "Concierge" },
      { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: "Done, it pages now." },
      { type: "sent", id: "m2", at: 3, text: "Add a dark mode to the app", to: "p", label: "Concierge", author: guest },
      { type: "reply", id: "m2", at: 4, file: "m2.md", seq: null, is_final: true, text: "Done, it is dark now." },
    ] as never);
    chat.beadIds.delete("p");
    expect(chatView(p as never).querySelectorAll(".not-filed").length).toBe(0);
    chat.beadIds.set("p", new Set(["yoke-7k2"]));
    const marks = [...chatView(p as never).querySelectorAll(".not-filed")];
    expect(marks.length).toBe(1);
    expect(marks[0].previousElementSibling?.textContent).toContain("Done, it pages now.");
  });
});
