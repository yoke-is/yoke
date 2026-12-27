import otherMacs from "../test-fixtures/other-macs.json";
import { describe, expect, it } from "vitest";
import { kitchenWorded } from "./kitchenWords";
import { 
  refusedWhilePreparing,
  agentRow,
  beadsLabel,
  problemDetail,
  isUnreachable,
  isRemoteAgent,
  hostedOn, kitchenLabel,
  projectLabel,
  orderAgents,
  toUiError,
  validateNewProject,
  type AgentState,
  type Project,
} from "./logic";
import { enterFailed } from "./agentLogic";
import { answerFailed, pressedTooLate } from "./promptLogic";

const form = { name: "P", folder: "/p", host: "local", kitchen: "k" };

describe("validateNewProject", () => {
  it("accepts a complete local project", () => {
    expect(validateNewProject(form)).toEqual([]);
  });
  it("needs only a name for a local project, never a folder or a kitchen: each gets its own", () => {
    expect(validateNewProject({ name: " ", folder: "", host: "local", kitchen: "" })).toEqual(["Give the project a name."]);
    expect(validateNewProject({ name: "Game", folder: " ", host: "local", kitchen: "" })).toEqual([]);
    expect(validateNewProject({ ...form, kitchen: "" })).toEqual([]);
  });
  it("requires an explicit remote folder so a project cannot share an arbitrary swarm", () => {
    expect(validateNewProject({ name: "R", folder: "", host: "imac", kitchen: "" })).toEqual(["Pick the project's folder."]);
  });
  it("rejects relative folders and hosts with spaces", () => {
    expect(validateNewProject({ ...form, folder: "rel/p" })).toEqual(["The folder must be an absolute path."]);
    expect(validateNewProject({ ...form, host: "my mac" })).toEqual(["A Mac's address has no spaces."]);
  });
});

describe("isRemoteAgent", () => {
  const p = (host: string, folder: string, remote_agent?: boolean): Project => ({ id: "1", name: "x", folder, kitchen: { host, name: "k" }, remote_agent });
  it("is a remote project whose folder is a Plow agent's home, unless the human chose", () => {
    expect(isRemoteAgent(p("imac", "/Users/drodio/Plow/agents/arcanist-pool-house-imac"))).toBe(true);
    expect(isRemoteAgent(p("imac", "/Users/me/code/site"))).toBe(false);
    expect(isRemoteAgent(p("imac", ""))).toBe(false);
    expect(isRemoteAgent(p("local", "/Users/drodio/Plow/agents/yoke"))).toBe(false);
    expect(isRemoteAgent(p("imac", "/Users/me/code/site", true))).toBe(true);
    expect(isRemoteAgent(p("imac", "/Users/drodio/Plow/agents/ph", false))).toBe(false);
    expect(isRemoteAgent(p("local", "/x", true))).toBe(false);
  });
});

describe("kitchenLabel", () => {
  const p = (host: string, name: string): Project => ({ id: "1", name: "x", folder: "/x", kitchen: { host, name } });
  it("names the host", () => {
    expect(kitchenLabel(p("local", "yoke"))).toBe("yoke on this Mac");
    expect(kitchenLabel(p("imac", "ap"))).toBe("ap on imac");
    expect(kitchenLabel(p("imac", ""))).toBe("finding swarm on imac");
  });
});

describe("hostedOn", () => {
  const p = (host: string): Project => ({ id: "1", name: "x", folder: "/x", kitchen: { host, name: "x" } });
  it("names this Mac, another Mac, or the server", () => {
    expect(hostedOn(p("local"))).toBe("Hosted on this Mac");
    expect(hostedOn(p("imac"))).toBe("Hosted on imac");
    expect(hostedOn(p("local"), "yoke.is")).toBe("Hosted on yoke.is");
  });
});

describe("projectLabel", () => {
  const p = (id: string, name: string, host: string, kitchen: string): Project => ({ id, name, folder: "/x", kitchen: { host, name: kitchen } });
  it("adds where its swarm runs only when another project has the same name", () => {
    const desk = p("1", "Yoke", "local", "yoke"), site = p("2", "Yoke", "imac", "yoke-site"), other = p("3", "Notes", "local", "notes");
    expect(projectLabel(desk, [desk, site, other])).toBe("Yoke · yoke on this Mac");
    expect(projectLabel(site, [desk, site, other])).toBe("Yoke · yoke-site on imac");
    expect(projectLabel(other, [desk, site, other])).toBe("Notes");
    expect(projectLabel(desk, [desk, other])).toBe("Yoke");
  });
});

describe("agents", () => {
  const a = (name: string, role: string, state: string, active: string | null = null): AgentState => ({ name, role, state, active });
  it("puts the sous first, then busy agents", () => {
    const order = orderAgents([a("zed", "eng", "idle"), a("bee", "eng", "busy", "t1"), a("sous", "sous", "idle"), a("amy", "eng", "idle")]);
    expect(order.map((x) => x.name)).toEqual(["sous", "bee", "amy", "zed"]);
  });
  it("puts the researchers right after the sous, in their numbers' order, busy or not", () => {
    const order = orderAgents([a("bee", "eng", "busy", "t1"), a("researcher-10", "researcher", "idle"), a("researcher-2", "researcher", "busy", "t2"), a("sous", "sous", "idle"), a("amy", "eng", "idle")]);
    expect(order.map((x) => x.name)).toEqual(["sous", "researcher-2", "researcher-10", "bee", "amy"]);
    // Numbers in any agent's name compare as numbers.
    expect(orderAgents([a("eng-10", "eng", "idle"), a("eng-2", "eng", "idle")]).map((x) => x.name)).toEqual(["eng-2", "eng-10"]);
  });
  it("says what a working agent is doing and nothing for an idle one", () => {
    expect(agentRow(a("sous", "sous", "idle"))).toEqual({ name: "sous", role: "concierge", busy: false, line: "" });
    expect(agentRow(a("app", "eng", "busy", "424d9c61"))).toEqual({ name: "app", role: "eng", busy: true, line: "Working on 424d9c61" });
    expect(agentRow(a("app", "eng", "busy")).line).toBe("Working");
  });
});

describe("problemDetail", () => {
  it("drops the can't-reach prefix the banner already says", () => {
    expect(problemDetail("imac", "can't reach imac: ssh: timed out")).toBe("ssh: timed out");
    expect(problemDetail("imac", "Can't reach imac: x")).toBe("x");
  });
  it("leaves other messages alone", () => {
    expect(problemDetail("imac", "can't reach box: x")).toBe("can't reach box: x");
    expect(problemDetail("imac", "timed out: imac")).toBe("timed out: imac");
  });
});

describe("beadsLabel", () => {
  it("states the plain setup state", () => {
    expect(beadsLabel("/p", undefined)).toBe("checking…");
    expect(beadsLabel("/p", true)).toBe("set up");
    expect(beadsLabel("/p", false)).toBe("not set up");
    expect(beadsLabel("", false)).toBe("no folder yet");
    expect(beadsLabel("/p", { kind: "failed", message: "boom" })).toBe("can't check: boom");
  });
});

describe("errors", () => {
  it("keeps the kind from a bridge error", () => {
    const e = toUiError({ kind: "unreachable", message: "can't reach imac" });
    expect(e).toEqual({ kind: "unreachable", message: "can't reach imac" });
    expect(isUnreachable(e)).toBe(true);
  });
  it("wraps plain strings", () => {
    expect(toUiError("boom")).toEqual({ kind: "failed", message: "boom" });
    expect(isUnreachable(toUiError("boom"))).toBe(false);
  });
});

it("counts the same projects as the person's other Macs as the Rust core does", () => {
  for (const c of otherMacs.cases) {
    const project = { id: "p", name: "P", folder: c.folder, kitchen: { host: c.host, name: "k" }, ...(c.remote_agent === null ? {} : { remote_agent: c.remote_agent }) };
    expect(isRemoteAgent(project as never), JSON.stringify(c)).toBe(c.other_mac);
  }
});

it("only call's refusal while a swarm is being prepared counts as not read yet", () => {
  expect(refusedWhilePreparing({ kind: "preparing", message: "This project's swarm is being prepared." })).toBe(true);
  for (const e of [{ kind: "swarm_unresolved", message: "" }, new Error("preparing"), "preparing", null, undefined]) expect(refusedWhilePreparing(e)).toBe(false);
});

describe("kitchenWorded", () => {
  const cmd = "command failed: kitchen ticket on local: ";
  it.each([
    ["failed", "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /x", "This project's agents aren't running."],
    ["failed", "ERR_KITCHEN unknown cook fern", "That agent isn't in this project any more."],
    ["unconfirmed", "ERR_KITCHEN supervisor unavailable: timed out", "Yoke couldn't confirm that the agent got it. Check before sending it again."],
    ["failed", "ERR_USAGE unexpected argument", "Yoke couldn't get an answer from this project's agents."],
    ["failed", "ERR_KITCHEN UNSUPPORTED: supervisor response uses kitchen format version 8", "Yoke couldn't get an answer from this project's agents."],
  ])("keeps Kitchen's words for a %s error out of the message: %s", (kind, raw, message) => {
    expect(kitchenWorded({ kind, message: cmd + raw })).toEqual({ kind, message, details: cmd + raw });
  });
  it("keeps the words Yoke put around Kitchen's error", () => {
    const said = (message: string) => kitchenWorded({ kind: "refused", message }).message;
    expect(said("command failed: Escape may not have reached Fern (command failed: kitchen press on local: ERR_KITCHEN expected (text) not found). Open its live view to see whether it stopped."))
      .toBe("Escape may not have reached Fern. Open its live view to see whether it stopped.");
    expect(said("Couldn't read the projects: command failed: kitchen ls on local: ERR_KITCHEN supervisor unavailable")).toBe("Couldn't read the projects: Yoke couldn't get an answer from this project's agents.");
  });
  it("takes nothing of Kitchen's for Yoke's words, with no prefix ahead of it", () => {
    expect(kitchenWorded({ kind: "not_delivered", message: "kitchen ticket on local: ERR_KITCHEN unknown cook fern" }).message).toBe("That agent isn't in this project any more.");
    expect(kitchenWorded({ kind: "failed", message: "command failed: kitchen open on imac (attempt 2): ERR_KITCHEN busy (locked)" }).message).toBe("Yoke couldn't get an answer from this project's agents.");
  });
  it("leaves every other error as it is, and one already worded", () => {
    const ssh = { kind: "unreachable", message: "can't reach imac: kitchen didn't answer" };
    expect(kitchenWorded(ssh)).toBe(ssh);
    const once = kitchenWorded({ kind: "failed", message: "ERR_KITCHEN x" });
    expect(kitchenWorded(once)).toBe(once);
  });
  it("still lets a refused press be told from any other failure", () => {
    const e = kitchenWorded({ kind: "failed", message: "ERR_KITCHEN expected text is not on screen" });
    expect(answerFailed(e.kind, e.message, "Fern")).toBe(pressedTooLate("Fern"));
    expect(enterFailed(e.kind, e.message).text).toMatch(/^Enter wasn't pressed/);
    const other = kitchenWorded({ kind: "failed", message: "ERR_KITCHEN busy" });
    expect(enterFailed(other.kind, other.message).text).toBe("Enter didn't go through (Yoke couldn't get an answer from this project's agents).");
    expect(answerFailed(other.kind, other.message, "Fern")).toBe("Couldn't answer Fern (Yoke couldn't get an answer from this project's agents).");
  });
});
