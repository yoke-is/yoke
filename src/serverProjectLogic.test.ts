import { expect, it } from "vitest";
import { invitationWords, leaseLines, leaseMark, requestLine, uncountedWords, type TaskLease } from "./serverProjectLogic";

it("never calls a request done that may not have run", () => {
  expect(requestLine(undefined, "Ash", false)).toBe("Waiting for Ash's Mac to take it");
  expect(requestLine({ state: "taken" }, "Ash", false)).toBe("Ash has it");
  for (const reason of ["time", "stopped", "removed"]) expect(requestLine({ state: "expired", reason }, "Ash", false)).toMatch(/^Never ran/);
  expect(requestLine({ state: "unconfirmed" }, "Ash", true)).toMatch(/nobody can say whether it ran/);
  expect(requestLine({ state: "unconfirmed", reason: "removed" }, "Ash", true)).toMatch(/owner left/);
  expect(requestLine({ state: "unconfirmed", reason: "time" }, "Ash", true)).toBe("Ash's Mac took it and never said it finished, so nobody can say whether it ran");
  // Its reply under it says it is done.
  expect(requestLine({ state: "done" }, "Ash", true)).toBeNull();
});

it("names who invited the person, to what, and as what", () => {
  expect(invitationWords({ project: "p", name: "Garden", role: "owner", host: "Hana" })).toBe("Hana invited you to Garden as an Admin.");
  expect(invitationWords({ project: "p", name: null, role: "viewer", host: "" })).toBe("Someone invited you to a project as a Viewer.");
  expect(invitationWords({ project: "p", name: "Garden", role: "owner", host: "Hana", domain: "ibm.com" })).toBe("Hana opened Garden to everyone at ibm.com. Join as an Admin.");
  expect(invitationWords({ project: "p", name: "Garden", role: "lead", host: "Hana", domain: "ibm.com" })).toBe("Hana opened Garden to everyone at ibm.com. Join as a Team lead.");
});

it("says what to do about an invite to an address that can't use one, never that one waits", () => {
  expect(uncountedWords([])).toBeNull();
  expect(uncountedWords(["sam@acme.example"])).toBe("Invites sent to sam@acme.example can't be used with this sign-in. If someone invited you there, ask them for a secret link.");
  expect(uncountedWords(["sam@acme.example", "s@home.example"])).toBe("Invites sent to sam@acme.example or s@home.example can't be used with this sign-in. If someone invited you there, ask them for a secret link.");
});

const taken = (over: Partial<TaskLease> = {}): TaskLease => ({ agent: "web", owner: "Ana", mine: false, state: "leased", outcome: null, stop: false, allow: false, allowers: ["Ana", "Ben"], ...over });
const said = (over: Partial<TaskLease>, closed = false) => [leaseMark(taken(over), closed, 3_600_000), ...leaseLines(taken(over), closed, 3_600_000)];
const from = { at: 0, from: { agent: "app", owner: "Ben", mine: true } };

it("says who took a task over, from whom and when", () => {
  expect(said({})).toEqual([null, "web on Ana's Mac has this task."]);
  expect(said({ takeover: from })).toEqual(Array(2).fill("web on Ana's Mac took this over from app on your Mac 1 h ago."));
  expect(said({ state: "board" })).toEqual([null, "Ana's Mac stopped answering, so any Mac here may take this over. web may still be working there."]);
  expect(said({ state: "board", mine: true })[1]).toMatch(/^Your Mac stopped answering/);
  // Put back by a person: nobody has it.
  expect(said({ state: "board", outcome: "cancelled" })).toEqual([null]);
});

it("never calls a task stopped before its Mac says so, and says each way a Stop can end", () => {
  const waiting = said({ state: "stopping", takeover: from });
  expect(waiting[0]).toBe("Not stopped yet");
  expect(waiting[1]).toMatch(/took this over/);
  expect(waiting[2]).toBe("Not stopped yet: Ana's Mac hasn't answered, and web may still be working.");
  const again = "No agent can take it until Ana or Ben allows it again.";
  expect(said({ state: "stopped", outcome: "cancelled" })).toEqual(["Stopped", "Stopped: web is no longer working on this.", again]);
  expect(said({ state: "stopped", outcome: "already_finished" })).toEqual(["Stopped", "Stopped: web had already ended when the Stop reached Ana's Mac.", again]);
  expect(said({ state: "stopped", outcome: "not_found" })).toEqual(["Stopped", "Stopped: Ana's Mac found nothing of web's running on this.", again]);
  expect(said({ state: "stopped", outcome: "unconfirmed" })).toEqual(["Stop unconfirmed", "Stop unconfirmed: nobody can say whether web's work on this ended.", again]);
  expect(said({ state: "stopped", outcome: "cancelled", allow: true })[2]).toBe("No agent can take it until you allow it again.");
  expect(said({ state: "done", outcome: "already_finished" }, true)).toEqual([null, "The Stop came too late: web had already finished."]);
});

it("says nothing of a stopped task someone closed, but still that an agent may be working on one", () => {
  expect(said({ state: "stopped", outcome: "cancelled" }, true)).toEqual([null]);
  expect(said({ state: "board" }, true)).toEqual([null]);
  expect(said({ state: "stopping" }, true)[1]).toMatch(/^Not stopped yet/);
  expect(said({}, true)[1]).toBe("web on Ana's Mac has this task.");
});
