// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => {
  const state = { projects: [{ id: "p", kitchen: { host: "imac" } }], status: new Map<string, unknown>() };
  return { call: vi.fn(), render: vi.fn(), state, statusWriter: (id: string) => (st: unknown) => state.status.set(id, st) };
});
vi.mock("./app", () => app);

const { BEADS_EVERY, LIGHT_MS, lightOf, startLights } = await import("./statusLights");
const { chat, loadBeadIds, noteBeads } = await import("./chat");

/** Kitchen status answers from `status`, in turn; beads from `beads`. */
function answer(status: (() => Promise<unknown>)[], beads: () => unknown = () => []) {
  app.call.mockImplementation((async (cmd: string) => (cmd === "beads_list" ? beads() : (status.shift() ?? (() => Promise.reject({ kind: "failed", message: "no answer" })))())) as never);
}
const busy = { kitchen_id: "k", agents: [{ name: "a", role: "eng", state: "busy", active: "t1" }] };

const initial = [...app.state.projects];
afterEach(() => {
  vi.useRealTimers();
  app.state.projects = [...initial];
  app.state.status.clear();
  chat.blocked.clear();
  chat.waiting.clear();
  chat.needsYou.clear();
  chat.inProgress.clear();
  chat.beadClaims.clear();
});

describe("status lights", () => {
  it("turns amber when a host that was fine stops answering, and stays put on other failures", async () => {
    vi.useFakeTimers();
    const p = app.state.projects[0] as never;
    app.state.status.set("p", { kitchen_id: "k", agents: [{ name: "a", role: "eng", state: "busy", active: "t1" }] });
    expect(lightOf(p)?.color).toBe("green");
    answer([() => Promise.reject({ kind: "failed", message: "bd broke" }), () => Promise.reject({ kind: "unreachable", message: "can't reach imac" })]);
    startLights();
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(lightOf(p)?.color).toBe("green");
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(lightOf(p)).toEqual({ color: "amber", why: "Can't reach imac" });
  });

  it("turns amber when the project's board has a blocked task, read every few rounds", async () => {
    vi.useFakeTimers();
    const p = app.state.projects[0] as never;
    app.state.status.set("p", busy);
    const blocked = [{ id: "b1", title: "b1", description: "", status: "blocked", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null }];
    let beads: unknown[] = [];
    answer(Array.from({ length: 20 }, () => () => Promise.resolve(busy)), () => beads);
    startLights();
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(lightOf(p)?.color).toBe("green");
    beads = blocked;
    await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
    expect(lightOf(p)).toEqual({ color: "amber", why: "1 task is blocked; 1 agent is working" });
    expect(chat.blocked.get("p")).toBe(1);
    // A board that can no longer be read doesn't keep claiming blocked tasks.
    answer(Array.from({ length: 20 }, () => () => Promise.resolve(busy)), () => Promise.reject({ kind: "failed", message: "bd broke" }));
    await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
    expect([lightOf(p)?.color, chat.blocked.has("p"), chat.needsYou.has("p"), chat.inProgress.has("p")]).toEqual(["green", false, false, false]);
  });

  it("drops agents' task claims when the board can no longer be read", async () => {
    vi.useFakeTimers();
    app.state.status.set("p", busy);
    const claimed = [{ id: "w", title: "w", description: "", status: "in_progress", issue_type: "task", priority: 2, assignee: "a", labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null }];
    let beads: () => unknown = () => claimed;
    answer(Array.from({ length: 40 }, () => () => Promise.resolve(busy)), () => beads());
    startLights();
    await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
    expect(chat.beadClaims.get("p")?.get("a")).toBe("w");
    beads = () => Promise.reject({ kind: "failed", message: "bd broke" });
    await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
    expect(chat.beadClaims.has("p")).toBe(false);
  });

  it("redraws when a failed board read drops only task claims", async () => {
    chat.beadClaims.set("q", new Map([["a", "w"]]));
    answer([], () => Promise.reject({ kind: "failed", message: "bd broke" }));
    app.render.mockClear();
    await loadBeadIds("q");
    expect([chat.beadClaims.has("q"), app.render.mock.calls.length > 0]).toEqual([false, true]);
  });

  it("forgets a board's columns, needs-you flags, marks and priorities when it can no longer be read, but keeps which asks were filed", async () => {
    const bead = { id: "w", title: "w", description: "Yoke msg 01M9P4H7WAK72BYH7DB7A41HPR", status: "open", issue_type: "task", priority: 1, assignee: null, labels: ["needs-you"], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null };
    noteBeads("r", [bead] as never);
    expect([chat.beadColumns.get("r")?.has("w"), chat.beadNeedsYou.get("r")?.has("w"), chat.beadMarks.get("r")?.has("w"), chat.beadPriority.get("r")?.get("w"), chat.filedFor.get("r")?.get("01M9P4H7WAK72BYH7DB7A41HPR")]).toEqual([true, true, true, 1, ["w"]]);
    answer([], () => Promise.reject({ kind: "failed", message: "bd broke" }));
    app.render.mockClear();
    await loadBeadIds("r");
    expect([chat.beadColumns.has("r"), chat.beadNeedsYou.has("r"), chat.beadMarks.has("r"), chat.beadPriority.has("r")]).toEqual([false, false, false, false]);
    // A filed ask stays filed, and its pill stays a pill.
    expect([chat.filedFor.get("r")?.get("01M9P4H7WAK72BYH7DB7A41HPR"), chat.beadIds.get("r")?.has("w")]).toEqual([["w"], true]);
    expect(app.render).toHaveBeenCalled();
  });

  it("goes red for a task that needs the person, and green or gray from the project's own tasks, read every few rounds", async () => {
    vi.useFakeTimers();
    const p = app.state.projects[0] as never;
    app.state.status.set("p", busy);
    const task = (id: string, status: string, labels: string[] = []) => ({ id, title: id, description: "", status, issue_type: "task", priority: 2, assignee: null, labels, parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null });
    let beads: unknown[] = [];
    answer(Array.from({ length: 40 }, () => () => Promise.resolve(busy)), () => beads);
    startLights();
    await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
    // Its kitchen's agent is busy, but nothing of this project's is in progress.
    expect(lightOf(p)).toEqual({ color: "gray", why: "Nothing is in progress; 1 agent is working" });
    beads = [task("w", "in_progress")];
    await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
    expect(lightOf(p)).toEqual({ color: "green", why: "1 task is in progress; 1 agent is working" });
    beads = [task("w", "in_progress"), task("t", "open", ["needs-you"])];
    await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
    expect(lightOf(p)).toEqual({ color: "red", why: "1 task needs you; 1 agent is working" });
    beads = [task("w", "in_progress"), task("t", "open", ["needs-you"]), task("b", "blocked")];
    await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
    expect(lightOf(p)?.color).toBe("red");
  });

  it("goes amber while an agent's marked question waits on the person's answer", () => {
    const p = app.state.projects[0] as never;
    app.state.status.set("p", busy);
    const ask = "<!-- yoke:needs-answer -->\nWhich account should I bill?";
    chat.threads.set("p", [{ type: "posted", id: "o1", at: 2, file: "o1.md", text: ask }]);
    expect(lightOf(p)).toEqual({ color: "amber", why: "1 question waits on your answer; 1 agent is working" });
    chat.threads.set("p", [{ type: "posted", id: "o1", at: 2, file: "o1.md", text: ask }, { type: "sent", id: "m", at: 3, text: "The team one", to: "p", label: "Concierge" }]);
    expect(lightOf(p)?.color).toBe("green");
    chat.threads.delete("p");
  });

  it("says a kitchen's agents are shared when another project uses the same kitchen", () => {
    const yoke = { id: "y", name: "Yoke", kitchen: { host: "local", name: "yoke" }, folder: "/y" };
    const site = { id: "d", name: "DROdio", kitchen: { host: "local", name: "yoke" }, folder: "/d" };
    const other = { id: "o", name: "Other", kitchen: { host: "imac", name: "yoke" }, folder: "/o" };
    app.state.projects = [yoke, site, other] as never;
    app.state.status.set("y", busy);
    app.state.status.set("o", busy);
    expect(lightOf(yoke as never)?.why).toBe("1 agent is working in the yoke kitchen, which this project shares with DROdio");
    // Same kitchen name on another Mac is another kitchen.
    expect(lightOf(other as never)?.why).toBe("1 agent is working");
  });
});

it("reports only nonhuman dependency waits beside the human-task count", () => {
  const b = (id: string, labels: string[] = [], dependencies: { depends_on_id: string; type: string }[] = []) => ({ id, title: id, description: "", status: "open", issue_type: "task", priority: 1, assignee: null, labels, parent: null, dependencies, created_at: null, updated_at: null, closed_at: null });
  const dep = [{ depends_on_id: "base", type: "blocks" }];
  noteBeads("p", [b("base"), b("human", ["needs-you"], dep), b("ci", [], dep)]);
  app.state.status.set("p", busy);
  expect(lightOf(app.state.projects[0] as never)?.why).toBe("1 task is blocked; 1 task needs you; 1 agent is working");
});
