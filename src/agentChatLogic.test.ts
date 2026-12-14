// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { agentChatLog, interleaveByTime, projectChatEvents, type AgentChat } from "./agentChatLogic";
import { HOST, isMine, mergePolled, turns, type ChatEvent } from "./thread";
import { itemsIn } from "./attention";

const agent: AgentChat = { type: "agent_chat", id: "a", at: 2, from: { name: "AD", project: "p" }, to: { name: "AP", project: "remote" }, text: "Check delivery" };
const sent: ChatEvent = { type: "sent", id: "a", at: 1, to: "p", label: "AD", text: "Coordinate this" };
const reply: ChatEvent = { type: "reply", id: "a", at: 3, file: "answer", seq: null, is_final: true, text: "Done" };

vi.mock("./app", () => ({ state: {}, call: vi.fn(), render: vi.fn() }));

describe("agent chat visibility", () => {
  it("keeps every human-facing event in the project chat, and both agent directions in the log, oldest first", () => {
    const back = { ...agent, id: "back", at: 1, from: agent.to, to: agent.from };
    const posted: ChatEvent = { type: "posted", id: "post", at: 4, file: "post.md", text: "Update for you" };
    const events = [sent, agent, reply, back, posted];
    expect(projectChatEvents(events)).toEqual([sent, reply, posted]);
    expect(agentChatLog(events)).toEqual([back, agent]);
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
});

it("keeps marked agent questions visible and in human attention in the project chat", async () => {
  const { NEEDS_ANSWER_MARKER, waitingOnYou } = await import("./thread");
  const urgent = { ...agent, id: "needs", text: `${NEEDS_ANSWER_MARKER}\nAP is waiting on a permission prompt` };
  expect(projectChatEvents([agent, urgent])).toEqual([urgent]);
  expect(itemsIn([agent, urgent], HOST)).toEqual([{ key: "agent_chat|needs", who: "AD", text: urgent.text }]);
  expect(waitingOnYou([agent, urgent], HOST)).toBe(1);
  expect(waitingOnYou([urgent, { ...sent, cook: "AD" }], HOST)).toBe(0);
});

it("stops treating an agent question as open after the viewer replies, using thread order despite clock skew", async () => {
  const { NEEDS_ANSWER_MARKER } = await import("./thread");
  const urgent = { ...agent, id: "answered", at: 50, text: `${NEEDS_ANSWER_MARKER}\nReview this prompt` };
  const answer = { ...sent, id: "human-answer", at: 0, cook: "AD", text: "Reviewed" };
  expect(projectChatEvents([urgent, answer])).toEqual([answer]);
  const guest = { ...answer, author: { role: "guest" as const, id: "other", name: "Sam" } };
  expect(projectChatEvents([urgent, guest])).toEqual([urgent, guest]);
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
  expect(projectChatEvents(events)).toEqual([askB, toA]);
  expect(waitingOnYou(events, HOST)).toBe(1);
});

it("keeps every agent's question shown and counted when the viewer then writes to the Concierge", async () => {
  const { NEEDS_ANSWER_MARKER, waitingOnYou } = await import("./thread");
  const askA = { ...agent, id: "ask-a", from: { name: "Cook A", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\nApprove my prompt?` };
  const askB = { ...agent, id: "ask-b", from: { name: "Cook B", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\nWhich branch?` };
  const concierge: ChatEvent = { ...sent, id: "general", text: "What's the status?" };
  expect(projectChatEvents([askA, askB, concierge])).toEqual([askA, askB, concierge]);
  expect(waitingOnYou([askA, askB, concierge], HOST)).toBe(2);
  const toA: ChatEvent = { ...sent, id: "to-a", cook: "Cook A", label: "Cook A", text: "Approved" };
  expect(projectChatEvents([askA, askB, concierge, toA])).toEqual([askB, concierge, toA]);
  expect(waitingOnYou([askA, toA, askB, concierge], HOST)).toBe(1);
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
