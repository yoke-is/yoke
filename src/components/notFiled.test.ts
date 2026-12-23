// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = { call: vi.fn(async () => []), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", view: "chat", mode: { kind: "view" }, projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };

describe("not filed yet", () => {
  it("marks the answered ask with no bead and not the one that names one", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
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
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    const bead = (id: string, description: string) => ({ id, title: id, description, status: "in_progress", issue_type: "task", priority: 1, assignee: "eng1", labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null });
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
      expect([...filed.querySelectorAll(".bead-pill")].map((b) => b.querySelector(".pill-id")?.textContent)).toEqual(["task-7k2"]);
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
    const { chatView } = await import("./threadTestHelpers");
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

  it("waits for a read of the tasks only on a message with a reply newer than the last one", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    chat.beadIds.set("p", new Set(["yoke-7k2"]));
    const newest = { type: "reply" as const, id: "m2", at: 4, file: "m2.md", seq: null, is_final: true, text: "Done, it is dark now." };
    chat.threads.set("p", [
      { type: "sent", id: "m1", at: 1, text: "Make the board load faster please", to: "p", label: "Concierge" },
      { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: "Done, it pages now." },
      { type: "sent", id: "m2", at: 3, text: "Add a dark mode to the app", to: "p", label: "Concierge" },
      newest,
    ]);
    chat.beadsUnread.set("p", new Map([["m2", newest]]));
    const marks = [...chatView(p as never).querySelectorAll(".not-filed")];
    expect(marks.map((m) => m.previousElementSibling?.textContent)).toEqual([expect.stringContaining("Done, it pages now.")]);
    chat.beadsUnread.clear();
    expect(chatView(p as never).querySelectorAll(".not-filed").length).toBe(2);
  });

  it("draws each bead in a reply as a pill: status dot, priority chiclet, id", async () => {
    const { chat, noteBeads } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    const bead = (id: string, status: string, priority: number | null, labels: string[] = []) => ({ id, title: id, description: "", status, issue_type: "task", priority, assignee: status === "in_progress" ? "eng1" : null, labels, parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null });
    noteBeads("p", [bead("yoke-a1", "in_progress", 0), bead("yoke-b2", "open", 2, ["needs-you"]), bead("yoke-c3", "open", null)]);
    chat.threads.set("p", [
      { type: "sent", id: "m9", at: 1, text: "What did you file for the board?", to: "p", label: "Concierge" },
      { type: "reply", id: "m9", at: 2, file: "m9.md", seq: null, is_final: true, text: "Filed yoke-a1 and yoke-b2, and yoke-c3 for later." },
    ]);
    try {
      const pills = [...chatView(p as never).querySelectorAll<HTMLElement>(".msg .bead-pill")];
      expect(pills.every(b => b.classList.contains("task-id-pill"))).toBe(true);
      expect(pills.map(b => b.querySelector(".pill-open")?.nextElementSibling?.firstElementChild?.className)).toEqual(["prio", "prio", "prio"]);
      expect(pills.map((b) => [b.querySelector(".prio")!.textContent, b.querySelector(".pill-id")!.textContent])).toEqual([["P0", "task-a1"], ["P2", "task-b2"], ["P–", "task-c3"]]);
      expect(pills.map((b) => b.querySelector<HTMLElement>(".dot")!.style.background)).toEqual(["var(--ok, #2a8f52)", "var(--bad, #a61b1b)", "var(--idle, #807e77)"]);
      expect(pills.map((b) => b.title)).toEqual(["yoke-a1 · In progress · P0 Urgent · open task details", "yoke-b2 · Blocked, needs you · P2 Medium · open task details", "yoke-c3 · Backlog · No priority · open task details"]);
      // A priority change is news: the chat redraws its pills.
      expect(noteBeads("p", [bead("yoke-a1", "in_progress", 1), bead("yoke-b2", "open", 2, ["needs-you"]), bead("yoke-c3", "open", null)])).toBe(true);
    } finally {
      chat.threads.delete("p");
      for (const m of [chat.beadSizes, chat.beadIds, chat.beadColumns, chat.beadNeedsYou, chat.beadPriority, chat.beadMarks, chat.beadClaims, chat.filedFor]) m.delete("p");
    }
  });

  it("draws an epic's pill with its layered icon in its status colour, a task's with the dot", async () => {
    const { chat, noteBeads } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    const bead = (id: string, over: Record<string, unknown> = {}) => ({ id, title: id, description: "", status: "open", issue_type: "task", priority: 1, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null, ...over });
    noteBeads("p", [bead("yoke-ep", { issue_type: "epic" }), bead("yoke-ep.1", { parent: "yoke-ep", labels: ["needs-you"] }), bead("yoke-t", { status: "in_progress", assignee: "eng1" })]);
    chat.threads.set("p", [
      { type: "sent", id: "m7", at: 1, text: "What is under way for voice?", to: "p", label: "Concierge" },
      { type: "reply", id: "m7", at: 2, file: "m7.md", seq: null, is_final: true, text: "Epic yoke-ep, starting with yoke-t." },
    ]);
    try {
      const [epic, task] = [...chatView(p as never).querySelectorAll<HTMLElement>(".msg .bead-pill")];
      expect(epic.querySelector(".dot")).toBeNull();
      expect(epic.querySelector<SVGElement>("svg.epic-mark")!.style.color).toBe("var(--bad, #a61b1b)");
      expect(epic.title).toBe("yoke-ep · Epic, needs you · P1 High · open task details");
      expect(task.querySelector("svg.epic-mark")).toBeNull();
      expect(task.querySelector<HTMLElement>(".dot")!.style.background).toBe("var(--ok, #2a8f52)");
      // An epic's colour follows its tasks: a task no longer needing you is news, and redraws it.
      expect(noteBeads("p", [bead("yoke-ep", { issue_type: "epic" }), bead("yoke-ep.1", { parent: "yoke-ep" }), bead("yoke-t", { status: "in_progress", assignee: "eng1" })])).toBe(true);
      // A task moving under the epic changes only its parent: the epic's colour still updates.
      expect(noteBeads("p", [bead("yoke-ep", { issue_type: "epic" }), bead("yoke-ep.1", { parent: "yoke-ep" }), bead("yoke-t", { status: "in_progress", assignee: "eng1", parent: "yoke-ep" })])).toBe(true);
      expect(chat.beadMarks.get("p")!.get("yoke-ep")!.words).toBe("Epic, on track");
    } finally {
      chat.threads.delete("p");
      for (const m of [chat.beadSizes, chat.beadIds, chat.beadColumns, chat.beadNeedsYou, chat.beadPriority, chat.beadMarks, chat.beadClaims, chat.filedFor]) m.delete("p");
    }
  });
});
