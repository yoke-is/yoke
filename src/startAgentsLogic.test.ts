import { expect, it } from "vitest";
import refusals from "../test-fixtures/start-agents-refusals.json";
import { FIX_LABELS, startProblem, type Pressed } from "./startAgentsLogic";

const KITCHEN = "ERR_KITCHEN run kitchen open --resume";
const refused = (code: string): Pressed => ({ state: "refused", code, text: KITCHEN });

/** Every code a start can be refused with: what a person reads on this Mac, and the main button. */
const SAYS: Record<string, [string, string | null]> = {
  disk_full: ["The disk on this Mac is almost full, so these agents couldn't save their work. Free up at least 1 GB, then try again.", "Free up space"],
  stopped: ["These agents are on hold, so they can't start. Whoever put them on hold has to lift it first.", null],
  suspended: ["Something else paused these agents while they were starting. Try again when you want them back.", null],
  closed: ["These agents were closed for good, so there are none left to start.", null],
  nothing_saved: ["This project has no saved Concierge to bring back.", null],
  folder_missing: ["The project's folder can't be opened on this Mac. If it's on a disk that isn't connected, connect it, then try again.", null],
  runtime_missing: ["Claude Code isn't installed on this Mac. Install it, then try again.", "Install Claude Code"],
  conversation_missing: ["The Concierge's saved conversation can't be found. If it's on a disk that isn't connected, connect it, then try again.", null],
  conversation_unreadable: ["The Concierge's saved conversation can't be read. Check that its disk is connected and that you can open its files, then try again.", null],
  not_signed_in: ["The Claude account these agents use is signed out on this Mac. Sign in, then try again. If they use an account you added to Yoke, sign in from Settings → Accounts.", "Sign in to Claude"],
  binding_mismatch: ["Claude is signed in to a different account on this Mac than the one these agents used. Sign in to that one, then try again. If they use an account you added to Yoke, sign in from Settings → Accounts.", "Sign in to Claude"],
  binding_unknown: ["Yoke cannot confirm the account or finish a change for this saved conversation, so it did not guess. File a ticket from Help to finish recovery safely.", null],
  version_unsupported: ["These agents use a newer version of the software that runs them, and Yoke can't work with that version on this Mac yet. File a ticket for help.", null],
  supervisor_older: ["These agents are still running, on an older version of the software than this Mac has now. Restarting this Mac ends every agent running on it, in any project, and Yoke can't show whether these have finished what they're doing. When you're ready, restart this Mac, then start them again from Yoke.", null],
  survivor_unknown: ["One of these agents is still running, and Yoke can't tell which. Starting them now could run it twice.", null],
  start_timed_out: ["The Concierge didn't come back within a minute, so Yoke undid the start. Try again.", null],
  still_exiting: ["These agents are still closing. Wait a minute, then try again.", null],
  lead_blocked: ["The Concierge is back and waiting for attention. Answer its prompt in Agents, then try again to hand out waiting work.", null],
  lead_paused: ["The Concierge is back but paused. Resolve its pause in Agents, then try again to hand out waiting work.", null],
  lead_not_ready: ["The Concierge has not confirmed it can take work. Its saved conversation is kept. Try again when it is ready.", null],
};

it("has words of its own for every code, and a button where the cause has a fix", () => {
  expect(Object.keys(SAYS)).toEqual(refusals);
  for (const [code, [says, button]] of Object.entries(SAYS)) {
    const problem = startProblem(refused(code), null)!;
    expect([code, problem.says, problem.fix && FIX_LABELS[problem.fix], problem.details]).toEqual([code, says, button, KITCHEN]);
  }
  expect(new Set(Object.values(SAYS).map(([says]) => says)).size).toBe(refusals.length);
});

it("names the other Mac, and offers no button that would act on this one", () => {
  for (const code of refusals) {
    const problem = startProblem(refused(code), "imac")!;
    expect([code, problem.fix, /this Mac|Settings →/.test(problem.says)]).toEqual([code, null, false]);
  }
  expect(startProblem(refused("not_signed_in"), "imac")!.says).toBe("The Claude account these agents use is signed out on imac. Sign in, then try again.");
});

it("goes by the code, never by Kitchen's words", () => {
  const says = (text: string) => startProblem({ state: "refused", code: "folder_missing", text }, null)!;
  expect(says("signed out, disk full").says).toBe(says("").says);
  for (const code of ["made_up", "constructor"]) expect(startProblem(refused(code), null)).toEqual({ says: "Yoke couldn't start these agents. They are saved as they were.", fix: null, details: KITCHEN });
});

it("says how every other press ended, with the reason only under Details", () => {
  const ended = (r: object) => startProblem(r as Pressed, null);
  expect(ended({ state: "up", attempt: "a1" })).toBeNull();
  for (const state of ["mismatch", "unreachable", "unknown", "failed"]) {
    expect(ended({ state, problem: KITCHEN })!.details).toBe(KITCHEN);
    expect(ended({ state, problem: KITCHEN })!.says).not.toContain("kitchen");
  }
  expect(ended({ state: "busy", attempt: null })!.says).toBe("These agents are already being started from somewhere else. Give it a minute.");
  expect(ended({ state: "stopped" })!.says).toBe("Everything is stopped. Resume first.");
  expect(ended({ state: "unsupported" })!.says).toBe("Kitchen on their Mac is too old to restart them safely from here. File a ticket for help bringing them back.");
});


it("names a checked-in lead's prompt or pause without calling it busy", () => {
  for (const code of ["lead_blocked", "lead_paused"]) {
    const problem = startProblem(refused(code), null)!;
    expect(problem.says).toMatch(/prompt|pause/);
    expect(problem.says).toContain("waiting work");
    expect(problem.says).not.toMatch(/someone else|starting/);
  }
});
