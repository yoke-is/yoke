// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = { call: vi.fn(async () => []), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const MSG = "01M9MAJBPEPKKS6V7RJBGMYF46";
const bead = (id: string, over: Record<string, unknown> = {}) => ({ id, title: id, description: `Ana (Yoke msg ${MSG}): faster board`, status: "open", issue_type: "task", priority: 1, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null, ...over });

describe("an ask's work state", () => {
  it("follows the task filed for it, and a reply alone never says done", async () => {
    const { chat, noteBeads } = await import("../chat");
    const { chatView } = await import("./chatView");
    app.state.projects = [p];
    chat.threads.set("p", [
      { type: "sent", id: MSG, at: 1, text: "Make the board load faster please", to: "p", label: "Concierge" },
      { type: "reply", id: MSG, at: 2, file: "m1.md", seq: null, is_final: true, text: "Done! It pages now." },
    ]);
    const line = () => chatView(p as never).querySelector<HTMLElement>(".work-state");
    try {
      // No task cites it: the reply's "Done!" claims nothing here.
      noteBeads("p", [bead("yoke-x", { description: "unrelated" })]);
      expect(line()).toBeNull();
      noteBeads("p", [bead("yoke-7k2")]);
      expect(line()?.textContent).toBe("Received");
      noteBeads("p", [bead("yoke-7k2", { assignee: "eng1" })]);
      expect(line()?.textContent).toBe("Assigned to eng1");
      noteBeads("p", [bead("yoke-7k2", { assignee: "eng1", status: "in_progress" })]);
      expect([line()?.textContent, line()?.querySelector<HTMLElement>(".dot")?.style.background]).toEqual(["Working: eng1", "var(--ok, #2a8f52)"]);
      // Its red pill under the message says a blocked task is blocked; the line doesn't repeat it.
      noteBeads("p", [bead("yoke-7k2", { assignee: "eng1", labels: ["needs-you"] })]);
      expect([line(), chatView(p as never).querySelector(".filed .chip")?.textContent]).toEqual([null, expect.stringContaining("task-7k2")]);
      noteBeads("p", [bead("yoke-7k2", { assignee: "eng1", status: "closed" })]);
      expect([line()?.textContent, line()?.title]).toEqual(["Done", "task-7k2 is done."]);
      // A filed epic stands for its tasks: each is read as if filed itself.
      const epic = (...kids: Record<string, unknown>[]) => noteBeads("p", [bead("yoke-ep", { issue_type: "epic" }), ...kids.map((k, i) => bead(`yoke-ep.${i + 1}`, { parent: "yoke-ep", description: "", ...k }))]);
      epic({ assignee: "eng1" });
      expect(line()?.textContent).toBe("Assigned to eng1");
      // Working names only who has started: eng2's task is assigned but not under way.
      epic({ status: "in_progress", assignee: "eng1" }, { assignee: "eng2" });
      expect(line()?.textContent).toBe("Working: eng1");
      // One task done and the other not started: not Working, whatever the epic's colour.
      epic({ status: "closed", assignee: "eng1" }, { assignee: "eng2" });
      expect(line()?.textContent).toBe("Assigned to eng2");
      epic({ status: "closed" }, { status: "closed" });
      expect(line()?.textContent).toBe("Done");
      epic({ labels: ["needs-you"] });
      expect(line()).toBeNull();
      // An epic waiting on its person itself is in its work too.
      noteBeads("p", [bead("yoke-ep", { issue_type: "epic", labels: ["needs-you"] }), bead("yoke-ep.1", { parent: "yoke-ep", description: "", status: "in_progress", assignee: "eng1" })]);
      expect(line()).toBeNull();
      // A blank assignee is nobody, as on the Board.
      noteBeads("p", [bead("yoke-7k2", { assignee: "  " })]);
      expect(line()?.textContent).toBe("Received");
      // Who is on a task is news the chat redraws for, with nothing else about it changing.
      expect(noteBeads("p", [bead("yoke-7k2", { assignee: "eng2" })])).toBe(true);
      expect(line()?.textContent).toBe("Assigned to eng2");
    } finally {
      noteBeads("p", []);
      chat.threads.delete("p");
    }
  });

  it("puts the thread's line under what was filed, else right under the message", async () => {
    const { chat, noteBeads } = await import("../chat");
    const { chatView } = await import("./chatView");
    app.state.projects = [p];
    chat.threads.set("p", [
      { type: "sent", id: MSG, at: 1, text: "Make the board load faster please", to: "p", label: "Concierge" },
      { type: "reply", id: MSG, at: 2, file: "m1.md", seq: null, is_final: true, text: "On it." },
    ]);
    const order = () => [...chatView(p as never).querySelectorAll(".msg, .filed, .work-state, .thread-bar")].map((n) => ["msg", "filed", "work-state", "thread-bar"].find((c) => n.classList.contains(c)));
    try {
      noteBeads("p", [bead("yoke-7k2", { assignee: "eng1", status: "in_progress" })]);
      expect(order()).toEqual(["msg", "filed", "work-state", "thread-bar"]);
      noteBeads("p", [bead("yoke-7k2", { status: "blocked" })]);
      expect(order()).toEqual(["msg", "filed", "thread-bar"]);
      noteBeads("p", [bead("yoke-x", { description: "unrelated" })]);
      expect(order()).toEqual(["msg", "thread-bar"]);
    } finally {
      noteBeads("p", []);
      chat.threads.delete("p");
    }
  });

  it("redraws Chat when the task drawer beside it changes who is on a task", async () => {
    const { chat, noteBeads } = await import("../chat");
    const { onBeads } = await import("./boardView");
    (app.state as Record<string, unknown>).view = "chat";
    chat.threads.set("p", [{ type: "sent", id: MSG, at: 1, text: "Make the board load faster please", to: "p", label: "Concierge" }]);
    try {
      noteBeads("p", [bead("yoke-7k2")]);
      app.render.mockClear();
      onBeads("p", [bead("yoke-7k2", { assignee: "eng1" })]);
      expect(app.render).toHaveBeenCalled();
      app.render.mockClear();
      onBeads("p", [bead("yoke-7k2", { assignee: "eng1" })]);
      expect(app.render).not.toHaveBeenCalled();
    } finally {
      noteBeads("p", []);
      chat.threads.delete("p");
      delete (app.state as Record<string, unknown>).view;
    }
  });
});
