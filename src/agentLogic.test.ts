import { describe, expect, it } from "vitest";
import { enterFailed, typedOutcome, agentName, retireQuestion, agentTone, stateWord, clockSeconds, conciergeName, displayName, duration, tickClock, kindOf, liveHeader, shouldFollow, statusLight, unknownTickets, workingLine } from "./agentLogic";
import type { Bead } from "./boardLogic";
import type { AgentState } from "./logic";

function bead(id: string, over: Partial<Bead> = {}): Bead {
  return {
    id,
    title: id,
    description: "",
    status: "open",
    issue_type: "task",
    priority: 2,
    assignee: null,
    labels: [],
    parent: null,
    dependencies: [],
    created_at: null,
    updated_at: null,
    closed_at: null,
    ...over,
  };
}

const agent = (over: Partial<AgentState> = {}): AgentState => ({ name: "eng1", role: "eng", state: "idle", active: null, ...over });

describe("kindOf", () => {
  it("knows the kinds yoke.is shows and nothing else", () => {
    expect(kindOf("claude")).toEqual({ key: "claude", label: "Claude Code" });
    expect(kindOf("Codex")?.key).toBe("codex");
    expect(kindOf("gemini-cli")?.key).toBe("gemini");
    expect(kindOf("grok")?.key).toBe("grok");
    expect(kindOf("claudette")).toBeNull();
    expect(kindOf(undefined)).toBeNull();
    expect(kindOf("")).toBeNull();
  });
});

describe("agent rows", () => {
  it("shows a given name, else the kitchen name", () => {
    expect(displayName("eng1", { eng1: "Ada" })).toBe("Ada");
    expect(displayName("eng1", { eng1: "  " })).toBe("eng1");
    expect(displayName("eng1", undefined)).toBe("eng1");
  });

  it("names the ticket by its first line once known, by id until then, nothing when idle", () => {
    const busy = agent({ state: "busy", active: "t1" });
    expect(workingLine(busy, { t1: "Make the board faster" })).toBe("Working on Make the board faster");
    expect(workingLine(busy, {})).toBe("Working on t1");
    expect(workingLine(agent({ state: "busy" }), {})).toBe("Working");
    expect(workingLine(agent(), { t1: "x" })).toBe("");
    expect(unknownTickets([busy, agent({ name: "b", state: "busy", active: "t2" }), agent()], { t1: "x" })).toEqual(["t2"]);
  });
});

describe("live header", () => {
  it("reads as one plain line", () => {
    expect(liveHeader({ busy: true, ticket: "Make the board faster", seconds: 245, lastReport: "Fixed the login page" })).toBe(
      "Working on Make the board faster · 4 min · last did fixed the login page",
    );
    expect(liveHeader({ busy: false, ticket: null, seconds: null, lastReport: "I merged v1-voice" })).toBe(
      "Waiting for work · last did I merged v1-voice",
    );
    expect(liveHeader({ busy: true, ticket: null, seconds: null, lastReport: null })).toBe("Working");
  });

  it("says durations plainly", () => {
    expect(duration(30)).toBe("under a minute");
    expect(duration(60 * 59)).toBe("59 min");
    expect(duration(3600)).toBe("1 h");
    expect(duration(3900)).toBe("1 h 5 min");
  });

  it("ages seconds from when a reading arrived, never counting time twice", () => {
    const c0 = tickClock(null, "t1", 100, 0)!;
    expect(clockSeconds(c0, 60_000)).toBe(160);
    // The same reading seen again later keeps its clock.
    expect(tickClock(c0, "t1", 100, 30_000)).toBe(c0);
    // A poll brings a newer count: restart from it, not 160 + 60.
    const c1 = tickClock(c0, "t1", 160, 60_000)!;
    expect(clockSeconds(c1, 60_000)).toBe(160);
    expect(tickClock(c1, "t2", 160, 70_000)!.at).toBe(70_000);
    expect(tickClock(c1, "t1", null, 70_000)).toBeNull();
  });

  it("after typing, follows the same rule as Press Enter", () => {
    expect(typedOutcome("eng1", { sent: true, detail: null, kind: null })).toEqual({ text: "", retry: false });
    expect(typedOutcome("eng1", { sent: false, detail: "timed out: press", kind: "timeout" })).toEqual({
      text: "Typed into eng1. Enter may have gone through (timed out: press). Check the screen.",
      retry: false,
    });
    expect(typedOutcome("eng1", { sent: false, detail: "can't reach box", kind: "unreachable" }).retry).toBe(true);
    expect(typedOutcome("eng1", { sent: false, detail: "command failed: kitchen press: expected text not found", kind: "failed" })).toEqual({
      text: "Typed into eng1. Enter wasn't pressed: the typed line isn't on the screen any more, so pressing Enter could hit something else. Check the screen.",
      retry: false,
    });
  });

  it("after a failed Press Enter, retries only what a retry can fix", () => {
    expect(enterFailed("timeout", "t").retry).toBe(false);
    expect(enterFailed("unreachable", "box").retry).toBe(true);
    expect(enterFailed("failed", "command failed: kitchen press: expected text not found")).toEqual({
      text: "Enter wasn't pressed: the typed line isn't on the screen any more, so pressing Enter could hit something else. Check the screen.",
      retry: false,
    });
    expect(enterFailed("failed", "boom")).toEqual({ text: "Enter didn't go through (boom).", retry: false });
    expect(enterFailed("parse", "unexpected output: kitchen peek").text).toBe("Enter didn't go through (unexpected output: kitchen peek).");
    expect(enterFailed("failed", "kitchen press on imac: error: unexpected argument '--expect' found").text).toMatch(/^Enter didn't go through/);
    expect(enterFailed("failed", "kitchen press: the expected text is not on screen").text).toMatch(/^Enter wasn't pressed/);
    expect(enterFailed("invalid", "No typed line to finish.").text).toBe("Enter didn't go through (No typed line to finish.).");
  });

  it("follows the bottom only when the reader is there", () => {
    expect(shouldFollow(900, 100, 1010)).toBe(true);
    expect(shouldFollow(200, 100, 1010)).toBe(false);
  });
});

describe("statusLight", () => {
  const epic = bead("e", { issue_type: "epic", title: "Voice", priority: 1 });

  it("is green when nothing is blocked, and nothing to show without beads", () => {
    expect(statusLight([epic, bead("a", { parent: "e", status: "in_progress" })], null)?.color).toBe("green");
    expect(statusLight(null, null)).toBeNull();
  });

  it("turns orange when a bead of the top epic is blocked, green again when cleared", () => {
    const blocked = bead("a", { parent: "e", title: "Ask for the mic", labels: ["blocked"] });
    const working = bead("b", { parent: "e", status: "in_progress" });
    expect(statusLight([epic, blocked, working], null)).toEqual({ color: "orange", why: "“Ask for the mic” is blocked in “Voice”" });
    expect(statusLight([epic, { ...blocked, labels: [] }, working], null)?.color).toBe("green");
  });

  it("without epics, any blocked bead makes it orange", () => {
    expect(statusLight([bead("a", { labels: ["blocked"] }), bead("b", { status: "in_progress" })], null)?.color).toBe("orange");
  });

  it("ignores blocked beads outside the top epic", () => {
    const other = bead("o", { issue_type: "epic", priority: 3 });
    expect(statusLight([epic, other, bead("x", { parent: "o", labels: ["blocked"] }), bead("b", { parent: "e", status: "in_progress" })], null)?.color).toBe("green");
  });

  it("is red when every in-progress bead is blocked, or the kitchen can't be reached", () => {
    const dep = bead("d");
    const stuck = bead("a", { parent: "e", status: "in_progress", dependencies: [{ depends_on_id: "d", type: "blocks" }] });
    expect(statusLight([epic, dep, stuck], null)?.color).toBe("red");
    expect(statusLight([epic, { ...dep, status: "closed" }, stuck], null)?.color).toBe("green");
    expect(statusLight([epic], "imac")).toEqual({ color: "red", why: "Can't reach imac" });
  });

  it("a status label on the top epic overrides the beads", () => {
    const blocked = bead("a", { parent: "e", labels: ["blocked"] });
    expect(statusLight([{ ...epic, labels: ["status:green"] }, blocked], null)?.color).toBe("green");
    expect(statusLight([{ ...epic, labels: ["status:red"] }], null)?.color).toBe("red");
    expect(statusLight([{ ...epic, labels: ["status:yellow"] }], null)).toEqual({ color: "orange", why: "Set by the Concierge on “Voice”" });
    expect(statusLight([{ ...epic, labels: ["status:purple"] }], null)?.color).toBe("gray");
  });

  it("is gray when nothing is in progress and nothing is blocked", () => {
    expect(statusLight([epic, bead("a", { parent: "e" }), bead("b", { parent: "e", status: "closed" })], null)).toEqual({ color: "gray", why: "Nothing in progress" });
    expect(statusLight([], null)?.color).toBe("gray");
  });
});

describe("agentTone", () => {
  const agent = (state: string, blocked: unknown = null) => ({ state, blocked });

  it("is ok (green) working, idle (gray) waiting, blocked (red) when blocked, and a problem (orange) otherwise", () => {
    expect(agentTone(agent("busy"))).toBe("ok");
    expect(agentTone(agent("idle"))).toBe("idle");
    expect(agentTone(agent("busy", { reason: "permission prompt" }))).toBe("blocked");
    expect(agentTone(agent("idle", "waiting on a login"))).toBe("blocked");
    expect(agentTone(agent("paused"))).toBe("problem");
    expect(agentTone(agent("dead"))).toBe("problem");
  });

  it("names the state in a word: blocked wins over busy or idle, else kitchen's own word", () => {
    const named = (state: string, blocked: unknown = null) => stateWord({ name: "a", role: "eng", state, active: null, blocked });
    expect([named("busy"), named("idle"), named("busy", { reason: "prompt" }), named("idle", "login"), named("paused"), named("dead")]).toEqual([
      "working",
      "idle",
      "blocked",
      "blocked",
      "paused",
      "dead",
    ]);
  });
});

describe("the Concierge", () => {
  it("is the sous's name unless the human named it, and only the sous's", () => {
    expect(conciergeName({})).toBe("Concierge");
    expect(conciergeName({ chief: "  " })).toBe("Concierge");
    expect(conciergeName({ chief: "AD" })).toBe("AD");
    expect(agentName({}, { name: "sous", role: "sous" }, { sous: "Chef" })).toBe("Concierge");
    expect(agentName({}, { name: "app", role: "eng" }, { app: "Ada" })).toBe("Ada");
    expect(agentName({}, { name: "app", role: "eng" }, undefined)).toBe("app");
  });
});

describe("retireQuestion", () => {
  const tickets = { t1: "Make the board load faster" };

  it("asks plainly for an idle agent with nothing queued", () => {
    expect(retireQuestion("rev", { state: "idle", active: null, queued: 0 }, tickets)).toBe("Retire rev? Kitchen clocks it out.");
  });

  it("warns what a working agent loses: its ticket, its queue and its context", () => {
    expect(retireQuestion("app", { state: "busy", active: "t1", queued: 3 }, tickets)).toBe(
      "Retire app before it's done? Its ticket in progress, “Make the board load faster”, stops unfinished; 3 queued tickets won't run; and its working context ends.",
    );
    expect(retireQuestion("app", { state: "busy", active: "t9", queued: 1 }, tickets)).toBe(
      "Retire app before it's done? Its ticket in progress, “t9”, stops unfinished; 1 queued ticket won't run; and its working context ends.",
    );
    expect(retireQuestion("app", { state: "busy", active: null }, tickets)).toBe(
      "Retire app before it's done? The work in progress stops unfinished and its working context ends.",
    );
  });

  it("counts an idle agent with queued tickets as active", () => {
    expect(retireQuestion("ops", { state: "idle", active: null, queued: 2 }, tickets)).toBe(
      "Retire ops before it's done? 2 queued tickets won't run and its working context ends.",
    );
  });
});
