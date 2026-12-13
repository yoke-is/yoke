import { describe, expect, it } from "vitest";
import { answerFailed, promptCandidates, waitingWhy } from "./promptLogic";
import { statusLight } from "./agentLogic";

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

  it("turns the project's light red with who waits, above everything but an unreachable host", () => {
    const busy = [a("sous", "sous", "busy")];
    expect(statusLight(busy, null, { waiting: ["Concierge"], blockedTasks: 2 })).toEqual({ color: "red", why: "Concierge is waiting on you" });
    expect(statusLight(null, null, { waiting: ["Concierge"] })).toEqual({ color: "red", why: "Concierge is waiting on you" });
    expect(statusLight(busy, "imac", { waiting: ["Concierge"] })!.why).toBe("Can't reach imac");
    expect(statusLight(busy, null, { waiting: [] })!.color).toBe("green");
  });
});

describe("answer failures", () => {
  it("never claims a press that may not have happened", () => {
    expect(answerFailed("timeout", "timed out: kitchen press")).toMatch(/may have gone through/);
    expect(answerFailed("unreachable", "ssh: timed out")).toMatch(/nothing was pressed/);
    expect(answerFailed("failed", "command failed: kitchen press: expected text not found")).toMatch(/^Nothing was pressed/);
    expect(answerFailed("failed", "error: unexpected argument '--expect'")).toBe("Couldn't answer (error: unexpected argument '--expect').");
    expect(answerFailed("invalid", "Pick one of the options.")).toBe("Pick one of the options.");
  });
});
