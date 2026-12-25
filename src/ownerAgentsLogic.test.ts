import { describe, expect, it } from "vitest";
import { heardFrom, offerActions, offerLine, ownerAgentGroups, ownerAgentLine, ownerAgentMentions, readOwnerReport, removeOwnerAgentQuestion, sortedOffers, withReport, type OwnerHeard, type OwnerOffer, type SharedOwnerAgent } from "./ownerAgentsLogic";

describe("Owners' agents", () => {
  it("are grouped under each person, people by name, approved agents before waiting ones", () => {
    const groups = ownerAgentGroups([
      { member: "m2", owner: "Sam", name: "probe", runtime: "codex", waiting: true },
      { member: "m1", owner: "Kim", name: "scout", runtime: "gemini" },
      { member: "m2", owner: "Sam", name: "zed", runtime: "claude" },
      { member: "m3", owner: " ", name: "nova", runtime: "grok" },
    ]);
    expect(groups.map((g) => [g.name, g.agents.map((a) => a.name)])).toEqual([
      ["Kim", ["scout"]],
      ["Sam", ["zed", "probe"]],
      ["Someone who joined", ["nova"]],
    ]);
  });

  it("never say an agent is working or idle, and say which wait for the owner's Approve", () => {
    expect(ownerAgentLine({ member: "m1", owner: "Sam", name: "scout", runtime: "gemini" })).toBe("No word from Sam's Mac yet");
    expect(ownerAgentLine({ member: "m1", owner: "Sam", name: "probe", runtime: "codex", waiting: true })).toBe("Waiting for your Approve in Share");
  });

  describe("with their person's word on them", () => {
    const scout: SharedOwnerAgent = { member: "m1", owner: "Sam", name: "scout", runtime: "claude" };
    const at = 1_000_000;
    const heard = (state: "running" | "ended", member = "m1", name = "Scout"): OwnerHeard[] => [{ member, agents: [{ name, state, at }] }];

    it("say it runs or ended on their Mac while the word is under two minutes old", () => {
      expect(ownerAgentLine(scout, heard("running"), at)).toBe("Running on Sam's Mac");
      expect(ownerAgentLine(scout, heard("ended"), at + 119_999)).toBe("Ended on Sam's Mac");
    });

    it("say there's been no word once two minutes pass, counting the minutes", () => {
      expect(ownerAgentLine(scout, heard("running"), at + 120_000)).toBe("No word from Sam's Mac for 2 min");
      expect(ownerAgentLine(scout, heard("running"), at + 3 * 60_000 + 59_000)).toBe("No word from Sam's Mac for 3 min");
      expect(ownerAgentLine({ ...scout, owner: " " }, heard("ended"), at + 60 * 60_000)).toBe("No word from Someone who joined's Mac for 60 min");
    });

    it("take only their own person's word about it", () => {
      expect(ownerAgentLine(scout, heard("running", "m2"), at)).toBe("No word from Sam's Mac yet");
      expect(ownerAgentLine(scout, heard("running", "m1", "wren"), at)).toBe("No word from Sam's Mac yet");
      expect(ownerAgentLine({ ...scout, waiting: true }, heard("running"), at)).toBe("Waiting for your Approve in Share");
    });
  });

  it("ask before Remove, saying only the person who offered the agent can bring it back", () => {
    expect(removeOwnerAgentQuestion({ member: "m2", owner: "Sam Ortiz", name: "finch", runtime: "claude" }, "Garden")).toEqual({
      title: "Remove finch from Garden?",
      detail: "finch runs on Sam Ortiz's Mac. Only Sam Ortiz can bring it back to this project. You can't add it again yourself.",
      yes: "Remove",
    });
    expect(removeOwnerAgentQuestion({ member: "m3", owner: " ", name: "nova", runtime: "grok" }, "Garden").detail).toBe(
      "nova runs on the Mac of the person who offered it. Only they can bring it back to this project. You can't add it again yourself.",
    );
  });
});

describe("An Owner's report on their agents, as the browser takes it", () => {
  const listed: SharedOwnerAgent[] = [
    { member: "m1", owner: "Sam", name: "scout", runtime: "claude" },
    { member: "m2", owner: "Kim", name: "wren", runtime: "codex" },
  ];

  it("reads only a whole report of names and states", () => {
    expect(readOwnerReport({ v: 1, agents: [{ name: "scout", state: "running" }, { name: "zed", state: "ended" }] })).toEqual([
      { name: "scout", state: "running" },
      { name: "zed", state: "ended" },
    ]);
    for (const bad of [null, {}, { v: 2, agents: [] }, { v: 1, agents: [{ name: "scout", state: "working" }] }, { v: 1, agents: [{ name: 3, state: "running" }] }, { v: 1, agents: Array.from({ length: 65 }, (_, i) => ({ name: `a${i}`, state: "running" })) }]) {
      expect(readOwnerReport(bad)).toBeNull();
    }
  });

  it("counts a report only for the agents the host lists under the member who sent it", () => {
    const words = new Map([
      ["m1", [{ name: "Scout", state: "running" as const, at: 5 }, { name: "ghost", state: "running" as const, at: 5 }]],
      ["m2", [{ name: "scout", state: "ended" as const, at: 6 }]],
      ["m3", [{ name: "wren", state: "running" as const, at: 7 }]],
    ]);
    expect(heardFrom(words, listed)).toEqual([{ member: "m1", agents: [{ name: "Scout", state: "running", at: 5 }] }]);
  });

  it("keeps what one of a person's Macs said when another of theirs speaks of other agents", () => {
    const both: SharedOwnerAgent[] = [...listed, { member: "m1", owner: "Sam", name: "owl", runtime: "claude" }];
    const one = withReport([], "m1", [{ name: "scout", state: "running" }, { name: "ghost", state: "running" }], 1, both);
    const two = withReport(one, "m1", [{ name: "owl", state: "running" }], 2, both);
    expect(two).toEqual([{ name: "scout", state: "running", at: 1 }, { name: "owl", state: "running", at: 2 }]);
    expect(withReport(two, "m1", [{ name: "Scout", state: "ended" }], 3, both)).toEqual([{ name: "owl", state: "running", at: 2 }, { name: "Scout", state: "ended", at: 3 }]);
  });
});

describe("This Mac's own offered agents", () => {
  const o = (name: string, state: OwnerOffer["state"], error?: string, withdraw?: boolean): OwnerOffer => ({ name, runtime: "claude", state, error, withdraw });

  it("list those in the project or on their way first, each by name", () => {
    expect(sortedOffers([o("zed", "withdrawn"), o("probe", "approved"), o("ada", "declined"), o("scout", "waiting")]).map((x) => x.name)).toEqual(["probe", "scout", "ada", "zed"]);
    // Still in the project: one whose Withdraw waits for the host, or that the host refused.
    expect(sortedOffers([o("bee", "removed"), o("cat", "withdrawing"), o("ant", "refused", "No", false), o("dog", "refused", "No", true)]).map((x) => x.name)).toEqual(["cat", "dog", "ant", "bee"]);
  });

  it("say where each stands, never that it is working or idle", () => {
    expect([o("a", "asking"), o("a", "waiting"), o("a", "approved"), o("a", "declined"), o("a", "withdrawing"), o("a", "withdrawn"), o("a", "removed")].map(offerLine)).toEqual([
      "Offering it to the owner…",
      "Waiting for the owner's Approve",
      "In this project. Yoke can't see what it's doing yet.",
      "The owner declined it",
      "Withdrawing it: waiting for the owner's Yoke to take it out",
      "You withdrew it from this project",
      "The owner removed it from this project",
    ]);
    expect(offerLine(o("a", "refused", "The owner's Yoke is stopped; offer the agent again after Resume."))).toBe("The owner's Yoke is stopped; offer the agent again after Resume.");
    expect(offerLine(o("a", "refused"))).toBe("The owner's Yoke didn't take it");
  });

  it("offer Withdraw while it's in or on its way, and Offer again once it's out", () => {
    const acts = (s: OwnerOffer["state"]) => offerActions(o("a", s));
    expect(acts("waiting")).toEqual({ add: false, withdraw: true, offerAgain: false });
    expect(acts("approved")).toEqual({ add: false, withdraw: true, offerAgain: false });
    expect(acts("asking")).toEqual({ add: false, withdraw: true, offerAgain: false });
    expect(acts("declined")).toEqual({ add: false, withdraw: false, offerAgain: true });
    expect(acts("withdrawn")).toEqual({ add: false, withdraw: false, offerAgain: true });
    expect(acts("refused")).toEqual({ add: false, withdraw: true, offerAgain: true });
    // Nothing to press while a Withdraw waits for the host; once it refused one, Withdraw tries again.
    expect(acts("withdrawing")).toEqual({ add: false, withdraw: false, offerAgain: false });
    expect(offerActions(o("a", "refused", "Withdraw didn't go through: try again", true))).toEqual({ add: false, withdraw: true, offerAgain: false });
    // The host's Remove leaves Offer again.
    expect(acts("removed")).toEqual({ add: false, withdraw: false, offerAgain: true });
  });
});

describe("An Owner's agent's @name", () => {
  const a = (name: string, owner: string, waiting?: boolean) => ({ member: `m-${owner}`, owner, name, runtime: "codex", waiting });
  const handles = (list: ReturnType<typeof a>[], taken: string[] = []) => ownerAgentMentions(list, taken).map((m) => m.handle);

  it("is its own name, said with whose it is", () => {
    expect(ownerAgentMentions([a("finch", "Dana Ruiz")], []).map((m) => [m.handle, m.label, m.owned.member])).toEqual([["finch", "finch (Dana Ruiz's agent)", "m-Dana Ruiz"]]);
  });

  it("never takes a name the project's agents, people or another Owner's agent has", () => {
    expect(handles([a("AD", "Dana Ruiz")], ["ad"])).toEqual(["AD-dana"]);
    expect(handles([a("finch", "Dana Ruiz"), a("Finch", "Zoë Li")])).toEqual(["finch", "Finch-zoë"]);
    expect(handles([a("finch", "Dana"), a("finch", "Dana Li"), a("finch", "Dana Wu")])).toEqual(["finch", "finch-dana"]);
    expect(handles([a("finch", " ")], ["finch"])).toEqual([]);
  });

  it("is given to none that still waits for Approve", () => {
    expect(handles([a("finch", "Dana", true)])).toEqual([]);
  });
});

describe("An agent of this person's that only the host's list names", () => {
  it("offers Add, and says it takes no messages until then", () => {
    const o: OwnerOffer = { name: "kestrel", runtime: "claude", state: "approved", chosen: false };
    expect(offerLine(o)).toBe("In this project, but it can't take messages until you add it from this Mac.");
    expect(offerActions(o)).toEqual({ add: true, withdraw: true, offerAgain: false });
    expect(offerActions({ ...o, state: "withdrawn" })).toEqual({ add: false, withdraw: false, offerAgain: true });
    expect(offerActions({ ...o, chosen: true })).toEqual({ add: false, withdraw: true, offerAgain: false });
    // An older Yoke doesn't say whether it was added.
    expect(offerActions({ ...o, chosen: undefined }).add).toBe(false);
  });
});
