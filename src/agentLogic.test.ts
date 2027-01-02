import { describe, expect, it } from "vitest";
import { cooksOf, enterFailed, typedOutcome, agentName, retireQuestion, agentTone, blockReason, heldDetails, heldLine, inYokeWords, notTakingTickets, stateWord, heldTone, clockSeconds, conciergeName, displayName, duration, tickClock, kindOf, liveHeader, shouldFollow, statusLight, toneColor, agentColor, colorWhy, unknownTickets, workingLine, leadingBead, taskBead, claimsOf, guestWorkingLine, rowTask, waitingOnYouLine, needsRestart, restartSays } from "./agentLogic";
import { promptCandidates } from "./promptLogic";
import { readFileSync } from "node:fs";
import type { AgentState } from "./logic";

const agent = (over: Partial<AgentState> = {}): AgentState => ({ name: "eng1", role: "eng", state: "idle", active: null, ...over });

describe("kindOf", () => {
  it("knows the kinds yoke.is shows and nothing else", () => {
    expect(kindOf("claude")).toEqual({ key: "claude", label: "Claude Code", mono: "Cl" });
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
    expect(enterFailed("invalid", "No typed line to finish.").text).toBe("Enter didn't go through (No typed line to finish).");
  });

  it("follows the bottom only when the reader is there", () => {
    expect(shouldFollow(900, 100, 1010)).toBe(true);
    expect(shouldFollow(200, 100, 1010)).toBe(false);
  });
});

describe("statusLight", () => {
  const a = (state: string, blocked: unknown = null) => ({ state, blocked });

  it("is green when an agent is working, and nothing to show before status", () => {
    expect(statusLight([a("idle"), a("busy")], null)).toEqual({ color: "green", why: "1 agent is working" });
    expect(statusLight(null, null)).toBeNull();
  });

  it("is red when an agent is blocked, even with others working, or the kitchen can't be reached", () => {
    expect(statusLight([a("busy"), a("busy", { reason: "permission prompt" }), a("idle", "login")], null)).toEqual({ color: "red", why: "2 agents are blocked" });
    expect(statusLight([a("busy")], "imac")).toEqual({ color: "red", why: "Can't reach imac" });
  });

  it("is gray when no agent is working", () => {
    expect(statusLight([a("idle"), a("idle")], null)).toEqual({ color: "gray", why: "No agent is working" });
    expect(statusLight([], null)?.color).toBe("gray");
  });

  it("keeps items and questions in a blocked project's reason before and after its agents load", () => {
    const facts = { blockedTasks: 2, needsYou: 3, questions: 1 };
    expect(statusLight(null, null, facts)).toEqual({ color: "red", why: "2 tasks are blocked; 3 items need you; 1 question waits on your answer" });
    expect(statusLight([a("busy")], null, facts)).toEqual({ color: "red", why: "2 tasks are blocked; 3 items need you; 1 question waits on your answer; 1 agent is working" });
    expect(statusLight([], null, { blockedTasks: 1, needsYou: 1, questions: 2, waiting: ["Concierge"] })).toEqual({
      color: "red", why: "1 task is blocked; 1 item needs you; 2 questions wait on your answer; no agent is working; Concierge is waiting on you",
    });
  });

  // DESIGN.md: red only when a person must act; a task waiting on another task is a wait.
  it("is amber when the project's board has tasks blocked on something other than the person, whatever its agents do", () => {
    expect(statusLight([a("busy")], null, { blockedTasks: 3 })).toEqual({ color: "amber", why: "3 tasks are blocked; 1 agent is working" });
    expect(statusLight([a("idle")], null, { blockedTasks: 1 })).toEqual({ color: "amber", why: "1 task is blocked; no agent is working" });
    // Known before the kitchen answers, too.
    expect(statusLight(null, null, { blockedTasks: 2 })).toEqual({ color: "amber", why: "2 tasks are blocked" });
    // A blocked task that waits on the person is red.
    expect(statusLight([a("busy")], null, { blockedTasks: 2, blockedForYou: 1, needsYou: 1 })?.color).toBe("red");
    expect(statusLight([a("busy")], null, { blockedTasks: 0 })?.color).toBe("green");
  });

  it("counts a shared kitchen's agents as the kitchen's, not the project's", () => {
    const shared = { kitchen: "yoke", sharedWith: ["DROdio"] };
    expect(statusLight([a("busy"), a("busy"), a("idle")], null, shared)).toEqual({ color: "green", why: "2 agents are working in the yoke swarm, which this project shares with DROdio" });
    expect(statusLight([a("busy", { reason: "permission prompt" })], null, { kitchen: "yoke", sharedWith: ["DROdio", "Site"] })).toEqual({
      color: "red",
      why: "1 agent is blocked in the yoke swarm, which this project shares with DROdio and Site",
    });
    expect(statusLight([a("idle")], null, shared)?.why).toBe("No agent is working in the yoke swarm, which this project shares with DROdio");
    // Blocked tasks are the project's own, and come first.
    expect(statusLight([a("busy")], null, { ...shared, blockedTasks: 2 })?.why).toBe("2 tasks are blocked; 1 agent is working in the yoke swarm, which this project shares with DROdio");
  });

  it("is red when a task needs the person, over tasks blocked on something else", () => {
    expect(statusLight([a("busy")], null, { needsYou: 1, inProgress: 2 })).toEqual({ color: "red", why: "1 item needs you; 1 agent is working" });
    expect(statusLight([a("idle")], null, { needsYou: 2, inProgress: 0 })?.why).toBe("2 items need you; no agent is working");
    expect(statusLight([a("busy")], null, { blockedTasks: 1, needsYou: 3 })?.color).toBe("red");
    expect(statusLight([a("busy", { reason: "permission prompt" })], null, { needsYou: 1 })?.color).toBe("red");
    expect(statusLight(null, null, { needsYou: 1 })).toEqual({ color: "red", why: "1 item needs you" });
  });

  it("is red when an agent's question waits on the person, beside any needs-you items", () => {
    expect(statusLight([a("busy")], null, { questions: 1, inProgress: 1 })).toEqual({ color: "red", why: "1 question waits on your answer; 1 agent is working" });
    expect(statusLight([a("idle")], null, { needsYou: 1, questions: 2 })?.why).toBe("1 item needs you; 2 questions wait on your answer; no agent is working");
    expect(statusLight(null, null, { questions: 1 })).toEqual({ color: "red", why: "1 question waits on your answer" });
    expect(statusLight([a("busy")], null, { blockedTasks: 1, questions: 1 })?.color).toBe("red");
  });

  it("is green or gray from the project's own tasks in progress once its beads are read, not its kitchen's agents", () => {
    const shared = { kitchen: "yoke", sharedWith: ["DROdio"] };
    expect(statusLight([a("busy")], null, { ...shared, inProgress: 0 })).toEqual({
      color: "gray",
      why: "Nothing is in progress; 1 agent is working in the yoke swarm, which this project shares with DROdio",
    });
    expect(statusLight([a("idle")], null, { ...shared, inProgress: 2 })).toEqual({
      color: "green",
      why: "2 tasks are in progress; no agent is working in the yoke swarm, which this project shares with DROdio",
    });
    // Not before the kitchen answers: its status may yet be red.
    expect(statusLight(null, null, { inProgress: 1 })).toBeNull();
    expect(statusLight(null, null, { inProgress: 0 })).toBeNull();
    // Beads not read (or none to read): the agents decide, as before.
    expect(statusLight([a("busy")], null, { needsYou: 0 })?.color).toBe("green");
  });

  it("draws every agent tone in the colour its project square uses for it", () => {
    expect([toneColor("ok"), toneColor("idle"), toneColor("blocked"), toneColor("problem")]).toEqual(["green", "gray", "red", "amber"]);
    const css = readFileSync(new URL("./agents.css", import.meta.url), "utf8");
    const fill = (re: RegExp) => css.match(re)?.[1];
    for (const tone of ["ok", "idle", "blocked", "problem"] as const) {
      const mark = tone === "idle" ? fill(/\.agent\s+\.kind\s*\{[^}]*[;{\s]color\s*:\s*(var\(--\w+\))/) : fill(new RegExp(`\\.agent\\.mark-${toneColor(tone)}\\s+\\.kind[^{]*\\{\\s*color\\s*:\\s*(var\\(--[\\w-]+\\))`));
      const square = fill(new RegExp(`\\.proj\\s+\\.mono\\.${toneColor(tone)}\\s*\\{\\s*background\\s*:\\s*(var\\(--[\\w-]+\\))`));
      expect([tone, square]).toEqual([tone, mark]);
      expect(mark).toBeTruthy();
    }
  });

  it("doesn't call a project blocked for an agent kitchen stopped handing tickets to", () => {
    expect(statusLight([a("blocked", GUEST_STALL.blocked)], null)?.color).toBe("gray");
  });
});

/** The guest cook as `kitchen status` printed it on 2026-12-11: idle and done on screen, held by kitchen. */
const GUEST_STALL: AgentState = {
  active: null,
  backend: "claude",
  blocked: { id: "48aa6a31", reason: "Claude stopped picking up tickets; ticket requeued; restart the cook.", reported: true, since: 1797030584 },
  name: "guest",
  queued: 1,
  role: "eng",
  state: "blocked",
};

describe("an agent kitchen stopped handing tickets to", () => {
  it("isn't shown blocked: it says it isn't taking tickets, and why, in the warning colour", () => {
    expect(notTakingTickets(GUEST_STALL)).toBe(true);
    expect(agentTone(GUEST_STALL)).toBe("problem");
    expect(stateWord(GUEST_STALL)).toBe("not taking tickets");
    expect(heldLine(GUEST_STALL)).toBe("Not taking tickets: Claude stopped picking up tickets; ticket requeued; restart the agent.");
  });

  it("leaves a real block blocked, with kitchen's reason when it gives one", () => {
    const prompt = { ...GUEST_STALL, state: "busy", blocked: { reason: "Claude blocked, needs approval: Bash(rm -rf build)" } };
    expect([notTakingTickets(prompt), agentTone(prompt), stateWord(prompt)]).toEqual([false, "blocked", "blocked"]);
    expect(heldLine(prompt)).toBe("Needs your OK: Bash(rm -rf build)");
    expect(heldLine({ blocked: { reason: "permission prompt" } })).toBe("Blocked: permission prompt");
    expect(heldLine({ blocked: true })).toBe("");
    expect(heldLine({ blocked: null })).toBe("");
    expect(blockReason({ blocked: " waiting on a login " })).toBe("waiting on a login");
  });

  it("says an agent held only at an optional tip is at it, keeping kitchen's words as the details", () => {
    const atTip = { ...GUEST_STALL, state: "busy", blocked: { reason: "Claude blocked, needs approval: Bash" } };
    expect(heldLine(atTip, true)).toBe("At an optional tip");
    expect(heldDetails(atTip, true)).toBe("Claude blocked, needs approval: Bash");
    expect(heldLine(atTip)).toBe("Needs your OK: Bash");
    // Not held, or held for another reason: the tip changes nothing.
    expect(heldLine({ blocked: null }, true)).toBe("");
    expect(heldLine(GUEST_STALL, true)).toBe("Not taking tickets: Claude stopped picking up tickets; ticket requeued; restart the agent.");
  });
});

describe("a held agent's row, in plain words", () => {
  const MOD = "Claude Code 2.1.347 did not load kitchen's delivery mod within 30 seconds, so it can't receive tickets. Mods need Claude Code 2.1.287 or later, and --safe-mode, --bare, disableAllHooks and an organization's allowManagedModsOnly turn them off. Claude may also be waiting at a popup: check with kitchen peek. A session started by an older kitchen loads the mod when /reload-plugins is run in it.";
  const DELIVERY = "Kitchen could not confirm delivery of ticket 4dd3738d. Run kitchen peek eng1 to look at its screen.";

  it("says what is wrong and the one thing to do, not kitchen's text", () => {
    expect(heldLine({ blocked: { id: "startup", reason: MOD } })).toBe("Didn't finish starting: it may be waiting at a one-time prompt on its live screen");
    expect(heldLine({ blocked: { reason: "No startup check-in within 30 seconds; the agent may be waiting at a popup." } })).toBe("Didn't finish starting: it may be waiting at a one-time prompt on its live screen");
    expect(heldLine({ blocked: { reason: DELIVERY } })).toBe("A ticket may not have reached it: check its live screen");
    expect(heldLine({ blocked: { reason: "Codex blocked, needs approval: " } })).toBe("Needs your OK on its live screen");
    for (const line of [heldLine({ blocked: { reason: MOD } }), heldLine({ blocked: { reason: DELIVERY } })]) expect(line).not.toMatch(/kitchen|peek|mod\b/i);
  });

  // Kitchen's startup reasons that name its delivery mod but no prompt.
  const IN_TURN = "eng1's Claude is still in a turn it began before kitchen's update, so it can't take tickets yet. Kitchen restarts it on the delivery mod, with its conversation, when the turn ends.";
  const UNENDED = "eng1's Claude has a turn that was released or interrupted, and kitchen hasn't seen it end, so it can't restart eng1 on the delivery mod. To restart it with its conversation: run kitchen attach eng1, type /exit at its prompt, press Ctrl-b then d to leave the kitchen's window, then run kitchen open --resume.";
  const NO_FOLDER = "eng1's Claude started before kitchen's delivery mod, and kitchen left it running because its folder /old no longer exists. Recreate the folder and kitchen restarts it on the mod with its conversation, or run kitchen clock-out eng1.";

  it.each([undefined, "startup"])("claims a one-time prompt only for a missed check-in, not for every start on hold (kind %s)", (kind) => {
    const held = (reason: string) => ({ blocked: { id: "startup", kind, reason } });
    expect(heldLine(held(IN_TURN))).toBe("Can't take tickets yet: it restarts by itself when its turn ends");
    expect(heldLine(held(UNENDED))).toBe("Needs a restart to take tickets: its interrupted turn was never seen to end");
    // The steps are in kitchen's own words.
    expect(heldDetails(held(UNENDED))).toContain("type /exit at its prompt");
    expect(heldLine(held(NO_FOLDER))).toBe("Can't take tickets: its folder is gone. It restarts once the folder is back");
    // A restart that failed for another reason keeps kitchen's words.
    expect(heldLine(held("eng1's Claude was stopped to restart it on kitchen's delivery mod, but the restart failed: no space left."))).toMatch(/^Blocked: eng1's Claude was stopped .* no space left/);
    expect(heldLine(held(MOD))).toBe("Didn't finish starting: it may be waiting at a one-time prompt on its live screen");
  });

  it.each([undefined, "startup"])("shows one that restarts by itself as waiting, and one that needs a person as blocked (kind %s)", (kind) => {
    const held = (reason: string) => ({ name: "eng1", state: "blocked", active: null, blocked: { id: "startup", kind, reason } }) as AgentState;
    const own = held(IN_TURN);
    expect([stateWord(own), agentTone(own), agentColor(own), colorWhy(own)]).toEqual(["waiting to restart", "problem", "amber", "waiting to restart"]);
    expect(statusLight([own], null, { inProgress: 1 })).toEqual({ color: "amber", why: "1 task is in progress; no agent is working; 1 agent restarts by itself when its turn ends" });
    expect(statusLight([own, own], null)?.why).toBe("No agent is working; 2 agents restart by themselves when their turns end");
    for (const reason of [UNENDED, NO_FOLDER, MOD]) {
      expect([stateWord(held(reason)), agentColor(held(reason)), statusLight([held(reason)], null)?.color]).toEqual(["blocked", "red", "red"]);
    }
    // Still in its turn, it can stop at something only the person can answer.
    expect([agentColor(own, { asked: true }), colorWhy(own, { asked: true })]).toEqual(["red", "waiting to restart, waiting on your answer"]);
    expect(agentColor(own, { needsYou: true })).toBe("red");
    expect(statusLight([own], null, { waiting: ["Bea"], waitingAgents: ["eng1"] })).toEqual({ color: "red", why: "Bea is waiting on you" });
    // Its turn can't end before the lead answers, or while it sits at a tip: that is what it waits on.
    expect([agentColor(own, { lead: true }), colorWhy(own, { lead: true })]).toEqual(["amber", "waiting on the lead's answer"]);
    expect([agentColor(own, { tip: true }), colorWhy(own, { tip: true })]).toEqual(["amber", "at an optional tip"]);
    expect(statusLight([own], null, { leadAgents: ["eng1"] })).toEqual({ color: "amber", why: "No agent is working; 1 agent waits on the lead's answer" });
    expect(statusLight([own], null, { tipAgents: ["eng1"] })).toEqual({ color: "amber", why: "No agent is working; 1 agent is at an optional tip" });
    // Nothing restarts it while everything is stopped.
    const stopped = { ...own, state: "stopped" };
    expect([stateWord(stopped), agentColor(stopped), statusLight([stopped], null)]).toEqual(["stopped", "gray", { color: "gray", why: "No agent is working" }]);
  });

  // Each state kitchen can report with this hold, by whose its open prompt is: the mark, its words and the project's light.
  it.each([
    ["blocked", {}, "amber", "waiting to restart", "amber"],
    ["blocked", { tip: true }, "amber", "at an optional tip", "amber"],
    ["blocked", { lead: true }, "amber", "waiting on the lead's answer", "amber"],
    ["blocked", { asked: true }, "red", "waiting to restart, waiting on your answer", "red"],
    ["exited", {}, "red", "blocked", "red"],
    ["stopped", {}, "gray", "stopped", "gray"],
  ] as const)("one held until its turn ends, %s, prompt %j: %s", (state, task: { tip?: boolean; lead?: boolean; asked?: boolean }, mark, why, light) => {
    const a = { name: "eng1", state, active: null, blocked: { kind: "startup", reason: IN_TURN } } as AgentState;
    const at = (on?: boolean) => (on ? ["eng1"] : []);
    expect([agentColor(a, task), colorWhy(a, task)]).toEqual([mark, why]);
    expect(statusLight([a], null, { tipAgents: at(task.tip), leadAgents: at(task.lead), waitingAgents: at(task.asked), waiting: at(task.asked) })?.color).toBe(light);
  });

  it("says one that exited in the turn it was to restart after needs a restart", () => {
    const a = { state: "exited", blocked: { kind: "startup", reason: IN_TURN } };
    expect(heldLine(a)).toBe("Needs a restart to take tickets: it stopped running before its turn ended");
    expect(heldDetails(a)).toBe(IN_TURN);
  });

  it("goes by what kitchen says it holds the agent for, not by words a permission prompt quotes", () => {
    const blocked = { kind: "approval", reason: "Claude blocked, needs approval: say so when the turn ends" };
    expect(agentTone({ state: "blocked", blocked })).toBe("blocked");
    expect(agentTone({ state: "blocked", blocked: { reason: blocked.reason } })).toBe("blocked");
    expect(agentTone({ state: "blocked", blocked: { kind: "approval", reason: IN_TURN } })).toBe("blocked");
  });

  it("keeps kitchen's own words as details, only when the line doesn't already show them", () => {
    expect(heldDetails({ blocked: { reason: MOD } })).toBe(MOD);
    expect(heldDetails({ blocked: { reason: DELIVERY } })).toBe(DELIVERY);
    expect(heldDetails({ blocked: { reason: "permission prompt" } })).toBe("");
    expect(heldDetails({ blocked: null })).toBe("");
  });
});

describe("an agent whose kitchen says which kind of block it is", () => {
  const STALLED = "Claude stopped picking up tickets; its ticket waits and goes out if it starts again. If it doesn't, restart the cook.";
  const ASKS = "Claude blocked, needs approval: Bash(git push)";
  const STARTING = "No startup check-in within 30 seconds; the agent may be waiting at a popup.";
  const UNSURE = "Kitchen could not confirm delivery of ticket 4dd3738d. Run `kitchen peek eng1` before releasing the cook.";
  const STOPPED = "stopped; Claude takes no tickets until someone types at it";
  const read = (kind: unknown, reason: string) => {
    const a = { name: "eng1", role: "eng", state: "blocked", active: null, blocked: { id: "x", kind, reason, since: 1, reported: true } };
    return [stateWord(a), agentTone(a), heldLine(a), promptCandidates([a]).length];
  };
  const OK_ON_SCREEN = "Needs your OK on its live screen";
  const NOT_STARTED = "Didn't finish starting: it may be waiting at a one-time prompt on its live screen";
  const NOT_REACHED = "A ticket may not have reached it: check its live screen";

  it("goes by the kind, whatever the reason says", () => {
    for (const reason of [STALLED, ASKS, STARTING, UNSURE, STOPPED, "new words"]) {
      expect(read("unclaimed", reason), reason).toEqual(["not taking tickets", "problem", expect.stringMatching(/^Not taking tickets: /), 1]);
      expect(read("approval", reason), reason).toEqual(["blocked", "blocked", reason === ASKS ? "Needs your OK: Bash(git push)" : OK_ON_SCREEN, 1]);
      expect(read("unconfirmed", reason), reason).toEqual(["blocked", "blocked", NOT_REACHED, 1]);
    }
    // Its command only quotes the words of a stall.
    expect(read("approval", 'Claude blocked, needs approval: Bash(rg "stopped picking up tickets")')).toEqual(["blocked", "blocked", 'Needs your OK: Bash(rg "stopped picking up tickets")', 1]);
  });

  it("says which start went wrong, or what stopped it, in kitchen's words where Yoke has none", () => {
    expect(read("startup", STARTING)).toEqual(["blocked", "blocked", NOT_STARTED, 1]);
    expect(read("startup", "The move failed. It needs approval: run it again.")).toEqual(["blocked", "blocked", "Blocked: The move failed. It needs approval: run it again.", 1]);
    expect(read("stopped", STOPPED)).toEqual(["blocked", "blocked", `Blocked: ${STOPPED}`, 1]);
    expect(read("stopped", STALLED)[0]).toBe("blocked");
  });

  it("says the lead has an approval, but never that a stalled agent waits on the lead", () => {
    const a = (kind: string, reason: string) => ({ blocked: { id: "x", kind, reason, since: 1, reported: true } }) as never;
    const quoted = a("approval", "Needs approval: rg 'stopped picking up tickets'");
    expect(heldLine(quoted, false, true)).toBe("Waits on the lead's answer to its permission prompt");
    expect(heldLine(quoted)).toBe("Needs your OK: rg 'stopped picking up tickets'");
    expect(heldLine(a("unclaimed", "It took no ticket"), false, true)).toBe("Not taking tickets: It took no ticket");
  });

  it("goes by the words when an older kitchen sends no kind, or a newer one sends a kind Yoke doesn't know", () => {
    for (const kind of [undefined, null, "elsewhere", 3]) {
      expect(read(kind, STALLED)[0], String(kind)).toBe("not taking tickets");
      expect(read(kind, ASKS)[2], String(kind)).toBe("Needs your OK: Bash(git push)");
      expect(read(kind, STARTING)[2], String(kind)).toBe(NOT_STARTED);
      expect(read(kind, UNSURE)[2], String(kind)).toBe(NOT_REACHED);
      expect(read(kind, STOPPED)[2], String(kind)).toBe(`Blocked: ${STOPPED}`);
    }
  });

  it("keeps kitchen's words as the details of a line that doesn't show them", () => {
    expect(heldDetails({ blocked: { kind: "approval", reason: "new words" } })).toBe("new words");
    expect(heldDetails({ blocked: { kind: "approval", reason: ASKS } })).toBe(ASKS);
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

  it("reads an agent of a kitchen the global stop suspended as stopped, in gray, even if kitchen held it", () => {
    expect(agentTone(agent("stopped"))).toBe("idle");
    expect(agentTone(agent("stopped", { reason: "permission prompt" }))).toBe("idle");
    expect(stateWord({ name: "a", role: "eng", state: "stopped", active: "t1", blocked: { reason: "prompt" } })).toBe("stopped");
    expect(agentColor({ state: "stopped", blocked: null })).toBe("gray");
    expect(agentColor({ state: "stopped", blocked: null }, { column: "blocked", needsYou: true, asked: true })).toBe("gray");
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
  it("calls a researcher by its number, unless the host renamed it", () => {
    expect(agentName({}, { name: "researcher-1", role: "researcher" }, undefined)).toBe("researcher 1");
    expect(agentName({}, { name: "researcher_12", role: "researcher" }, {})).toBe("researcher 12");
    expect(agentName({}, { name: "researcher-2", role: "researcher" }, { "researcher-2": "Scout" })).toBe("Scout");
    expect(agentName({}, { name: "hazel", role: "researcher" }, undefined)).toBe("hazel");
    expect(agentName({}, { name: "researcher-3", role: "eng" }, undefined)).toBe("researcher-3");
  });
});

describe("retireQuestion", () => {
  const tickets = { t1: "Make the board load faster" };

  it("asks plainly for an idle agent with nothing queued", () => {
    expect(retireQuestion("rev", { state: "idle", active: null, queued: 0 }, tickets)).toBe("Retire rev? It will leave the swarm.");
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

describe("cooksOf", () => {
  it("lists the kitchen's cooks but not the Concierge, by the name Yoke shows", () => {
    const st = { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "idle", active: null }, { name: "codex-1", role: "eng", state: "idle", active: null }, { name: "app", role: "eng", state: "busy", active: "t" }] };
    expect(cooksOf(st, { "codex-1": "Builder" })).toEqual([{ name: "codex-1", label: "Builder" }, { name: "app", label: "app" }]);
    expect(cooksOf("loading", undefined)).toEqual([]);
    expect(cooksOf({ kind: "unreachable", message: "x" }, undefined)).toEqual([]);
  });
});

describe("an agent's task bead", () => {
  const known = new Set(["yoke-131", "yoke-131.2", "yoke-9rp"]);

  it("reads a known bead id at the very start of the ticket, and nothing else", () => {
    expect(leadingBead("yoke-131: Read the brief first.", known)).toBe("yoke-131");
    expect(leadingBead("  yoke-131.2 — the preview", known)).toBe("yoke-131.2");
    // Later in the text, unknown, a longer id that merely starts with a known one, or a hyphenated word.
    expect(leadingBead("Next: yoke-131, now P1.", known)).toBeNull();
    expect(leadingBead("yoke-zzz: something", known)).toBeNull();
    expect(leadingBead("yoke-131.25: something", known)).toBeNull();
    expect(leadingBead("yoke-131x: something", known)).toBeNull();
    expect(leadingBead("Re-review the fix", new Set(["Re-review"]))).toBe("Re-review");
    expect(leadingBead(undefined, known)).toBeNull();
    // Sentence punctuation after the id.
    expect(leadingBead("yoke-131. Build the panel", known)).toBe("yoke-131");
    expect(leadingBead("yoke-131.2.", known)).toBe("yoke-131.2");
    // A file name or dotted word isn't an id.
    expect(leadingBead("yoke-131.md has the plan", known)).toBeNull();
    expect(leadingBead("yoke-131.foo", known)).toBeNull();
    for (const t of ["yoke-131)", "yoke-131.)", "yoke-131...", 'yoke-131."']) expect(leadingBead(t, known)).toBe("yoke-131");
  });

  it("takes the ticket's bead first, else the in-progress bead claimed under the agent's name", () => {
    const claims = new Map([["panel", "yoke-9rp"]]);
    const tickets = { t1: "yoke-131: build it", t2: "Answers: (1) yes" };
    expect(taskBead({ name: "panel", active: "t1" }, tickets, known, claims)).toBe("yoke-131");
    expect(taskBead({ name: "panel", active: "t2" }, tickets, known, claims)).toBe("yoke-9rp");
    expect(taskBead({ name: "panel", active: null }, tickets, known, claims)).toBe("yoke-9rp");
    expect(taskBead({ name: "other", active: "t2" }, tickets, known, claims)).toBeNull();
    // The brief hasn't named the ticket yet.
    expect(taskBead({ name: "other", active: "t9" }, tickets, known, undefined)).toBeNull();
  });

  it("takes the task a room shares for the agent first, when the board knows it", () => {
    const claims = new Map([["panel", "yoke-9rp"]]);
    expect(taskBead({ name: "panel", active: "t9", task: "yoke-131" }, undefined, known, claims)).toBe("yoke-131");
    expect(taskBead({ name: "panel", active: "t9", task: "yoke-gone" }, undefined, known, claims)).toBe("yoke-9rp");
  });

  it("gives a guest the task's title, else just Working, never a ticket id", () => {
    expect(guestWorkingLine({ state: "busy" }, " Detect speech ")).toBe("Detect speech");
    expect(guestWorkingLine({ state: "busy" }, undefined)).toBe("Working");
    expect(guestWorkingLine({ state: "idle" }, "Detect speech")).toBe("");
  });

  it("maps each assignee to the in-progress bead they updated last, the newest first", () => {
    const b = (id: string, status: string, assignee: string | null, updated_at: string | null) => ({ id, status, assignee, updated_at });
    const claims = claimsOf([
      b("a-1", "in_progress", "panel", "2026-12-12T10:00:00Z"),
      b("a-2", "in_progress", "panel", "2026-12-12T11:00:00Z"),
      b("a-3", "closed", "panel", "2026-12-12T12:00:00Z"),
      b("a-4", "open", "ops", "2026-12-12T12:00:00Z"),
      b("a-5", "in_progress", null, "2026-12-12T12:00:00Z"),
      b("a-6", "in_progress", "ops", null),
      // Later as text, earlier in time (09:00Z); and a tie, which goes to the lower id.
      b("a-7", "in_progress", "rev", "2026-12-12T12:00:00.5+03:00"),
      b("a-8", "in_progress", "rev", "2026-12-12T10:30:00Z"),
      b("a-10", "in_progress", "tie", "2026-12-12T10:00:00Z"),
      b("a-09", "in_progress", "tie", "2026-12-12T10:00:00Z"),
      b("a-11", "in_progress", "odd", "not a time"),
      b("a-12", "in_progress", "odd", "2026-01-01T00:00:00Z"),
    ]);
    expect([...claims]).toEqual([["panel", "a-2"], ["rev", "a-8"], ["tie", "a-09"], ["odd", "a-12"], ["ops", "a-6"]]);
  });

  it("keeps a blocked bead its assignee's until they have one in progress", () => {
    const b = (id: string, status: string, updated_at: string | null) => ({ id, status, assignee: "panel", updated_at });
    const held = b("a-1", "blocked", "2026-12-12T12:00:00Z");
    const going = b("a-2", "in_progress", null);
    expect([...claimsOf([held])]).toEqual([["panel", "a-1"]]);
    expect([...claimsOf([held, going])]).toEqual([["panel", "a-2"]]);
    expect([...claimsOf([going, held])]).toEqual([["panel", "a-2"]]);
    expect([...claimsOf([held, b("a-0", "blocked", "2026-12-12T13:00:00Z")])]).toEqual([["panel", "a-0"]]);
    expect([...claimsOf([b("a-3", "closed", null), b("a-4", "open", null)])]).toEqual([]);
  });
});

describe("an agent's mark colour", () => {
  const busy = { name: "app", role: "eng", state: "busy", active: "t1" };
  const idle = { name: "app", role: "eng", state: "idle", active: null };
  const held = { ...idle, blocked: "login" };
  const stalled = { ...idle, blocked: { reason: "Claude stopped picking up tickets; ticket requeued; restart the cook." } };

  it("takes the project square's four colours, red over amber over green over gray", () => {
    expect(agentColor(busy)).toBe("green");
    expect(agentColor(idle)).toBe("gray");
    expect(agentColor(held)).toBe("red");
    // Kitchen can't run it: a person must act.
    expect(agentColor(stalled)).toBe("amber");
    // Its task bead: labelled needs-you is red (its person must act); otherwise blocked is amber.
    expect(agentColor(busy, { column: "blocked" })).toBe("amber");
    expect(agentColor(idle, { column: "blocked" })).toBe("amber");
    expect(agentColor(busy, { column: "in_progress", needsYou: true })).toBe("red");
    expect(agentColor(idle, { needsYou: true })).toBe("red");
    expect(agentColor(held, { needsYou: true })).toBe("red");
    expect(agentColor(stalled, { column: "blocked" })).toBe("amber");
    expect(agentColor(stalled, { needsYou: true })).toBe("red");
    expect(agentColor(busy, { column: "in_progress" })).toBe("green");
    // Its question in the thread waits on the person's answer.
    expect(agentColor(busy, { asked: true })).toBe("red");
    expect(agentColor(idle, { asked: true })).toBe("red");
    expect(agentColor(held, { asked: true })).toBe("red");
    expect(agentColor(busy, { asked: true, column: "blocked" })).toBe("red");
  });

  it("says in the tooltip when the task, not the agent, gives the colour", () => {
    expect(colorWhy(busy, { column: "blocked" })).toBe("working, its task is blocked");
    expect(colorWhy(idle, { needsYou: true })).toBe("idle, its task needs you");
    expect(colorWhy(held, { column: "blocked", needsYou: true })).toBe("blocked");
    expect(colorWhy(busy)).toBe("working");
    expect(colorWhy(idle, { asked: true, needsYou: true })).toBe("idle, waiting on your answer");
    expect(colorWhy(idle, { asked: true, column: "blocked" })).toBe("idle, waiting on your answer");
    expect(colorWhy(stalled, { asked: true })).toBe("not taking tickets, waiting on your answer");
    // Already amber from kitchen: a blocked task adds nothing; needs-you turns it red and says so.
    expect(colorWhy(stalled, { column: "blocked" })).toBe("not taking tickets");
    expect(colorWhy(stalled, { needsYou: true })).toBe("not taking tickets, its task needs you");
  });

  it("draws an agent held only at an optional tip amber, not as blocked on the person", () => {
    // Kitchen reports the agent at Claude Code's tip as blocked ('needs approval: Bash').
    const atTip = { ...idle, blocked: "needs approval: Bash" };
    expect(agentColor(atTip, { tip: true })).toBe("amber");
    expect(colorWhy(atTip, { tip: true })).toBe("at an optional tip");
    // Its own task or question still makes it red, and says why.
    expect(agentColor(atTip, { tip: true, needsYou: true })).toBe("red");
    expect(colorWhy(atTip, { tip: true, needsYou: true })).toBe("at an optional tip, its task needs you");
    expect(colorWhy(atTip, { tip: true, asked: true })).toBe("at an optional tip, waiting on your answer");
    // A blocked task adds nothing to an agent already amber.
    expect(colorWhy(atTip, { tip: true, column: "blocked" })).toBe("at an optional tip");
    // The tip fact alone doesn't calm an agent kitchen doesn't hold.
    expect(agentColor(busy, { tip: true })).toBe("green");
    expect(colorWhy(busy, { tip: true })).toBe("working");
    expect(colorWhy(stalled, { tip: true })).toBe("not taking tickets");
    expect(agentColor({ ...atTip, state: "stopped" }, { tip: true })).toBe("gray");
    // The row's tone class follows the same rule.
    expect(heldTone(atTip, true)).toBe("problem");
    expect(heldTone(atTip, false)).toBe("blocked");
    expect(heldTone(stalled, true)).toBe("problem");
    expect(heldTone(busy, true)).toBe("ok");
  });
});

describe("inYokeWords", () => {
  it("rewrites the runtime's own status phrases", () => {
    expect(inYokeWords("Claude stopped picking up tickets; ticket requeued; restart the cook.")).toBe("Claude stopped picking up tickets; ticket requeued; restart the agent.");
    expect(inYokeWords("Interrupted: cook clocked out")).toBe("Interrupted: agent stopped");
    expect(inYokeWords("Ticket released by the sous")).toBe("Ticket released by the lead agent");
    expect(inYokeWords("Restart the Cook")).toBe("Restart the agent");
  });

  it("passes unknown text through unchanged", () => {
    for (const text of ["Claude blocked, needs approval: Bash(rm -rf build)", "the cookbook is open", "released by the sous-chef", ""]) expect(inYokeWords(text)).toBe(text);
  });

  it("applies to the live view's last report", () => {
    expect(liveHeader({ busy: false, ticket: null, seconds: null, lastReport: "Cook clocked out" })).toBe("Waiting for work · last did agent stopped");
  });
});

describe("rowTask", () => {
  const panelIds = new Set(["yoke-7k2.4"]);
  it("keeps the agent's own project's task first", () => {
    expect(rowTask("site-1", "yoke-7k2.4: Detect", "site", "yoke", panelIds)).toEqual({ bead: "site-1", project: "site" });
  });
  it("finds another Mac's agent's ticket id among the panel's tasks", () => {
    expect(rowTask(null, "yoke-7k2.4: Detect when speech starts", "imac", "yoke", panelIds)).toEqual({ bead: "yoke-7k2.4", project: "yoke" });
  });
  it("finds nothing for an unknown id, no ticket, the panel's own row, or no panel", () => {
    expect(rowTask(null, "yoke-9zz: Other", "imac", "yoke", panelIds)).toBeNull();
    expect(rowTask(null, undefined, "imac", "yoke", panelIds)).toBeNull();
    expect(rowTask(null, "yoke-7k2.4: Detect", "yoke", "yoke", panelIds)).toBeNull();
    expect(rowTask(null, "yoke-7k2.4: Detect", "imac", null, panelIds)).toBeNull();
  });
});

import { claimNames, macClaim, taskGap } from "./agentLogic";

describe("another Mac's agent's claim on the panel's board", () => {
  const imac = { host: "imac", name: "Pool House iMac" };
  const mini = { host: "me@DROdio-Mac-Mini.local", name: "Upstairs" };
  const claims = new Map([["imac-ph-61", "yoke-1"], ["mini-101", "yoke-2"], ["improver", "yoke-3"], ["mini-improver", "yoke-4"]]);
  const none = { bead: null, unsure: false };
  const unsure = { bead: null, unsure: true };
  const sure = (bead: string) => ({ bead, unsure: false });
  it("knows an agent by its Mac's name in front of its own: the host, or the last word of the host or the Mac's name", () => {
    expect(claimNames("ph-61", imac)).toEqual(["imac-ph-61"]);
    expect(claimNames("101", mini)).toEqual(["drodio-mac-mini-101", "mini-101", "upstairs-101"]);
    // A host that says nothing leaves the Mac's name in Yoke.
    expect(claimNames("ph-61", { host: "10.0.0.5", name: "Pool House iMac" })).toContain("imac-ph-61");
    // An agent named after its Mac already says which Mac it is on.
    expect(claimNames("mini-101", mini)).toContain("mini-101");
  });
  it("finds the claim under the Mac's name", () => {
    expect(macClaim("ph-61", imac, claims, [])).toEqual(sure("yoke-1"));
    expect(macClaim("101", mini, claims, [])).toEqual(sure("yoke-2"));
    expect(macClaim("mini-101", mini, claims, [{ mac: imac, agents: ["ph-61"] }])).toEqual(sure("yoke-2"));
    expect(macClaim("ph-6", imac, claims, [])).toEqual(none);
    expect(macClaim("ph-61", imac, undefined, [])).toEqual(none);
  });
  it("takes a claim in progress before a blocked one signed under the Mac's other name", () => {
    const both = new Map([["DROdio-Mac-Mini-101", "yoke-8"], ["mini-101", "yoke-9"]]);
    expect(macClaim("101", mini, both, [], (b) => b === "yoke-8")).toEqual(sure("yoke-9"));
    expect(macClaim("101", mini, both, [], () => true)).toEqual(sure("yoke-8"));
  });
  it("is unsure of a claim under the agent's bare name, which an agent anywhere could have signed", () => {
    expect(macClaim("improver", imac, claims, [])).toEqual(unsure);
    expect(macClaim("improver", mini, claims, [{ mac: null, agents: ["improver"] }, { mac: imac, agents: ["improver"] }])).toEqual(sure("yoke-4"));
  });
  it("is unsure of a claim another agent could have signed, on this Mac, another or its own", () => {
    expect(macClaim("ph-61", imac, claims, [{ mac: null, agents: ["imac-ph-61"] }])).toEqual(unsure);
    expect(macClaim("ph-61", imac, claims, [{ mac: mini, agents: ["imac-ph-61"] }])).toEqual(unsure);
    for (const [a, b] of [["101", "mini-101"], ["mini-101", "101"]]) expect(macClaim(a, mini, claims, [{ mac: mini, agents: [b] }])).toEqual(unsure);
    // Two Macs that go by one name, the second read or not.
    const office = { host: "imac.office", name: "Office iMac" };
    expect(macClaim("ph-61", imac, claims, [{ mac: office, agents: ["ph-61"] }])).toEqual(unsure);
    expect(macClaim("ph-61", imac, claims, [{ mac: office, agents: null }])).toEqual(unsure);
    expect(macClaim("ph-61", imac, claims, [{ mac: office, agents: ["ph-2"] }, { mac: mini, agents: null }, { mac: null, agents: null }])).toEqual(sure("yoke-1"));
  });
  it("takes the one updated last when an agent signed under two forms of its Mac's name", () => {
    const signed = (long: string, short: string) => claimsOf([
      { id: "yoke-5", status: "in_progress", assignee: "DROdio-Mac-Mini-101", updated_at: long },
      { id: "yoke-6", status: "in_progress", assignee: "mini-101", updated_at: short },
    ]);
    expect(macClaim("101", mini, signed("2026-12-22T00:00:00Z", "2026-12-23T00:00:00Z"), [])).toEqual(sure("yoke-6"));
    expect(macClaim("101", mini, signed("2026-12-23T00:00:00Z", "2026-12-22T00:00:00Z"), [])).toEqual(sure("yoke-5"));
    // The newer one may be another agent's: the older is surely this one's.
    expect(macClaim("101", mini, signed("2026-12-22T00:00:00Z", "2026-12-23T00:00:00Z"), [{ mac: null, agents: ["mini-101"] }])).toEqual(sure("yoke-5"));
  });
  it("finds a claim whatever the case of its letters, and doubts it as readily", () => {
    const loud = new Map([["iMac-PH-1", "yoke-7"]]);
    expect(macClaim("ph-1", imac, loud, [])).toEqual(sure("yoke-7"));
    expect(macClaim("ph-1", { host: "IMAC", name: "Den" }, new Map([["imac-ph-1", "yoke-7"]]), [])).toEqual(sure("yoke-7"));
    expect(macClaim("iMac-ph-1", imac, loud, [])).toEqual(sure("yoke-7"));
    expect(macClaim("ph-1", imac, loud, [{ mac: null, agents: ["Imac-ph-1"] }])).toEqual(unsure);
    expect(macClaim("ph-1", imac, loud, [{ mac: { host: "iMac.office", name: "Office" }, agents: ["Ph-1"] }])).toEqual(unsure);
    for (const [agent, by] of [["improver", "Improver"], ["Improver", "improver"]]) expect(macClaim(agent, imac, new Map([[by, "yoke-3"]]), [])).toEqual(unsure);
  });
  it("shows it when the ticket opens with no task the panel knows, and the ticket's task first", () => {
    const ids = new Set(["yoke-1", "yoke-2"]);
    expect(rowTask(null, "#2481 merged, so do yoke-2 next", "imac", "yoke", ids, "yoke-1")).toEqual({ bead: "yoke-1", project: "yoke" });
    expect(rowTask(null, "yoke-2: Build it", "imac", "yoke", ids, "yoke-1")).toEqual({ bead: "yoke-2", project: "yoke" });
    expect(rowTask(null, undefined, "yoke", "yoke", ids, "yoke-1")).toBeNull();
  });
  it("says why a row shows no task, or not its priority and size", () => {
    expect(taskGap({ busy: true, task: false, listRead: true, ticketRead: true })).toBe("No task found in this project");
    expect(taskGap({ busy: true, task: false, listRead: true, ticketRead: true, unsure: true })).toBe("Can't tell which task");
    expect(taskGap({ busy: true, task: false, listRead: false, ticketRead: true })).toBe("Task not read");
    expect(taskGap({ busy: true, task: false, listRead: true, ticketRead: false })).toBe("Task not read");
    // Its own project's list left it unsure, whether or not the open project's was read.
    expect(taskGap({ busy: true, task: false, listRead: false, ticketRead: true, unsure: true })).toBe("Can't tell which task");
    // The unread ticket may name the task, whatever the claims say.
    expect(taskGap({ busy: true, task: false, listRead: true, ticketRead: false, unsure: true })).toBe("Task not read");
    expect(taskGap({ busy: false, task: false, listRead: false, ticketRead: true })).toBeNull();
    expect(taskGap({ busy: true, task: true, listRead: true, ticketRead: false })).toBeNull();
    expect(taskGap({ busy: false, task: true, listRead: false, ticketRead: true })).toBe("Priority and size not read");
  });
});

describe("waitingOnYouLine", () => {
  const at = (d: number, h: number, min = 0) => new Date(2026, 11, d, h, min).getTime();
  it("says how many questions wait and since when: the day, or the time for one asked today", () => {
    const now = at(20, 18);
    expect(waitingOnYouLine([], now)).toBe("");
    expect(waitingOnYouLine([{ at: at(18, 9) }, { at: at(19, 9) }, { at: at(20, 9) }], now)).toBe(`Waiting on your answer · 3 questions since ${new Date(at(18, 9)).toLocaleDateString([], { month: "short", day: "numeric" })}`);
    const today = at(20, 15, 4);
    expect(waitingOnYouLine([{ at: today }], now)).toBe(`Waiting on your answer · 1 question since ${new Date(today).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
  });
});

describe("an agent held for a turn that was never seen to end", () => {
  // Kitchen's words before and after it had `kitchen restart`.
  const OLD = "eng1's Claude has a turn that was released or interrupted, and kitchen hasn't seen it end, so it can't restart eng1 on the delivery mod. To restart it with its conversation: run kitchen attach eng1, type /exit at its prompt, press Ctrl-b then d to leave the kitchen's window, then run kitchen open --resume.";
  const NEW = "eng1's Claude has a turn that was released or interrupted, and kitchen hasn't seen it end, so it doesn't restart eng1 on the delivery mod by itself. To restart it now with its conversation, run kitchen restart eng1. If that turn is still running, this ends it.";
  const IN_TURN = "eng1's Claude is still in a turn it began before kitchen's update, so it can't take tickets yet. Kitchen restarts it on the delivery mod, with its conversation, when the turn ends.";

  it("needs a restart, and no other held agent does", () => {
    for (const reason of [OLD, NEW]) expect(needsRestart({ blocked: { id: "startup", kind: "startup", reason } })).toBe(true);
    for (const blocked of [null, { reason: IN_TURN }, { reason: "permission prompt" }]) expect(needsRestart({ blocked })).toBe(false);
  });

  it("says how its restart ended, and nothing once it is back", () => {
    expect(restartSays("Builder", { state: "back" })).toBeNull();
    expect(restartSays("Builder", { state: "starting" })).toBe("Builder is still starting. Its row shows when it's back.");
    const held = (left: boolean, why: string | null, reason: string) => restartSays("Builder", { state: "held", left, why, blocked: { kind: "startup", reason } });
    expect(held(true, "Claude is not logged in", OLD)).toBe("Builder wasn't restarted, and is as it was: Claude is not logged in.");
    expect(held(true, null, NEW)).toBe("Builder wasn't restarted, and is as it was.");
    // Its words name the delivery mod, but no prompt waits.
    expect(held(false, "no space left", "eng1's Claude was stopped to restart it on kitchen's delivery mod, but the restart failed: no space left. Run kitchen open --resume to start it again with its conversation.")).toBe(
      "Builder was stopped and didn't start again: no space left. Its conversation is kept.",
    );
    expect(held(false, null, "No startup check-in within 30 seconds; the agent may be waiting at a popup.")).toBe(
      "Builder didn't start again. Didn't finish starting: it may be waiting at a one-time prompt on its live screen",
    );
    expect(needsRestart({ blocked: { reason: "eng1's Claude has a turn that was released or interrupted, and kitchen hasn't seen it end. Kitchen left it running because it couldn't restart it: Claude is not logged in. Once that is fixed, run kitchen restart eng1 again." } })).toBe(true);
    expect(restartSays("Builder", { state: "down" })).toContain("hasn't started again");
    expect(restartSays("Builder", { state: "stopped" })).toBe("Everything was stopped before Builder was back.");
    expect(restartSays("Builder", { state: "unknown" })).toContain("couldn't see whether Builder is back");
  });
});
