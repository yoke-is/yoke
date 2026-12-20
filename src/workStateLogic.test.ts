import { describe, expect, it } from "vitest";
import type { Column } from "./boardLogic";
import type { Bead } from "./boardLogic";
import { workLine, workOf } from "./workStateLogic";

const cols = (o: Record<string, Column>) => new Map(Object.entries(o));
const owners = (o: Record<string, string> = {}) => new Map(Object.entries(o));

describe("a message's work state", () => {
  it("says nothing without a filed task: a reply alone is no evidence", () => {
    expect(workLine([], cols({}), owners())).toBeNull();
    // Filed, but the task list hasn't loaded it.
    expect(workLine(["t-1"], cols({}), owners())).toBeNull();
  });

  it("goes received, claimed, working, done from the filed task", () => {
    expect(workLine(["t-1"], cols({ "t-1": "backlog" }), owners())).toMatchObject({ state: "received", words: "Received" });
    expect(workLine(["t-1"], cols({ "t-1": "backlog" }), owners({ "t-1": "eng1" }))).toMatchObject({ state: "assigned", words: "Assigned to eng1" });
    expect(workLine(["t-1"], cols({ "t-1": "in_progress" }), owners({ "t-1": "eng1" }))).toMatchObject({ state: "working", words: "Working: eng1" });
    expect(workLine(["t-1"], cols({ "t-1": "done" }), owners({ "t-1": "eng1" }))).toMatchObject({ state: "done", words: "Done", why: "t-1 is done." });
  });

  it("is done only when every filed task is", () => {
    const two = ["t-1", "t-2"];
    expect(workLine(two, cols({ "t-1": "done", "t-2": "backlog" }), owners())).toMatchObject({ state: "received" });
    expect(workLine(two, cols({ "t-1": "done", "t-2": "in_progress" }), owners())).toMatchObject({ state: "working", words: "Working" });
    expect(workLine(two, cols({ "t-1": "done", "t-2": "done" }), owners())).toMatchObject({ state: "done", why: "t-1 and t-2 are done." });
  });

  it("doesn't take a finished task's owner as on the rest", () => {
    const c = cols({ "t-1": "done", "t-2": "backlog" });
    expect(workLine(["t-1", "t-2"], c, owners({ "t-1": "eng1" }))).toMatchObject({ state: "received", why: "t-2 has nobody on it yet." });
    expect(workLine(["t-1", "t-2", "t-3"], cols({ "t-1": "done", "t-2": "blocked", "t-3": "backlog" }), owners({ "t-1": "eng1" }))).toMatchObject({ state: "blocked", why: "t-2 is blocked." });
    expect(workLine(["a", "b", "c"], cols({ a: "in_progress", b: "in_progress", c: "in_progress" }), owners({ a: "eng1", b: "eng2", c: "eng3" }))).toMatchObject({ words: "Working: eng1, eng2 and eng3" });
  });

  it("never shows working while a filed task is blocked, and says when it needs you", () => {
    const c = cols({ "t-1": "in_progress", "t-2": "blocked" });
    expect(workLine(["t-1", "t-2"], c, owners({ "t-1": "eng1" }))).toMatchObject({ state: "blocked", words: "Blocked", why: "t-2 is blocked." });
    expect(workLine(["t-1", "t-2"], c, owners(), new Set(["t-2"]))).toMatchObject({ words: "Blocked, needs you", needsYou: true, why: "t-2 needs you." });
  });

  it("names tasks as people read them in its evidence", () => {
    const label = (id: string) => id.replace("yoke-", "task-");
    expect(workLine(["yoke-7k2"], cols({ "yoke-7k2": "done" }), owners(), new Set(), label)?.why).toBe("task-7k2 is done.");
  });
});

describe("the tasks an ask's work is", () => {
  const b = (id: string, over: Partial<Bead> = {}): Bead => ({ id, title: id, description: "", status: "open", issue_type: "task", priority: 1, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null, ...over } as Bead);

  it("takes a filed epic as its tasks, and keeps the epic when it has none or is held itself", () => {
    const beads = [b("t"), b("e", { issue_type: "epic" }), b("e.1", { parent: "e" }), b("e.2", { parent: "e" }), b("lone", { issue_type: "epic" }), b("held", { issue_type: "epic" }), b("held.1", { parent: "held" })];
    const filed = new Map([["m1", ["t", "e"]], ["m2", ["lone"]], ["m3", ["held", "e", "e.1"]]]);
    expect(Object.fromEntries(workOf(beads, filed, cols({ held: "blocked" })))).toEqual({ m1: ["t", "e.1", "e.2"], m2: ["lone"], m3: ["held.1", "held", "e.1", "e.2"] });
  });

  it("opens epics under epics, and takes a closed epic, or one whose tasks are all done, as done", () => {
    const nested = [b("top", { issue_type: "epic" }), b("sub", { issue_type: "epic", parent: "top" }), b("sub.1", { parent: "sub" }), b("top.1", { parent: "top" }), b("shut", { issue_type: "epic", status: "closed" }), b("shut.1", { parent: "shut" })];
    expect(Object.fromEntries(workOf(nested, new Map([["m", ["top", "shut"]]]), cols({ shut: "done" })))).toEqual({ m: ["sub.1", "top.1", "shut"] });
    // Marked blocked, but every task is closed: done, as the Board says; unless it waits on its person.
    const finished = [b("e", { issue_type: "epic", status: "blocked" }), b("e.1", { parent: "e", status: "closed" })];
    const c = cols({ e: "blocked", "e.1": "done" });
    expect(workLine(workOf(finished, new Map([["m", ["e"]]]), c).get("m")!, c, owners())?.state).toBe("done");
    const waits = [b("e", { issue_type: "epic", labels: ["needs-you"] }), b("e.1", { parent: "e", status: "closed" })];
    expect(workOf(waits, new Map([["m", ["e"]]]), c).get("m")).toEqual(["e.1", "e"]);
  });
});
