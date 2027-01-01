import { describe, expect, it } from "vitest";
import { agentContext, beadContext, epicContext, controlContext, factsContext, projectContext, readContext, withContext, CONTEXT_ATTR } from "./context";
import type { Project } from "./logic";

const p: Project = { id: "01P", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "yoke" } };

describe("context builders", () => {
  it("describe a project row", () => {
    expect(projectContext(p, true)).toEqual({
      kind: "project", id: "01P", name: "Yoke", host: "local", kitchen: "yoke", folder: "/work/yoke", selected: true,
    });
  });
  it("only name a working agent's ticket", () => {
    expect(agentContext(p, { name: "app", role: "eng", state: "busy", active: "t1" })).toMatchObject({ working_on: "t1", project: "Yoke" });
    expect(agentContext(p, { name: "app", role: "eng", state: "idle", active: "t1" })).toMatchObject({ working_on: null });
  });
  it("give a control its purpose and project", () => {
    expect(controlContext("Add a project to Yoke")).toEqual({ kind: "control", purpose: "Add a project to Yoke" });
    expect(controlContext("Rename this project", p)).toEqual({ kind: "control", purpose: "Rename this project", project: "Yoke" });
  });
  it("summarize a project's facts", () => {
    expect(factsContext(p, "set up")).toEqual({
      kind: "project-facts", project: "Yoke", chief_of_staff: "lead agent of yoke on this Mac", folder: "/work/yoke", beads: "set up",
    });
  });
});

describe("board context", () => {
  it("describes a card with its lane, epic and assignee", () => {
    expect(beadContext({ id: "y-1.2", title: "Do it", status: "open", assignee: null }, "blocked", "Voice")).toEqual({
      kind: "bead", id: "y-1.2", title: "Do it", status: "open", column: "blocked", epic: "Voice", assignee: null,
    });
  });
  it("describes an epic with its progress", () => {
    expect(epicContext({ id: "y-1", title: "Voice" }, { done: 1, total: 4, blocked: 1 })).toEqual({ kind: "epic", id: "y-1", title: "Voice", done: 1, total: 4, blocked: 1 });
  });
});

describe("stamping and reading", () => {
  // A minimal Element stand-in: only the attribute API is used.
  const fakeEl = () => {
    const attrs = new Map<string, string>();
    return {
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      getAttribute: (k: string) => attrs.get(k) ?? null,
    } as unknown as Element;
  };
  it("round-trips through the attribute as JSON", () => {
    const el = withContext(fakeEl(), controlContext("Switch to the board", p));
    expect(JSON.parse(el.getAttribute(CONTEXT_ATTR)!)).toEqual({ kind: "control", purpose: "Switch to the board", project: "Yoke" });
    expect(readContext(el)).toEqual({ kind: "control", purpose: "Switch to the board", project: "Yoke" });
  });
  it("reads null for missing or broken context", () => {
    const el = fakeEl();
    expect(readContext(el)).toBeNull();
    el.setAttribute(CONTEXT_ATTR, "{nope");
    expect(readContext(el)).toBeNull();
  });
});
