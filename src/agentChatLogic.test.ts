// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { interleaveByTime, saveAgentChats, showsAgentChats, visibleChatEvents, type AgentChat } from "./agentChatLogic";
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

it("keeps a second agent's question shown and counted after the viewer answers only the first", async () => {
  const { NEEDS_ANSWER_MARKER, waitingOnYou } = await import("./thread");
  const askA = { ...agent, id: "ask-a", from: { name: "Cook A", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\nApprove my prompt?` };
  const askB = { ...agent, id: "ask-b", from: { name: "Cook B", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\nWhich branch?` };
  const toA: ChatEvent = { ...sent, id: "to-a", cook: "Cook A", label: "Cook A", text: "Approved" };
  const events = [askA, askB, toA];
  expect(visibleChatEvents(events, false)).toEqual([askB, toA]);
  expect(waitingOnYou(events, HOST)).toBe(1);
  // A message to the Concierge, addressed to no agent, still answers every question before it.
  expect(waitingOnYou([...events, { ...sent, id: "general", text: "Thanks both" }], HOST)).toBe(0);
});

describe("interleaveByTime", () => {
  const spliced = (rows: { at: number; k: string }[], items: { at: number; k: string }[]) => {
    const out = [...rows];
    for (const e of items) {
      const before = out.findIndex((r) => r.at > e.at);
      out.splice(before < 0 ? out.length : before, 0, e);
    }
    return out;
  };

  it("puts each item before the first later row, as inserting them one by one would", () => {
    let seed = 7;
    const rand = () => (seed = (seed * 16807) % 2147483647) % 50;
    for (let round = 0; round < 50; round++) {
      // Reply rows follow their message, so row times are not always sorted.
      const rows = Array.from({ length: rand() }, (_, i) => ({ at: rand(), k: `r${i}` }));
      const items = Array.from({ length: rand() }, (_, i) => ({ at: rand(), k: `a${i}` })).sort((a, b) => a.at - b.at);
      expect(interleaveByTime(rows, items).map((x) => x.k)).toEqual(spliced(rows, items).map((x) => x.k));
    }
  });

  it("reads each row's time a bounded number of times, however many items there are", () => {
    let reads = 0;
    const row = (at: number) => ({ get at() { reads++; return at; } });
    const rows = Array.from({ length: 2000 }, (_, i) => row(i * 2));
    const items = Array.from({ length: 3000 }, (_, i) => ({ at: i }));
    interleaveByTime(rows, items);
    expect(reads).toBeLessThan(2 * (rows.length + items.length));
  });
});
