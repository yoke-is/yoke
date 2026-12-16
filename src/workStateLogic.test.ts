import { describe, expect, it } from "vitest";
import type { Column } from "./boardLogic";
import { workLine } from "./workStateLogic";

const cols = (o: Record<string, Column>) => new Map(Object.entries(o));
const owners = (o: Record<string, string> = {}) => new Map(Object.entries(o).map(([k, v]) => [k, [v]]));

describe("a message's work state", () => {
  it("says nothing without a filed task: a reply alone is no evidence", () => {
    expect(workLine([], cols({}), owners())).toBeNull();
    // Filed, but the task list hasn't loaded it.
    expect(workLine(["t-1"], cols({}), owners())).toBeNull();
  });

  it("goes received, claimed, working, done from the filed task", () => {
    expect(workLine(["t-1"], cols({ "t-1": "backlog" }), owners())).toMatchObject({ state: "received", words: "Received" });
    expect(workLine(["t-1"], cols({ "t-1": "backlog" }), owners({ "t-1": "eng1" }))).toMatchObject({ state: "claimed", words: "Claimed by eng1" });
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
    expect(workLine(["t-1", "t-2"], c, owners(), new Set(["t-2"]))).toMatchObject({ words: "Blocked, needs you", needsYou: true });
  });
});
