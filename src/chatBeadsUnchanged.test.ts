// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { projects: [{ id: "p", kitchen: { host: "local" } }], role: "host" } }));
vi.mock("./app", () => app);

const { chat, loadBeadIds } = await import("./chat");

const task = { id: "t-1", title: "A", status: "in_progress", issue_type: "task", priority: 2, assignee: "Pat", labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null };

describe("the chat's task read", () => {
  it("is told an unchanged list is unchanged, keeps what it read, and takes a change", async () => {
    const store = { version: "v1", list: [task] };
    const asked: unknown[] = [];
    app.call.mockImplementation((async (cmd: string, args: { known?: string }) => {
      if (cmd !== "beads_list") throw new Error(cmd);
      asked.push(args.known);
      return args.known === store.version ? { version: store.version } : { version: store.version, beads: store.list };
    }) as never);
    await loadBeadIds("p");
    expect(chat.inProgress.get("p")).toBe(1);
    app.render.mockClear();
    await loadBeadIds("p");
    expect(asked).toEqual(["", "v1"]);
    expect(chat.inProgress.get("p")).toBe(1);
    expect(chat.beadIds.get("p")).toEqual(new Set(["t-1"]));
    expect(app.render).not.toHaveBeenCalled();

    store.version = "v2";
    store.list = [{ ...task, status: "closed" }];
    await loadBeadIds("p");
    expect(chat.inProgress.get("p")).toBe(0);
    expect(app.render).toHaveBeenCalled();
  });

  it("asks in full after a failed read", async () => {
    const asked: unknown[] = [];
    let fail = false;
    app.call.mockImplementation((async (_cmd: string, args: { known?: string }) => {
      asked.push(args.known);
      if (fail) throw { kind: "failed", message: "no" };
      return args.known === "v1" ? { version: "v1" } : { version: "v1", beads: [task] };
    }) as never);
    await loadBeadIds("q");
    fail = true;
    await loadBeadIds("q");
    fail = false;
    await loadBeadIds("q");
    expect(asked).toEqual(["", "v1", ""]);
    expect(chat.inProgress.get("q")).toBe(1);
  });
});
