// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { agentChatLog, agentChatMac, agentChatMacs, agentChatRuns, agentRunLabel, interleaveByTime, placeRuns, projectChatEvents, type AgentChat } from "./agentChatLogic";
import { HOST, isMine, mergePolled, turns, type ChatEvent } from "./thread";
import { itemsIn } from "./attention";

const agent: AgentChat = { type: "agent_chat", id: "a", at: 2, from: { name: "AD", project: "p" }, to: { name: "AP", project: "remote" }, text: "Check delivery" };
const sent: ChatEvent = { type: "sent", id: "a", at: 1, to: "p", label: "AD", text: "Coordinate this" };
const reply: ChatEvent = { type: "reply", id: "a", at: 3, file: "answer", seq: null, is_final: true, text: "Done" };

/** The project's current agents: the ones the viewer can write to. */
const here = new Set(["AD", "Cook A", "Cook B"]);

vi.mock("./app", () => ({ state: {}, call: vi.fn(), render: vi.fn() }));

describe("agent chat summary rows", () => {
  const line = (id: string, at: number): AgentChat => ({ ...agent, id, at });
  it("sums each run of hidden agent lines, ended by a human-facing event or a line kept in the chat", () => {
    const events: ChatEvent[] = [line("x1", 1), line("x2", 2), sent, line("x3", 5), line("ask", 6), line("x4", 7), line("x5", 8)];
    expect(agentChatRuns(events, new Set(["a", "ask"]))).toEqual([
      { id: "x1", at: 1, count: 2 },
      { id: "x3", at: 5, count: 1 },
      { id: "x4", at: 7, count: 2 },
    ]);
  });
  it("counts only lines within the span of the turns drawn, and no roster changes", () => {
    const events: ChatEvent[] = [line("old", 1), sent, line("x1", 5), { ...line("hire", 6), activity: "hired" }, line("x2", 7), line("late", 20)];
    expect(agentChatRuns(events, new Set(), 4, 10)).toEqual([{ id: "x1", at: 5, count: 2 }]);
    expect(agentChatRuns([{ ...line("hire", 6), activity: "hired" }], new Set())).toEqual([]);
  });
  it("has no row without agent lines, or when every one is shown", () => {
    expect(agentChatRuns([sent, reply], new Set())).toEqual([]);
    expect(agentChatRuns([line("x", 1)], new Set(["x"]))).toEqual([]);
  });
  it("puts a summary at a turn boundary, never between a message and its reply, and merges rows that meet", () => {
    const rows = [
      { at: 1, start: true, id: "q1" },
      { at: 5, start: false, id: "q1#0" },
      { at: 3, start: true, id: "q2" },
      { at: 9, start: true, id: "post" },
    ];
    const placed = placeRuns(rows, [{ id: "r1", at: 2, count: 1 }, { id: "r2", at: 4, count: 2 }, { id: "r3", at: 10, count: 1 }]);
    expect(placed.map((r) => ("count" in r ? `${r.id}x${r.count}` : r.id))).toEqual(["q1", "q1#0", "r1x1", "q2", "r2x2", "post", "r3x1"]);
    // Two stretches split only by a reply drawn elsewhere read as one row.
    const merged = placeRuns([{ at: 1, start: true, id: "q" }, { at: 3, start: false, id: "q#0" }], [{ id: "a", at: 2, count: 1 }, { id: "b", at: 4, count: 1 }]);
    expect(merged.map((r) => ("count" in r ? `${r.id}x${r.count}` : r.id))).toEqual(["q", "q#0", "ax2"]);
  });
  it("counts in words a person reads", () => {
    expect(agentRunLabel(1)).toBe("Agents exchanged 1 message");
    expect(agentRunLabel(3)).toBe("Agents exchanged 3 messages");
  });
});

describe("agent chat visibility", () => {
  it("keeps every human-facing event in the project chat, and both agent directions in the log, oldest first", () => {
    const back = { ...agent, id: "back", at: 1, from: agent.to, to: agent.from };
    const posted: ChatEvent = { type: "posted", id: "post", at: 4, file: "post.md", text: "Update for you" };
    const events = [sent, agent, reply, back, posted];
    expect(projectChatEvents(events, HOST, here)).toEqual([sent, reply, posted]);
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
  expect(projectChatEvents([agent, urgent], HOST, here)).toEqual([urgent]);
  expect(itemsIn([agent, urgent], HOST)).toEqual([{ key: "agent_chat|needs", who: "AD", text: urgent.text }]);
  expect(waitingOnYou([agent, urgent], HOST, here)).toBe(1);
  expect(waitingOnYou([urgent, { ...sent, cook: "AD" }], HOST, here)).toBe(0);
});

it("stops treating an agent question as open after the viewer replies, using thread order despite clock skew", async () => {
  const { NEEDS_ANSWER_MARKER } = await import("./thread");
  const urgent = { ...agent, id: "answered", at: 50, text: `${NEEDS_ANSWER_MARKER}\nReview this prompt` };
  const answer = { ...sent, id: "human-answer", at: 0, cook: "AD", text: "Reviewed" };
  expect(projectChatEvents([urgent, answer], HOST, here)).toEqual([answer]);
  const guest = { ...answer, author: { role: "guest" as const, id: "other", name: "Sam" } };
  expect(projectChatEvents([urgent, guest], HOST, here)).toEqual([urgent, guest]);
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
  expect(projectChatEvents(events, HOST, here)).toEqual([askB, toA]);
  expect(waitingOnYou(events, HOST, here)).toBe(1);
});

it("keeps every agent's question shown and counted when the viewer then writes to the Concierge", async () => {
  const { NEEDS_ANSWER_MARKER, waitingOnYou } = await import("./thread");
  const askA = { ...agent, id: "ask-a", from: { name: "Cook A", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\nApprove my prompt?` };
  const askB = { ...agent, id: "ask-b", from: { name: "Cook B", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\nWhich branch?` };
  const concierge: ChatEvent = { ...sent, id: "general", text: "What's the status?" };
  expect(projectChatEvents([askA, askB, concierge], HOST, here)).toEqual([askA, askB, concierge]);
  expect(waitingOnYou([askA, askB, concierge], HOST, here)).toBe(2);
  const toA: ChatEvent = { ...sent, id: "to-a", cook: "Cook A", label: "Cook A", text: "Approved" };
  expect(projectChatEvents([askA, askB, concierge, toA], HOST, here)).toEqual([askB, concierge, toA]);
  expect(waitingOnYou([askA, toA, askB, concierge], HOST, here)).toBe(1);
});

it("lets a message to the Concierge answer a question from an agent the viewer can no longer write to", async () => {
  const { NEEDS_ANSWER_MARKER, waitingOnYou } = await import("./thread");
  const retired = { ...agent, id: "retired", from: { name: "Gone", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\nShould I keep going?` };
  const remote = { ...agent, id: "remote", from: { name: "AP", project: "remote" }, text: `${NEEDS_ANSWER_MARKER}\nCan I deploy?` };
  const askA = { ...agent, id: "ask-a", from: { name: "Cook A", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\nApprove my prompt?` };
  expect(waitingOnYou([retired, remote, askA], HOST, here)).toBe(3);
  const concierge: ChatEvent = { ...sent, id: "general", text: "Stop for today" };
  expect(projectChatEvents([retired, remote, askA, concierge], HOST, here)).toEqual([askA, concierge]);
  expect(waitingOnYou([retired, remote, askA, concierge], HOST, here)).toBe(1);
  // A message to an agent here answers only that agent, not the ones no one can write to.
  const toA: ChatEvent = { ...sent, id: "to-a", cook: "Cook A", label: "Cook A", text: "Approved" };
  expect(projectChatEvents([retired, remote, askA, toA], HOST, here)).toEqual([retired, remote, toA]);
});

describe("Yoke's note that a message wasn't picked up", () => {
  const MARK = "<!-- yoke:needs-answer -->";
  const mine: ChatEvent = { type: "sent", id: "m1", at: 1, to: "p", label: "AP", text: "Fix the login page" };
  const toA: ChatEvent = { ...mine, label: "Cook A", cook: "Cook A" };
  const asked: ChatEvent = { ...agent, id: "m1", from: { name: "AD", project: "p" }, to: { name: "Cook A", project: "p" }, text: "@Cook-A Review the relay", file: "ask.md" };
  const note: ChatEvent = { type: "agent_chat", id: "not-picked-up-m1", at: 5, from: { name: "Yoke", project: "p" }, to: { name: "you", project: "p" }, reply_to: "m1", is_final: false, text: `${MARK}\nNot picked up: AP isn't working on your message.` };
  const shown = async (events: ChatEvent[]) => {
    const { waitingOnYou } = await import("./thread");
    const visible = projectChatEvents(events, HOST, here).includes(note);
    expect(waitingOnYou(events, HOST, here)).toBe(visible ? 1 : 0);
    return visible;
  };

  it("needs the person until its message is answered, cancelled or picked up", async () => {
    const answer: ChatEvent = { type: "reply", id: "m1", at: 6, file: "m1.md", seq: null, is_final: true, text: "Done" };
    const progress: ChatEvent = { ...answer, file: "m1.1.md", seq: 1, is_final: false, text: "On it" };
    const pickedUp: ChatEvent = { ...note, id: "picked-up-m1", at: 6, text: "AP has now picked up your message." };
    expect(await shown([mine, note])).toBe(true);
    for (const after of [answer, progress, pickedUp, { type: "cancelled", id: "m1", at: 6 } as const]) expect(await shown([mine, note, after])).toBe(false);
    // News of another message says nothing about this one.
    expect(await shown([mine, note, { ...answer, id: "m2" }, { type: "cancelled", id: "m3", at: 7 }])).toBe(true);
    // Nor does an answer that came before it.
    expect(await shown([mine, progress, note])).toBe(true);
  });

  it("closes the same way for an agent's request", async () => {
    const back: ChatEvent = { ...agent, id: "r1", from: { name: "Cook A", project: "p" }, to: { name: "AD", project: "p" }, reply_to: "m1", file: "m1.1.md", is_final: false, text: "Looking" };
    expect(await shown([asked, note])).toBe(true);
    expect(await shown([asked, note, back])).toBe(false);
  });

  it("is answered by writing to the same agent again or the Concierge, and not by writing to another", async () => {
    const again = (cook: string): ChatEvent => ({ type: "sent", id: "m9", at: 9, to: "p", label: cook, cook, text: "Please fix the login page" });
    for (const about of [mine, toA, asked]) expect(await shown([about, note, { ...mine, id: "m9", at: 9 }])).toBe(false);
    for (const about of [toA, asked]) {
      expect(await shown([about, note, again("Cook B")])).toBe(true);
      expect(await shown([about, note, again("Cook A")])).toBe(false);
      expect(await shown([about, again("Cook A"), note])).toBe(true);
    }
  });

  it("leaves an agent's own question open when that agent says more on the same request", async () => {
    const { pickupDoubted, waitingOnYou } = await import("./thread");
    const from = { name: "Cook A", project: "p" };
    const question: ChatEvent = { ...agent, id: "q1", from, reply_to: "m1", file: "m1.1.md", is_final: false, text: `${MARK}\nMay I change the schema?` };
    const more: ChatEvent = { ...question, id: "q2", file: "m1.2.md", text: "Meanwhile, the tests pass." };
    expect(waitingOnYou([asked, question, more], HOST, here)).toBe(1);
    expect(pickupDoubted([asked, question], "m1")).toBe(false);
  });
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
