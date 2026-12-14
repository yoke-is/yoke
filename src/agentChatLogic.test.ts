// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentChatMac, agentChatMacs, saveAgentChats, showsAgentChats, visibleChatEvents, type AgentChat } from "./agentChatLogic";
import { HOST, isMine, mergePolled, turns, type ChatEvent } from "./thread";
import { itemsIn } from "./attention";

const agent: AgentChat = { type: "agent_chat", id: "a", at: 2, from: { name: "AD", project: "p" }, to: { name: "AP", project: "remote" }, text: "Check delivery" };
const sent: ChatEvent = { type: "sent", id: "a", at: 1, to: "p", label: "AD", text: "Coordinate this" };
const reply: ChatEvent = { type: "reply", id: "a", at: 3, file: "answer", seq: null, is_final: true, text: "Done" };

vi.mock("./app", () => ({ state: {}, call: vi.fn(), render: vi.fn() }));

beforeEach(() => {
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) });
});

describe("agent chat visibility", () => {
  it("keeps every human-facing event with the filter off, and both directions with it on", () => {
    const back = { ...agent, id: "back", from: agent.to, to: agent.from };
    const posted: ChatEvent = { type: "posted", id: "post", at: 4, file: "post.md", text: "Update for you" };
    const events = [sent, agent, reply, back, posted];
    expect(visibleChatEvents(events, false)).toEqual([sent, reply, posted]);
    expect(visibleChatEvents(events, true)).toEqual(events);
    expect(events).toHaveLength(5);
  });

  it("keeps agent lines out of human turns and attention, even when ids overlap", () => {
    const human = turns([sent, agent, reply]);
    expect(human).toHaveLength(1);
    expect(human[0].replies.map((r) => r.text)).toEqual(["Done"]);
    expect(isMine(human[0], HOST)).toBe(true);
    expect(itemsIn([agent], HOST)).toEqual([]);
    expect(mergePolled([sent], [agent]).thread).toEqual([sent, agent]);
  });

  it("defaults off and remembers the explicit choice separately for each person", async () => {
    expect(showsAgentChats("Pat")).toBe(false);
    saveAgentChats("Pat", true);
    expect(showsAgentChats("Pat")).toBe(true);
    expect(showsAgentChats("Sam")).toBe(false);
    // Re-read through a fresh module, with only the persisted browser storage left.
    vi.resetModules();
    const fresh = await import("./agentChatLogic");
    expect(fresh.showsAgentChats("Pat")).toBe(true);
    fresh.saveAgentChats("Pat", false);
    expect(showsAgentChats("Pat")).toBe(false);
  });
});

it("keeps marked agent questions visible and in human attention with the filter off", async () => {
  const { NEEDS_ANSWER_MARKER, waitingOnYou } = await import("./thread");
  const urgent = { ...agent, id: "needs", text: `${NEEDS_ANSWER_MARKER}\nAP is waiting on a permission prompt` };
  expect(visibleChatEvents([agent, urgent], false)).toEqual([urgent]);
  expect(itemsIn([agent, urgent], HOST)).toEqual([{ key: "agent_chat|needs", who: "AD", text: urgent.text }]);
  expect(waitingOnYou([agent, urgent], HOST)).toBe(1);
  expect(waitingOnYou([urgent, sent], HOST)).toBe(0);
});

it("stops treating an agent question as open after the viewer replies, using thread order despite clock skew", async () => {
  const { NEEDS_ANSWER_MARKER } = await import("./thread");
  const urgent = { ...agent, id: "answered", at: 50, text: `${NEEDS_ANSWER_MARKER}\nReview this prompt` };
  const answer = { ...sent, id: "human-answer", at: 0, text: "Reviewed" };
  expect(visibleChatEvents([urgent, answer], false)).toEqual([answer]);
  const guest = { ...answer, author: { role: "guest" as const, id: "other", name: "Sam" } };
  expect(visibleChatEvents([urgent, guest], false)).toEqual([urgent, guest]);
});

it("makes readable previews of formatted reports without exposing Markdown or image URLs", async () => {
  const { agentPreview } = await import("./agentChatLogic");
  expect(agentPreview({ ...agent, text: "# **Report**\n\n- one\n- two\n\n1. first\n2. second\n\n```sh\nnpm test\n```\n\n![diagram](data:image/png;base64,AQID)" })).toBe("Report one two first second npm test diagram");
});

it("previews a table as its cell text", async () => {
  const { agentPreview } = await import("./agentChatLogic");
  expect(agentPreview({ ...agent, text: "| Check | Result |\n| --- | --- |\n| **tests** | 12 passed |" })).toBe("Check Result tests 12 passed");
});

describe("agentChatMacs", () => {
  const hosts = [{ id: "yoke", kitchen: { host: "local" } }, { id: "pool", kitchen: { host: "imac" } }, { id: "site", kitchen: { host: "local" } }];
  const chat = (from: AgentChat["from"], to: AgentChat["to"]): AgentChat => ({ type: "agent_chat", id: "m", at: 1, from, to, text: "hi" });
  it("names each end's Mac from its project when the record carries none", () => {
    expect(agentChatMacs(chat({ name: "AD", project: "yoke" }, { name: "AP", project: "pool" }), hosts)).toBe("this Mac → imac");
    expect(agentChatMacs(chat({ name: "AP", project: "pool" }, { name: "AD", project: "yoke" }), hosts)).toBe("imac → this Mac");
  });
  it("prefers a Mac the record names", () => {
    expect(agentChatMacs(chat({ name: "AD", project: "yoke", mac: "MacBook Pro" }, { name: "AP", project: "pool", mac: "Pool House iMac" }), hosts)).toBe("MacBook Pro → Pool House iMac");
  });
  it("says nothing when both ends are on one Mac or one end is unknown", () => {
    expect(agentChatMacs(chat({ name: "AD", project: "yoke" }, { name: "cook", project: "site" }), hosts)).toBe("");
    expect(agentChatMacs(chat({ name: "AD", project: "yoke" }, { name: "x", project: "gone" }), hosts)).toBe("");
    expect(agentChatMacs(chat({ name: "AD", project: "yoke", mac: "MacBook Pro" }, { name: "x", project: "gone" }), hosts)).toBe("");
  });
  it("decides from the projects' hosts, so a recorded name and this Mac on one host aren't two Macs", () => {
    expect(agentChatMacs(chat({ name: "AD", project: "yoke", mac: "MacBook Pro" }, { name: "cook", project: "site" }), hosts)).toBe("");
    expect(agentChatMacs(chat({ name: "AD", project: "yoke", mac: "MacBook Pro" }, { name: "AP", project: "pool" }), hosts)).toBe("MacBook Pro → imac");
    expect(agentChatMacs(chat({ name: "AD", project: "gone", mac: "MacBook Pro" }, { name: "AP", project: "elsewhere", mac: "Pool House iMac" }), hosts)).toBe("MacBook Pro → Pool House iMac");
  });
  it("treats an empty recorded name as none, and never shows one name on both sides", () => {
    expect(agentChatMacs(chat({ name: "AD", project: "yoke", mac: "" }, { name: "AP", project: "pool" }), hosts)).toBe("this Mac → imac");
    expect(agentChatMacs(chat({ name: "AD", project: "yoke", mac: "Studio" }, { name: "AP", project: "pool", mac: "Studio" }), hosts)).toBe("");
    expect(agentChatMac({ name: "AP", project: "pool" }, hosts)).toBe("imac");
    expect(agentChatMac({ name: "x", project: "gone" }, hosts)).toBeUndefined();
  });
});
