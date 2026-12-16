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
      // A filed epic stands for its tasks: each is read as if filed itself.
      const epic = (...kids: Record<string, unknown>[]) => noteBeads("p", [bead("yoke-ep", { issue_type: "epic" }), ...kids.map((k, i) => bead(`yoke-ep.${i + 1}`, { parent: "yoke-ep", description: "", ...k }))]);
      epic({ assignee: "eng1" });
      expect(line()?.textContent).toBe("Claimed by eng1");
      // Working names only who has started: eng2's task is assigned but not under way.
      epic({ status: "in_progress", assignee: "eng1" }, { assignee: "eng2" });
      expect(line()?.textContent).toBe("Working: eng1");
      // One task done and the other not started: not Working, whatever the epic's colour.
      epic({ status: "closed", assignee: "eng1" }, { assignee: "eng2" });
      expect(line()?.textContent).toBe("Claimed by eng2");
      epic({ status: "closed" }, { status: "closed" });
      expect(line()?.textContent).toBe("Done");
      epic({ labels: ["needs-you"] });
      expect([line()?.textContent, line()?.querySelector<HTMLElement>(".dot")?.style.background]).toEqual(["Blocked, needs you", "var(--bad, #a61b1b)"]);
      // An epic waiting on its person itself is in its work too.
      noteBeads("p", [bead("yoke-ep", { issue_type: "epic", labels: ["needs-you"] }), bead("yoke-ep.1", { parent: "yoke-ep", description: "", status: "in_progress", assignee: "eng1" })]);
      expect(line()?.textContent).toBe("Blocked, needs you");
      // Who is on a task is news the chat redraws for.
      expect(noteBeads("p", [bead("yoke-7k2", { assignee: "eng2", status: "closed" })])).toBe(true);
    } finally {
      noteBeads("p", []);
      chat.threads.delete("p");
    }
  });

  it("takes a filed epic as its tasks, and keeps the epic when it has none or is held itself", async () => {
    const { workOf } = await import("../chat");
    const b = (id: string, over: Record<string, unknown> = {}) => bead(id, { description: "", ...over }) as never;
    const beads = [b("t"), b("e", { issue_type: "epic" }), b("e.1", { parent: "e" }), b("e.2", { parent: "e" }), b("lone", { issue_type: "epic" }), b("held", { issue_type: "epic" }), b("held.1", { parent: "held" })];
    const filed = new Map([["m1", ["t", "e"]], ["m2", ["lone"]], ["m3", ["held", "e", "e.1"]]]);
    const columns = new Map([["held", "blocked" as const]]);
    expect(Object.fromEntries(workOf(beads, filed, columns))).toEqual({ m1: ["t", "e.1", "e.2"], m2: ["lone"], m3: ["held.1", "held", "e.1", "e.2"] });
    // A closed epic is done, whatever its stragglers; an epic under an epic is opened too.
    const nested = [b("top", { issue_type: "epic" }), b("sub", { issue_type: "epic", parent: "top" }), b("sub.1", { parent: "sub" }), b("top.1", { parent: "top" }), b("shut", { issue_type: "epic", status: "closed" }), b("shut.1", { parent: "shut" })];
    const shutCols = new Map([["shut", "done" as const]]);
    expect(Object.fromEntries(workOf(nested, new Map([["m", ["top", "shut"]]]), shutCols))).toEqual({ m: ["sub.1", "top.1", "shut"] });
  });
});
