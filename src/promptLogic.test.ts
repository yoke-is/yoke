import { describe, expect, it } from "vitest";
import { answerFailed, closedOnItsOwn, promptCandidates, waitingWhy } from "./promptLogic";
import { agentColor, colorWhy, heldLine, statusLight } from "./agentLogic";

const a = (name: string, role: string, state: string, blocked: unknown = null) => ({ name, role, state, blocked });

describe("agent prompts", () => {
  it("reads held agents and a working Concierge, not idle or merely busy cooks", () => {
    expect(
      promptCandidates([
        a("sous", "sous", "busy"),
        a("eng1", "eng", "busy", { reason: "Claude blocked, needs approval: Bash" }),
        a("eng2", "eng", "busy"),
        a("eng3", "eng", "idle"),
        a("eng4", "eng", "idle", "Claude stopped picking up tickets; ticket requeued"),
      ]),
    ).toEqual(["sous", "eng1"]);
    expect(promptCandidates([a("sous", "sous", "idle")])).toEqual([]);
    expect(promptCandidates([a("sous", "sous", "idle", "needs approval")])).toEqual(["sous"]);
  });

  it("names who waits", () => {
    expect(waitingWhy(["Concierge"])).toBe("Concierge is waiting on you");
    expect(waitingWhy(["Concierge", "Bea", "eng2"])).toBe("Concierge, Bea and eng2 are waiting on you");
  });

  it("turns the project's light red with who waits: only the person can answer", () => {
    const busy = [a("sous", "sous", "busy")];
    expect(statusLight(busy, null, { waiting: ["Concierge"] })).toEqual({ color: "red", why: "Concierge is waiting on you" });
    expect(statusLight(null, null, { waiting: ["Concierge"] })).toEqual({ color: "red", why: "Concierge is waiting on you" });
    expect(statusLight(busy, null, { waiting: ["Concierge"], inProgress: 2 })).toEqual({ color: "red", why: "Concierge is waiting on you" });
    expect(statusLight(busy, null, { waiting: ["Concierge"], needsYou: 1, questions: 2, inProgress: 2 })).toEqual({
      color: "red",
      why: "Concierge is waiting on you; 1 item needs you; 2 questions wait on your answer",
    });
    expect(statusLight(null, null, { waiting: ["Concierge"], needsYou: 2 })).toEqual({ color: "red", why: "Concierge is waiting on you; 2 items need you" });
    expect(statusLight(busy, null, { waiting: ["Concierge"], blockedTasks: 2 })).toEqual({ color: "red", why: "2 tasks are blocked; 1 agent is working; Concierge is waiting on you" });
    expect(statusLight(null, null, { waiting: ["Concierge"], blockedTasks: 1 })).toEqual({ color: "red", why: "1 task is blocked; Concierge is waiting on you" });
    expect(statusLight(busy, "imac", { waiting: ["Concierge"] })!.why).toBe("Can't reach imac");
    expect(statusLight(busy, null, { waiting: [] })!.color).toBe("green");
  });

  it("counts an agent held at a prompt as waiting on you, not blocked", () => {
    const held = [a("sous", "sous", "busy"), a("eng1", "eng", "busy", { reason: "Claude blocked, needs approval: Bash" })];
    expect(statusLight(held, null, { waiting: ["Bea"], waitingAgents: ["eng1"] })).toEqual({ color: "red", why: "Bea is waiting on you" });
    const other = [...held, a("eng2", "eng", "busy", "waiting on a login")];
    expect(statusLight(other, null, { waiting: ["Bea"], waitingAgents: ["eng1"] })).toEqual({ color: "red", why: "1 agent is blocked; Bea is waiting on you" });
  });

  it("counts an agent whose prompt the lead has as neither blocked on you nor fine", () => {
    const held = [a("sous", "sous", "busy"), a("eng1", "eng", "busy", { reason: "Claude blocked, needs approval: Bash" })];
    expect(statusLight(held, null, { leadAgents: ["eng1"], inProgress: 2 })).toEqual({ color: "amber", why: "2 tasks are in progress; 1 agent is working; 1 agent waits on the lead's answer" });
    expect(heldLine(held[1], false, true)).toBe("Waits on the lead's answer to its permission prompt");
    expect(agentColor(held[1], { lead: true })).toBe("amber");
    expect(colorWhy({ ...held[1], active: null }, { lead: true })).toBe("waiting on the lead's answer");
    expect(agentColor(held[1])).toBe("red");
  });

  it("doesn't count an agent whose only prompt is an optional tip as blocked", () => {
    const tip = [a("sous", "sous", "busy"), a("eng1", "eng", "busy", { reason: "Claude blocked, needs approval: Bash" })];
    expect(statusLight(tip, null, { tipAgents: ["eng1"] })).toEqual({ color: "amber", why: "1 agent is working; 1 agent is at an optional tip" });
    expect(statusLight(tip, null, { tipAgents: ["eng1"], needsYou: 1 })).toEqual({ color: "red", why: "1 item needs you; 1 agent is working; 1 agent is at an optional tip" });
    expect(statusLight(tip, null, {})).toEqual({ color: "red", why: "1 agent is blocked" });
  });
});

describe("answer failures", () => {
  it("never claims a press that may not have happened", () => {
    expect(answerFailed("timeout", "timed out: kitchen press", "Dragon")).toBe("The answer may have gone through. Check Dragon before answering again.");
    expect(answerFailed("unreachable", "ssh: timed out", "Dragon")).toBe("Couldn't reach Dragon's Mac, so nothing was pressed (ssh: timed out). Try again when it's back.");
    expect(answerFailed("failed", "command failed: kitchen press: expected text not found", "Dragon")).toBe("Nothing was pressed: Dragon's question had changed or left its screen before the answer reached it.");
    expect(answerFailed("failed", "error: unexpected argument '--expect'", "Dragon")).toBe("Couldn't answer Dragon (error: unexpected argument '--expect').");
    expect(answerFailed("invalid", "Pick one of the options.", "Dragon")).toBe("Pick one of the options.");
  });
});

describe("prompts that closed on their own", () => {
  it("name each agent once, in one sentence", () => {
    expect(closedOnItsOwn(["Dragon"])).toBe("Dragon's question closed without an answer from here: it was answered in its terminal, or is no longer needed.");
    expect(closedOnItsOwn(["Dragon", "Lark"])).toBe("Dragon and Lark's questions closed without an answer from here: they were answered in their terminals, or are no longer needed.");
    expect(closedOnItsOwn(["Dragon", "Lark", "Bea"])).toBe("Dragon, Lark and Bea's questions closed without an answer from here: they were answered in their terminals, or are no longer needed.");
  });
});
