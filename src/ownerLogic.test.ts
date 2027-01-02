import { describe, expect, it } from "vitest";
import { type AgentOwner, ownerGroups, ownerLine, ownerTitle, rowOwnerLine, withViewerFirst, workerLine, workersOf } from "./ownerLogic";

describe("owner line", () => {
  it("names the signed-in owner, and marks a name taken from this Mac", () => {
    expect(ownerLine({ name: "DROdio", this_mac: false })).toBe("DROdio's agent");
    expect(ownerLine({ name: " Dan Rodio ", this_mac: true })).toBe("Dan Rodio's agent · this Mac");
  });

  it("shows nothing until an owner is known", () => {
    expect(ownerLine(undefined)).toBeNull();
    expect(ownerLine(null)).toBeNull();
    expect(ownerLine({ name: "  ", this_mac: false })).toBeNull();
  });

  it("says in the tooltip where the name came from", () => {
    expect(ownerTitle({ name: "DROdio", this_mac: false })).toBe("DROdio's agent, named from their Yoke sign-in");
    expect(ownerTitle({ name: "Dan Rodio", this_mac: true })).toMatch(/this Mac's account/);
  });
});

describe("row owner line", () => {
  it("keeps a Mac-account owner visible when a signed-in viewer's identity cannot be matched", () => {
    expect(rowOwnerLine({ name: "Dan Rodio", this_mac: true }, "local", { user_id: "user_signed_in", name: "Dan Rodio" })).toBe("Dan Rodio's agent · this Mac");
    // Once they said it is theirs, their row needs no owner line.
    expect(rowOwnerLine({ name: "Dan Rodio", this_mac: true, same_as: "user_signed_in" }, "local", { user_id: "user_signed_in", name: "Dan Rodio" })).toBeNull();
  });
});

describe("who works on a bead", () => {
  const agents = [
    { name: "app", bead: "y-1", owner: { name: "DROdio", this_mac: false } },
    { name: "mock", bead: "y-1", owner: null },
    { name: "rev", bead: null, owner: { name: "DROdio", this_mac: false } },
    { name: "ops", bead: "y-2", owner: { name: "Bo", this_mac: true } },
  ];
  const workers = workersOf(agents, (a) => a.name.toUpperCase(), (a) => a.bead);

  it("maps each bead to the agents on it, by their shown names", () => {
    expect([...workers.keys()]).toEqual(["y-1", "y-2"]);
    expect(workers.get("y-1")!.map((w) => w.agent)).toEqual(["APP", "MOCK"]);
  });

  it("says whose agent each one is, and names an agent alone while its owner is unknown", () => {
    expect(workerLine(workers.get("y-1")!)).toBe("APP · DROdio's agent, MOCK");
    expect(workerLine(workers.get("y-2")!)).toBe("OPS · Bo's agent · this Mac");
  });
});

describe("agents grouped by person", () => {
  const dro = { name: "DROdio", user_id: "user_dro", this_mac: false };
  const mark = { name: "Mark Ku", user_id: "user_mark", this_mac: false };
  const a = (name: string, owner: AgentOwner | null, role = "eng") => ({ name, role, owner });
  const names = (gs: ReturnType<typeof ownerGroups<ReturnType<typeof a>>>) =>
    gs.map((g) => [g.owner?.name ?? null, g.agents.map((x) => x.name)]);

  const me = (user_id: string, name: string) => ({ user_id, name });

  it("makes one group of agents that all belong to one person", () => {
    expect(ownerGroups([a("sous", dro, "sous"), a("app", dro)], null)).toEqual([
      { key: "id:user_dro", owner: dro, you: false, agents: [a("sous", dro, "sous"), a("app", dro)] },
    ]);
    expect(ownerGroups([], null)).toEqual([]);
  });

  it("gives each person a header, the lead's owner first, keeping each group's order", () => {
    const list = [a("sous", dro, "sous"), a("m1", mark), a("app", dro), a("m2", mark)];
    expect(names(ownerGroups(list, null))).toEqual([["DROdio", ["sous", "app"]], ["Mark Ku", ["m1", "m2"]]]);
  });

  it("puts the viewer's own agents first, so a guest finds theirs at the top", () => {
    const list = [a("sous", dro, "sous"), a("app", dro), a("m1", mark)];
    expect(names(ownerGroups(list, me("user_mark", "Mark Ku")))).toEqual([["Mark Ku", ["m1"]], ["DROdio", ["sous", "app"]]]);
  });

  it("orders the rest by name, and agents whose owner is unknown last", () => {
    const zed = { name: "Zed", this_mac: false };
    const list = [a("x", null), a("z", zed), a("m", mark), a("d", dro)];
    expect(names(ownerGroups(list, me("user_other", "Other")))).toEqual([["DROdio", ["d"]], ["Mark Ku", ["m"]], ["Zed", ["z"]], [null, ["x"]]]);
  });

  it("puts this Mac's agents first on the host, signed in or not, but not on a guest's view", () => {
    const bo = { name: "Bo", this_mac: true };
    const list = [a("sous", dro, "sous"), a("r", bo)];
    expect(names(ownerGroups(list, null))).toEqual([["Bo", ["r"]], ["DROdio", ["sous"]]]);
    expect(names(ownerGroups(list, null, true))).toEqual([["DROdio", ["sous"]], ["Bo", ["r"]]]);
    expect(names(ownerGroups(list, me("user_other", "Other")))).toEqual([["Bo", ["r"]], ["DROdio", ["sous"]]]);
  });

  it("keeps the viewer one person on their own Mac after they sign in to another account", () => {
    const before = { name: "drodio@example.com", user_id: "user_old", this_mac: false, same_as: "user_new" };
    const now = { name: "drodio@example.com", user_id: "user_new", this_mac: false };
    const list = [a("sous", now, "sous"), a("app", before), a("m1", mark)];
    const groups = ownerGroups(list, me("user_new", "DROdio"));
    expect(groups.map((g) => [g.you, g.agents.map((x) => x.name)])).toEqual([[true, ["sous", "app"]], [false, ["m1"]]]);
    // An open row names no owner for their own agent.
    expect(rowOwnerLine(before, "local", me("user_new", "DROdio"))).toBeNull();
    // Neither the viewer's shown name nor their email makes another account theirs.
    const emailed = { user_id: "user_new", name: "DROdio", email: "drodio@example.com" };
    const unproven = { ...before, same_as: undefined }, named = { name: "DROdio", user_id: "user_x", this_mac: false };
    expect(ownerGroups([a("sous", now, "sous"), a("x", unproven), a("y", named)], emailed).map((g) => g.you)).toEqual([true, false, false]);
    // Proven for whoever was signed in then, not for the next person to sign in.
    expect(ownerGroups(list, me("user_next", "DROdio")).some((g) => g.you)).toBe(false);
    // In someone else's project only the account says.
    expect(ownerGroups(list, me("user_new", "DROdio"), true)).toHaveLength(3);
  });

  it("makes the viewer's sign-in and this Mac's account one person, named by the sign-in", () => {
    const mac = { name: "DROdio", this_mac: true };
    const email = { name: "drodio@gmail.com", user_id: "user_dro", this_mac: false };
    const list = [a("sous", mac, "sous"), a("hazel", email), a("maple", dro), a("m1", mark)];
    const groups = ownerGroups(list, me("user_dro", "DROdio"));
    expect(names(groups)).toEqual([["drodio@gmail.com", ["sous", "hazel", "maple"]], ["Mark Ku", ["m1"]]]);
    expect(groups.map((g) => g.you)).toEqual([true, false]);
    // A guest can't tell the host's Mac account from a person, so there they stay apart.
    expect(ownerGroups(list, me("user_dro", "DROdio"), true)).toHaveLength(3);
  });

  it("takes agents added while nobody was signed in out of the viewer's group once an answer says they aren't theirs", () => {
    const mac = { name: "DROdio", this_mac: true };
    const split = (owner: AgentOwner, viewer: ReturnType<typeof me> | null) =>
      ownerGroups([a("sous", dro, "sous"), a("fern", owner)], viewer).map((g) => [g.you, g.agents.map((x) => x.name)]);
    const together = [[true, ["sous", "fern"]]];
    // Until they answer, and after a yes, they stay with the viewer's own.
    expect(split({ ...mac, ask: "user_dro", ask_as: "this-mac:5-5" }, me("user_dro", "DROdio"))).toEqual(together);
    expect(split({ ...mac, same_as: "user_dro" }, me("user_dro", "DROdio"))).toEqual(together);
    const refused = { ...mac, not_mine: "user_dro" };
    expect(split(refused, me("user_dro", "DROdio"))).toEqual([[true, ["sous"]], [false, ["fern"]]]);
    // The answer is about that person only, not the next one to sign in, nor nobody.
    expect(split(refused, me("user_next", "Next"))).toEqual([[true, ["fern"]], [false, ["sous"]]]);
    expect(split(refused, null)).toEqual([[true, ["fern"]], [false, ["sous"]]]);
  });

  it("keeps two people who share a name apart by their sign-in", () => {
    const other = { name: "DROdio", user_id: "user_other", this_mac: false };
    expect(ownerGroups([a("a", dro), a("b", other)], null)).toHaveLength(2);
  });

  it("gives a known viewer their own group first while only another person's agents are here", () => {
    const list = [a("sous", dro, "sous"), a("app", dro)];
    const you = { key: "you", owner: null, you: true, agents: [] };
    expect(withViewerFirst(ownerGroups(list, me("user_erica", "Viewer")), true)).toEqual([you, ...ownerGroups(list, me("user_erica", "Viewer"))]);
    // Not for a viewer nobody knows, once the viewer's own are listed, or when no owner is known.
    expect(withViewerFirst(ownerGroups(list, null), false)).toEqual(ownerGroups(list, null));
    expect(withViewerFirst(ownerGroups(list, me("user_dro", "DROdio")), true)).toEqual(ownerGroups(list, me("user_dro", "DROdio")));
    expect(withViewerFirst(ownerGroups([a("x", null)], me("user_erica", "Viewer")), true)).toHaveLength(1);
    expect(withViewerFirst(ownerGroups([], me("user_erica", "Viewer")), true)).toEqual([]);
  });

  it("treats a blank owner name as unknown", () => {
    expect(names(ownerGroups([a("a", dro), a("b", { name: " ", this_mac: false })], null))).toEqual([["DROdio", ["a"]], [null, ["b"]]]);
  });
});
