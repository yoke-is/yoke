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
  it("shows the beads that cite a message as pills under its reply, instead of Not filed yet", async () => {
    const { chat, noteBeads } = await import("../chat");
    const { chatView } = await import("./chatView");
    app.state.projects = [p];
    const bead = (id: string, description: string) => ({ id, title: id, description, status: "in_progress", issue_type: "task", priority: 1, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null });
    noteBeads("p", [bead("yoke-7k2", "DROdio (Yoke msg 01M9MAJBPEPKKS6V7RJBGMYF46): faster board"), bead("yoke-8aa", "Split from yoke-7k2 (Yoke msg 01M9MAJBPEPKKS6V7RJBGMYF46)")]);
    chat.threads.set("p", [
      { type: "sent", id: "01M9MAJBPEPKKS6V7RJBGMYF46", at: 1, text: "Make the board load faster please", to: "p", label: "Concierge" },
      { type: "reply", id: "01M9MAJBPEPKKS6V7RJBGMYF46", at: 2, file: "m1.md", seq: null, is_final: true, text: "On it: yoke-8aa first, then the rest." },
    ]);
    try {
      const view = chatView(p as never);
      expect(view.querySelectorAll(".not-filed").length).toBe(0);
      const filed = view.querySelector(".filed")!;
      // Only the bead the reply doesn't already show; it's a pill that opens the card.
      expect([...filed.querySelectorAll(".bead-pill")].map((b) => b.textContent)).toEqual(["yoke-7k2"]);
      expect(filed.previousElementSibling?.textContent).toContain("On it:");
      // A cited message whose reply names every citing bead gets no line.
      chat.threads.set("p", [
        { type: "sent", id: "01M9MAJBPEPKKS6V7RJBGMYF46", at: 1, text: "Make the board load faster please", to: "p", label: "Concierge" },
        { type: "reply", id: "01M9MAJBPEPKKS6V7RJBGMYF46", at: 2, file: "m1.md", seq: null, is_final: true, text: "Filed yoke-7k2 and yoke-8aa." },
      ]);
      expect(chatView(p as never).querySelector(".filed")).toBeNull();
      // An answered ask no bead cites still reads "Not filed yet".
      chat.threads.set("p", [
        { type: "sent", id: "01M9MAJBPEPKKS6V7RJBGMYF47", at: 1, text: "Make the board load faster please", to: "p", label: "Concierge" },
        { type: "reply", id: "01M9MAJBPEPKKS6V7RJBGMYF47", at: 2, file: "m2.md", seq: null, is_final: true, text: "Done, it pages now." },
      ]);
      expect(chatView(p as never).querySelectorAll(".not-filed").length).toBe(1);
      // Nor does one still waiting for its answer.
      chat.threads.set("p", [{ type: "sent", id: "01M9MAJBPEPKKS6V7RJBGMYF46", at: Date.now(), text: "Make the board load faster please", to: "p", label: "Concierge" }]);
      expect(chatView(p as never).querySelector(".filed")).toBeNull();
    } finally {
      noteBeads("p", []);
    }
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
