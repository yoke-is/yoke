import { expect, it } from "vitest";
import { invitationWords, requestLine } from "./serverProjectLogic";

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
  expect(invitationWords({ project: "p", name: "Garden", role: "owner", host: "Hana" })).toBe("Hana invited you to Garden as an Owner.");
  expect(invitationWords({ project: "p", name: null, role: "viewer", host: "" })).toBe("Someone invited you to a project as a Viewer.");
  expect(invitationWords({ project: "p", name: "Garden", role: "owner", host: "Hana", domain: "ibm.com" })).toBe("Hana opened Garden to everyone at ibm.com. Join as an Owner.");
  expect(invitationWords({ project: "p", name: "Garden", role: "lead", host: "Hana", domain: "ibm.com" })).toBe("Hana opened Garden to everyone at ibm.com. Join as a Team lead.");
});
