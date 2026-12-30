import { describe, expect, it } from "vitest";
import { domainHelp, joinedLabel, removeQuestion, removedNote, typedDomain } from "./domainShareLogic";

describe("domain sharing words", () => {
  it("reads a typed domain the way the relay stores an ordinary one", () => {
    expect(typedDomain(" IBM.com ")).toBe("ibm.com");
    expect(typedDomain("@ibm.com.")).toBe("ibm.com");
    expect(typedDomain("   ")).toBe("");
  });

  it("asks before removing, counting the people who go with it", () => {
    expect(removeQuestion({ domain: "ibm.com", joined: 4 })).toBe("Remove ibm.com and the 4 people who joined through it?");
    expect(removeQuestion({ domain: "ibm.com", joined: 1 })).toBe("Remove ibm.com and the 1 person who joined through it?");
    expect(removeQuestion({ domain: "ibm.com", joined: 0 })).toBe("Remove ibm.com? No one has joined through it yet.");
  });

  it("says what a removal did", () => {
    expect(removedNote("ibm.com", 4)).toBe("Removed ibm.com and the 4 people who joined through it.");
    expect(removedNote("ibm.com", 1)).toBe("Removed ibm.com and the 1 person who joined through it.");
    expect(removedNote("ibm.com", 0)).toBe("Removed ibm.com.");
  });

  it("counts who joined", () => {
    expect(joinedLabel(0)).toBe("No one joined yet");
    expect(joinedLabel(1)).toBe("1 joined");
    expect(joinedLabel(12)).toBe("12 joined");
  });

  it("promises a verified mailbox at the domain, not current staff", () => {
    expect(domainHelp("IBM.com")).toBe("Anyone who can sign in with a verified ibm.com email joins at the role you pick, without your Admit.");
    expect(domainHelp("")).toBe("Anyone who can sign in with a verified email at the domain joins at the role you pick, without your Admit.");
    expect(domainHelp("ibm")).toBe("Anyone who can sign in with a verified email at the domain joins at the role you pick, without your Admit.");
  });
});
