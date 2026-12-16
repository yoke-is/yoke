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
      expect(line()?.textContent).toBe("Claimed by eng1");
      noteBeads("p", [bead("yoke-7k2", { assignee: "eng1", status: "in_progress" })]);
      expect([line()?.textContent, line()?.querySelector<HTMLElement>(".dot")?.style.background]).toEqual(["Working: eng1", "var(--ok, #2f9e5b)"]);
      noteBeads("p", [bead("yoke-7k2", { assignee: "eng1", labels: ["needs-you"] })]);
      expect([line()?.textContent, line()?.querySelector<HTMLElement>(".dot")?.style.background]).toEqual(["Blocked, needs you", "var(--bad, #a61b1b)"]);
      noteBeads("p", [bead("yoke-7k2", { assignee: "eng1", status: "closed" })]);
      expect([line()?.textContent, line()?.title]).toEqual(["Done", "yoke-7k2 is done."]);
      // A filed epic reads as the Board shows it: from its tasks, though its own status is open.
      noteBeads("p", [bead("yoke-ep", { issue_type: "epic" }), bead("yoke-ep.1", { parent: "yoke-ep", description: "", assignee: "eng1" })]);
      expect(line()?.textContent).toBe("Claimed by eng1");
      noteBeads("p", [bead("yoke-ep", { issue_type: "epic" }), bead("yoke-ep.1", { parent: "yoke-ep", description: "", status: "in_progress", assignee: "eng1" })]);
      expect(line()?.textContent).toBe("Working: eng1");
      noteBeads("p", [bead("yoke-ep", { issue_type: "epic" }), bead("yoke-ep.1", { parent: "yoke-ep", description: "", labels: ["needs-you"] })]);
      expect([line()?.textContent, line()?.querySelector<HTMLElement>(".dot")?.style.background]).toEqual(["Blocked, needs you", "var(--bad, #a61b1b)"]);
      // Who is on a task is news the chat redraws for.
      expect(noteBeads("p", [bead("yoke-7k2", { assignee: "eng2", status: "closed" })])).toBe(true);
    } finally {
      noteBeads("p", []);
      chat.threads.delete("p");
    }
  });
});
