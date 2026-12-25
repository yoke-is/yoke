import { describe, expect, it } from "vitest";
import { mentionedAgent, seenAgents, type MentionWorld } from "./agentMentionLogic";
import type { AgentState, Project } from "./logic";
import { recipientMentions, type ChatEvent } from "./thread";

const project = (id: string, chief: string, host = "local"): Project => ({ id, name: id, folder: `/${id}`, kitchen: { host, name: id }, chief }) as Project;
const here = project("yoke", "AD");
const imac = project("imac", "AP", "imac.local");
const agent = (name: string, backend: string, role = "eng"): AgentState => ({ name, role, state: "idle", active: null, backend });
const rosters: Record<string, AgentState[]> = {
  yoke: [agent("sous", "claude", "sous"), agent("Dragon", "claude"), agent("hazel", "codex")],
  imac: [agent("sous", "gemini", "sous"), agent("wren", "codex")],
};
const world = (over: Partial<MentionWorld> = {}): MentionWorld => ({
  projects: [here, imac],
  known: [
    ...recipientMentions(here, [here, imac], (p) => (rosters[p.id] ?? []).filter((a) => a.role !== "sous").map((a) => ({ name: a.name, label: a.name }))),
    { handle: "maya", project: "", label: "Maya", person: { id: "m1", name: "Maya", self: false } } as never,
    { handle: "all", project: "", label: "Everyone", group: "all" } as never,
  ],
  roster: (id) => rosters[id] ?? [],
  aliases: () => undefined,
  bots: ["grok"],
  ...over,
});

describe("mentionedAgent", () => {
  it("finds a local agent and its kind, by its own name in any case", () => {
    expect(mentionedAgent(here, "@Dragon", world())).toMatchObject({ project: "yoke", name: "Dragon", kind: "claude" });
    expect(mentionedAgent(here, "@dragon", world())).toMatchObject({ project: "yoke", name: "Dragon", kind: "claude" });
    expect(mentionedAgent(here, "@HAZEL", world())).toMatchObject({ name: "hazel", kind: "codex" });
  });

  it("finds an Owner's own agent by its @name, with what runs it", () => {
    const owned = { handle: "finch-dana", project: "", label: "finch (Dana's agent)", owned: { member: "m1", owner: "Dana", name: "finch", runtime: "codex" } };
    expect(mentionedAgent(here, "@Finch-Dana", world({ known: [owned] }))).toEqual({ project: "", agent: null, name: "finch-dana", kind: "codex" });
  });

  it("finds this project's Concierge by the name shown for it", () => {
    expect(mentionedAgent(here, "@ad", world())).toMatchObject({ project: "yoke", name: "AD", kind: "claude" });
  });

  it("finds another Mac's Concierge typed in lower case, with its own runtime's kind", () => {
    const ap = mentionedAgent(here, "@ap", world());
    expect(ap).toMatchObject({ project: "imac", name: "AP", kind: "gemini" });
    expect(ap?.agent?.role).toBe("sous");
  });

  it("finds another project's agent", () => {
    expect(mentionedAgent(here, "@wren", world())).toMatchObject({ project: "imac", name: "wren", kind: "codex" });
  });

  it("still reads a Concierge whose roster isn't read yet as an agent, with no kind", () => {
    expect(mentionedAgent(here, "@AP", world({ roster: (id) => (id === "imac" ? [] : rosters[id]) }))).toEqual({ project: "imac", agent: null, name: "AP", kind: null });
  });

  it("finds a Plow chat's agent, with no kind: its alias's words don't say what runs it", () => {
    expect(mentionedAgent(here, "@Grok", world())).toEqual({ project: "", agent: null, name: "grok", kind: null });
  });

  it("names no agent for a person, a group or someone unknown", () => {
    expect(mentionedAgent(here, "@maya", world())).toBeNull();
    expect(mentionedAgent(here, "@all", world())).toBeNull();
    expect(mentionedAgent(here, "@nobody", world())).toBeNull();
  });

  it("keeps a project's handle as written, so a copy reaches the same Concierge", () => {
    expect(mentionedAgent(here, "@imac", world())).toMatchObject({ project: "imac", name: "imac", kind: "gemini" });
  });

  it("names no agent when a name in another case could be two", () => {
    const two: Record<string, AgentState[]> = { ...rosters, yoke: [agent("Kit", "claude"), agent("kit", "codex")] };
    const cooks = recipientMentions(here, [here, imac], (p) => (two[p.id] ?? []).map((a) => ({ name: a.name, label: a.name })));
    expect(mentionedAgent(here, "@KIT", world({ roster: (id) => two[id] ?? [], known: cooks }))).toBeNull();
  });
});

describe("mentionedAgent by a given name", () => {
  const roster = ["Fern", "cx-9", "cx-8", "cx-3", "wren", "cx-1", "cx-2"].map((name) => agent(name, "claude"));
  const given: Record<string, string> = { "cx-9": "Fern Helper", "cx-8": "Zoë", "cx-3": "wren", "cx-1": "Night Owl", "cx-2": "Night Owl" };
  const w = world({
    roster: (id) => (id === "yoke" ? roster : []),
    aliases: (id) => (id === "yoke" ? given : undefined),
    known: recipientMentions(here, [here, imac], (p) => (p.id === "yoke" ? roster.map((a) => ({ name: a.name, label: given[a.name] ?? a.name })) : [])),
  });
  const named = (written: string) => mentionedAgent(here, written, w)?.agent?.name ?? null;

  it("names the agent the message reaches", () => {
    expect(named("@Fern Helper")).toBe("cx-9");
    expect(named("@fern  helper")).toBe("cx-9");
    expect(named("@Fern")).toBe("Fern");
    expect(named("@Zoe")).toBe("cx-8");
    expect(named("@wren")).toBe("wren");
    expect(named("@Night Owl")).toBeNull();
  });

  it("names neither of two agents of another project that share one", () => {
    const pair = [agent("cx-4", "claude"), agent("cx-5", "codex")];
    const known = recipientMentions(here, [here, imac], (p) => (p.id === "imac" ? pair.map((a) => ({ name: a.name, label: "Ash" })) : []));
    expect(mentionedAgent(here, "@Ash", world({ known, roster: (id) => (id === "imac" ? pair : []) }))).toBeNull();
    expect(mentionedAgent(here, "@cx-5", world({ known, roster: (id) => (id === "imac" ? pair : []) }))).toMatchObject({ project: "imac", kind: "codex" });
  });
});

describe("seenAgents", () => {
  const talk = (activity: string | undefined, from: string, to: string, project = "yoke") => ({ type: "agent_chat", id: `${from}${to}`, at: 0, activity, from: { name: from, project }, to: { name: to, project }, text: "" });
  const seen = (...events: unknown[]) => [...seenAgents("yoke", events as ChatEvent[])];

  it("names the agents tickets went to, reports came from, and the roster gained or lost", () => {
    expect(seen(talk("ticket", "outside", "wren"), talk("report", "otter", "Dragon"), talk("hired", "Yoke", "lark"), talk("clocked_out", "Yoke", "vale"))).toEqual(["wren", "otter", "lark", "vale"]);
  });
  it("names the agents people wrote to, steered and interrupted here", () => {
    const to = (type: string, cook: string | undefined, project = "yoke") => ({ type, id: type, at: 0, text: "", to: project, label: "", cook });
    expect(seen(to("sent", "wren"), to("steered", "otter"), to("interrupted", "lark"), to("sent", undefined), to("sent", "scout", "imac"))).toEqual(["wren", "otter", "lark"]);
  });
  it("names no one from another project, and no one who only wrote", () => {
    expect(seen(talk("ticket", "AP", "scout", "imac"), talk(undefined, "Yoke", "you"), talk("ticket", "schedule:audit", "wren"))).toEqual(["wren"]);
  });
  it("reads a thread again once it has grown", () => {
    const events = [talk("ticket", "AD", "wren")] as unknown as ChatEvent[];
    expect([...seenAgents("yoke", events)]).toEqual(["wren"]);
    events.push(talk("ticket", "AD", "otter") as unknown as ChatEvent);
    expect([...seenAgents("yoke", events)]).toEqual(["wren", "otter"]);
  });
});
