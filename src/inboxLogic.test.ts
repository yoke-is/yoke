import { describe, expect, it } from "vitest";
import { firstNew, inboxCount, inboxOf, inboxUnread, isAhead, mentions, seenAll, startCursors, unreadByChannel, unreadIn, withoutOwnName } from "./inboxLogic";
import { encodeReply } from "./replyLogic";
import { HOST, NEEDS_ANSWER_MARKER, QUIET_MARKER, ROOM_MARKER, URGENT_MARKER, eventKey, type ChatEvent } from "./thread";

const ask = (text: string) => `${NEEDS_ANSWER_MARKER}\n${text}`;
const ana = { id: "m-ana", name: "Ana", role: "guest" as const };
const project = (id: string, reachable: string[] = []) => ({ id, name: id.toUpperCase(), concierge: "AD", reachable: new Set(reachable) });

const events: ChatEvent[] = [
  { type: "sent", id: "s0", at: 5, text: "Earlier", to: "p", label: "AD" },
  { type: "sent", id: "s1", at: 10, text: "Ship the build", to: "p", label: "AD" },
  { type: "reply", id: "s1", at: 20, file: "f", seq: 1, is_final: true, text: "Shipped it." },
  { type: "sent", id: "s2", at: 30, text: "@DROdio can you look at this?", to: "p", label: "AD", author: ana },
  { type: "sent", id: "s3", at: 31, text: "@DROdiox isn't you", to: "p", label: "AD", author: ana },
  { type: "posted", id: "p1", at: 40, file: "g", text: ask("Deploy to production now?") },
  { type: "agent_chat", id: "a1", at: 50, from: { name: "fern", project: "p" }, to: { name: "DROdio", project: "p" }, text: "Done, and @drodio the logs are in." },
];
const after = (i: number) => ({ p: { k: eventKey(events[i]), n: i } });

describe("inboxOf", () => {
  it("lists questions waiting on you, mentions of you and replies in your threads after the cursor, newest first", () => {
    const inbox = inboxOf([project("p", ["fern"])], new Map([["p", events]]), HOST, ["DROdio"], after(0));
    expect(inbox.answer.map((i) => [i.key, i.who])).toEqual([["p1", "AD"]]);
    expect(inbox.mentions.map((i) => [i.key, i.who])).toEqual([["a1", "fern"], ["s2", "Ana"]]);
    // An agent's mention is marked as an agent's, so its row shows the pill its chat line does.
    expect(inbox.mentions.map((i) => i.agent ?? false)).toEqual([true, false]);
    expect(inbox.replies.map((i) => [i.key, i.who, i.text])).toEqual([["s1", "AD", "Shipped it."]]);
    expect(inbox.answer[0].projectName).toBe("P");
    expect(inboxCount(inbox)).toBe(4);
  });

  it("leaves out answers to a question asked about a selection, read in its Ask window, but not a question they ask you", () => {
    const sel = "[Selected in Yoke]\nSettings: the user dragged a box\n[End of selection]";
    const asked: ChatEvent[] = [
      { type: "sent", id: "k0", at: 1, text: "Earlier", to: "p", label: "AD" },
      { type: "sent", id: "k1", at: 10, text: "Tell me about this.", to: "p", label: "AD", context: sel },
      { type: "reply", id: "k1", at: 20, file: "f", seq: 1, is_final: true, text: "It sets how freely @DROdio's agents act." },
      { type: "sent", id: "k2", at: 30, text: "And this?", to: "p", label: "AD", context: sel },
      { type: "reply", id: "k2", at: 40, file: "g", seq: 1, is_final: true, text: ask("Want me to change it?") },
    ];
    const inbox = inboxOf([project("p")], new Map([["p", asked]]), HOST, ["DROdio"], { p: { k: eventKey(asked[0]), n: 0 } });
    expect(inbox.replies).toEqual([]);
    expect(inbox.mentions).toEqual([]);
    expect(inbox.answer.map((i) => i.key)).toEqual(["k2"]);
  });

  it("counts as unread what came after the cursor, a question included; one seen before still waits, read", () => {
    const fresh = inboxOf([project("p", ["fern"])], new Map([["p", events]]), HOST, ["DROdio"], after(0));
    expect(fresh.answer.map((i) => i.fresh)).toEqual([true]);
    expect(inboxUnread(fresh)).toBe(4);
    const seen = inboxOf([project("p", ["fern"])], new Map([["p", events]]), HOST, ["DROdio"], { p: seenAll(events) });
    expect(seen.answer.map((i) => i.fresh)).toEqual([undefined]);
    expect([inboxCount(seen), inboxUnread(seen)]).toEqual([1, 0]);
    // A project with no cursor yet has nothing unread, its question included.
    expect(inboxUnread(inboxOf([project("p")], new Map([["p", events]]), HOST, ["DROdio"], {}))).toBe(0);
  });

  it("lists a question again once the message that answered it is deleted", () => {
    const answered: ChatEvent[] = [events[5], { type: "sent", id: "yes", at: 60, text: "Yes, go.", to: "p", label: "AD" }];
    const listed = (thread: ChatEvent[]) => inboxOf([project("p")], new Map([["p", thread]]), HOST, ["DROdio"], {}).answer.map((i) => i.key);
    expect(listed(answered)).toEqual([]);
    expect(listed([...answered, { type: "cancelled", id: "yes", at: 70, deleted: true }])).toEqual(["p1"]);
  });

  it("what is at or before the cursor has been seen; a question still waits", () => {
    const inbox = inboxOf([project("p")], new Map([["p", events]]), HOST, ["DROdio"], { p: seenAll(events) });
    expect([inbox.mentions, inbox.replies]).toEqual([[], []]);
    expect(inbox.answer.map((i) => i.key)).toEqual(["p1"]);
  });

  it("a reply that arrives after the cursor is new even when its own clock says it's older", () => {
    const late: ChatEvent[] = [...events, { type: "reply", id: "s0", at: 7, file: "late", seq: null, is_final: true, text: "Finally done." }];
    const inbox = inboxOf([project("p")], new Map([["p", late]]), HOST, [], { p: seenAll(events) });
    expect(inbox.replies.map((i) => [i.key, i.text])).toEqual([["s0", "Finally done."]]);
  });

  it("a cursor on a line since gone from the thread falls back to how long the thread was, so what came after still shows", () => {
    // The cursor's line stood where the reply now is; the reply still shows.
    const now: ChatEvent[] = [...events, { type: "reply", id: "s0", at: 99, file: "z", seq: null, is_final: true, text: "Here it is." }];
    const inbox = inboxOf([project("p")], new Map([["p", now]]), HOST, ["DROdio"], { p: { k: "bot|gone|bot|1", n: events.length } });
    expect(inbox.replies.map((i) => i.text)).toEqual(["Here it is."]);
    expect(inbox.mentions).toEqual([]);
    expect(firstNew(events, { k: "sent|gone", n: 99 })).toBe(events.length);
  });

  it("of several new answers to one message, the latest is listed", () => {
    const two: ChatEvent[] = [...events, { type: "reply", id: "s1", at: 60, file: "again", seq: 2, is_final: true, text: "Shipped again." }];
    expect(inboxOf([project("p")], new Map([["p", two]]), HOST, [], after(0)).replies.map((i) => i.text)).toEqual(["Shipped again."]);
  });

  it("an older copy of the thread never moves a cursor back", () => {
    const saved = seenAll(events);
    expect(isAhead(events, saved, seenAll(events.slice(0, 3)))).toBe(false);
    expect(isAhead(events, after(2).p, saved)).toBe(true);
    expect(isAhead(events, undefined, seenAll(events.slice(0, 1)))).toBe(true);
  });

  it("room conversation, which the chat never shows, isn't listed", () => {
    const room: ChatEvent[] = [...events.slice(0, 2), { type: "reply", id: "s1", at: 20, file: "f", seq: 1, is_final: true, text: `${ROOM_MARKER}\n@DROdio for the room` }];
    const inbox = inboxOf([project("p")], new Map([["p", room]]), HOST, ["DROdio"], after(0));
    expect([inbox.mentions, inbox.replies]).toEqual([[], []]);
  });

  it("a quiet reply, left for Hands, isn't counted as a reply or a mention unless it's urgent or asks you", () => {
    const answer = (text: string): ChatEvent[] => [...events.slice(0, 2), { type: "reply", id: "s1", at: 20, file: "f", seq: 1, is_final: true, text }];
    const counted = (text: string) => inboxCount(inboxOf([project("p")], new Map([["p", answer(text)]]), HOST, ["DROdio"], after(0)));
    expect(counted(`${QUIET_MARKER}\nSign in on your phone; it's in Hands.`)).toBe(0);
    expect(counted(`${QUIET_MARKER}\n@DROdio sign in on your phone; it's in Hands.`)).toBe(0);
    expect(counted(`${QUIET_MARKER}\n${URGENT_MARKER}\nThe build is down.`)).toBe(1);
    expect(counted(`${URGENT_MARKER}\n${QUIET_MARKER}\n@DROdio the build is down.`)).toBe(1);
    expect(counted("Shipped it.")).toBe(1);
    // Only a leading marker makes a reply quiet: one quoted further down is just text.
    expect(counted(`Done. Agents mark quiet replies with\n${QUIET_MARKER}`)).toBe(1);
  });

  it("counts Yoke's notes on one message to many agents once, and none once each agent has answered", () => {
    const agents = ["fern", "basil", "sage"];
    const told: ChatEvent[] = agents.map((cook, i) => ({ type: "sent", id: `m${i}`, at: i, text: "@all I'm away tonight", to: "p", label: cook, cook, group_id: "g" }));
    const notes: ChatEvent[] = agents.map((cook, i) => ({ type: "agent_chat", id: `not-picked-up-m${i}`, at: 10 + i, from: { name: "Yoke", project: "p" }, to: { name: "you", project: "p" }, reply_to: `m${i}`, is_final: false, text: ask(`Not picked up: ${cook} is paused.`) }));
    const work: ChatEvent[] = agents.map((cook, i) => ({ type: "sent", id: `w${i}`, at: i, text: "Check the build", to: "p", label: cook, cook, author: ana }));
    const done: ChatEvent[] = agents.map((_, i) => ({ type: "reply", id: `w${i}`, at: 20 + i, file: `w${i}`, seq: null, is_final: true, text: "It passes." }));
    const count = (thread: ChatEvent[]) => inboxCount(inboxOf([project("p", agents)], new Map([["p", thread]]), HOST, ["DROdio"], { p: seenAll(thread) }));
    expect(count([...work, ...told, ...notes])).toBe(1);
    expect(count([...work, ...told, ...notes, done[0]])).toBe(1);
    expect(count([...work, ...told, ...notes, ...done])).toBe(0);
  });

  it("keeps Yoke's note that the agents are paused through its own setup message and its handoff to Plow", () => {
    const paused: ChatEvent = { type: "posted", id: "y1", at: 1, file: "agent-thread-paused-0a1b2c3d4e5f6071.md", text: ask("**Agents paused, waiting for you.**") };
    const setup: ChatEvent = { type: "sent", id: "u1", at: 2, text: "Keep improving is off.", to: "p", label: "sous", cook: "sous", unwatched: true };
    const handoff: ChatEvent = { type: "bot", id: "plow-outbox-1.md", at: 3, alias: "ops", role: "me", from: "Concierge", text: "@ops restart the runner", author: { name: "Concierge", role: "host" } };
    const answer = (thread: ChatEvent[]) => inboxOf([project("p")], new Map([["p", thread]]), HOST, ["DROdio"], {}).answer.map((i) => i.key);
    expect(answer([paused, setup])).toEqual(["y1"]);
    expect(answer([paused, handoff])).toEqual(["y1"]);
    expect(answer([paused, setup, { type: "sent", id: "h1", at: 4, text: "Go on", to: "p", label: "AD" }])).toEqual([]);
  });

  it("a question a reviewer's correction asks is listed once, as the post the chat draws, in the corrected words", () => {
    const thread: ChatEvent[] = [
      { type: "posted", id: "t", at: 1, file: "t.md", text: "_Shown before review._\n\nDeploying now." },
      { type: "posted", id: "e", at: 2, file: "e.md", text: ask("_Reviewer edit: asks first_\n\nProd or staging?\n\nReply check for msg-t.") },
    ];
    const inbox = inboxOf([project("p")], new Map([["p", thread]]), HOST, ["DROdio"], { p: { k: eventKey(thread[0]), n: 0 } });
    expect(inbox.answer.map((i) => [i.key, i.text, i.fresh ?? false])).toEqual([["t", ask("Prod or staging?"), true]]);
  });

  it("a reviewer's follow-up to a reply is listed as that reply when it asks, and not at all when it drops the question", () => {
    const shown: ChatEvent = { type: "reply", id: "m", at: 2, file: "m.md", seq: null, is_final: true, text: ask("_Shown before review._\n\nWhich account should I bill?") };
    const followUp = (text: string): ChatEvent => ({ type: "reply", id: "m", at: 3, file: "m.2.md", seq: null, is_final: true, text });
    const sent: ChatEvent = { type: "sent", id: "m", at: 1, text: "Bill it", to: "p", label: "AD" };
    const reworded = [sent, shown, followUp(ask("_Reviewer edit: names the plan_\n\nWhich plan should I bill?\n\n<!-- yoke:reviews m.md -->"))];
    const listed = inboxOf([project("p")], new Map([["p", reworded]]), HOST, ["DROdio"], { p: { k: "", n: 0 } });
    expect(listed.answer.map((i) => [i.key, i.text])).toEqual([["m", ask("Which plan should I bill?")]]);
    const dropped = [sent, shown, followUp("_Reviewer edit: no question_\n\nBilled the team.\n\n<!-- yoke:reviews m.md -->")];
    expect(inboxOf([project("p")], new Map([["p", dropped]]), HOST, ["DROdio"], { p: { k: "", n: 0 } }).answer).toEqual([]);
  });

  it("a question seen before stays seen when a second copy of its reply file comes after the cursor", () => {
    const question: ChatEvent = { type: "posted", id: "q", at: 1, file: "q.md", text: ask("Prod or staging?") };
    const inbox = inboxOf([project("p")], new Map([["p", [question, { ...question, at: 2 }]]]), HOST, ["DROdio"], { p: { k: "gone", n: 1 } });
    expect(inbox.answer.map((i) => [i.key, i.fresh ?? false])).toEqual([["q", false]]);
    // So does one a reviewer's follow-up reworded, when a second copy of the follow-up comes.
    const sent: ChatEvent = { type: "sent", id: "m", at: 1, text: "Bill it", to: "p", label: "AD" };
    const shown: ChatEvent = { type: "reply", id: "m", at: 2, file: "m.md", seq: null, is_final: true, text: ask("_Shown before review._\n\nWhich account should I bill?") };
    const followUp: ChatEvent = { type: "reply", id: "m", at: 3, file: "m.2.md", seq: null, is_final: true, text: ask("_Reviewer edit: names the plan_\n\nWhich plan should I bill?\n\n<!-- yoke:reviews m.md -->") };
    const again = inboxOf([project("p")], new Map([["p", [sent, shown, followUp, { ...followUp, at: 4 }]]]), HOST, ["DROdio"], { p: { k: "gone", n: 3 } });
    expect(again.answer.map((i) => [i.key, i.text, i.fresh ?? false])).toEqual([["m", ask("Which plan should I bill?"), false]]);
    // A follow-up after the cursor that keeps the question's words still makes it new.
    const same = { ...followUp, text: ask("_Reviewer edit: tone_\n\nWhich account should I bill?\n\n<!-- yoke:reviews m.md -->") };
    const kept = inboxOf([project("p")], new Map([["p", [sent, shown, same]]]), HOST, ["DROdio"], { p: { k: "gone", n: 2 } });
    expect(kept.answer.map((i) => [i.key, i.fresh ?? false])).toEqual([["m", true]]);
  });

  it("an answered question leaves; your own messages never count as mentions", () => {
    const answered: ChatEvent[] = [...events, { type: "sent", id: "s4", at: 60, text: "Yes, deploy. @DROdio note to self", to: "p", label: "AD" }];
    const inbox = inboxOf([project("p")], new Map([["p", answered]]), HOST, ["DROdio"], after(0));
    expect(inbox.answer).toEqual([]);
    expect(inbox.mentions.map((i) => i.key)).not.toContain("s4");
  });

  it("a project with no cursor shows nothing new, and one without a loaded thread shows nothing", () => {
    expect(inboxCount(inboxOf([project("p"), project("q")], new Map([["p", events.slice(0, 4)]]), HOST, ["DROdio"], {}))).toBe(0);
  });

  it("an answer or question from an agent a message went to is credited to that agent", () => {
    const toAtlas: ChatEvent[] = [
      { type: "sent", id: "a1", at: 10, text: "@Atlas tidy the map", to: "p", label: "Atlas", cook: "Atlas" },
      { type: "reply", id: "a1", at: 20, file: "f", seq: null, is_final: true, text: "Tidied." },
      { type: "sent", id: "a2", at: 30, text: "@Atlas and the legend?", to: "p", label: "Atlas", cook: "Atlas" },
      { type: "reply", id: "a2", at: 40, file: "g", seq: null, is_final: true, text: ask("Keep the legend on the left?") },
    ];
    const inbox = inboxOf([project("p", ["Atlas"])], new Map([["p", toAtlas]]), HOST, [], { p: { k: "", n: 0 } });
    expect(inbox.replies.map((i) => i.who)).toEqual(["Atlas"]);
    expect(inbox.answer.map((i) => i.who)).toEqual(["Atlas"]);
  });
});

describe("mentions", () => {
  it("matches the whole @-name, any case, not a longer name or an email", () => {
    expect(mentions("hi @drodio.", ["DROdio"])).toBe(true);
    expect(mentions("@DROdio", ["DROdio"])).toBe(true);
    expect(mentions("hi @DROdiox", ["DROdio"])).toBe(false);
    expect(mentions("mail x@DROdio", ["DROdio"])).toBe(false);
    expect(mentions("hi @Ana", [" "])).toBe(false);
  });
});

it("an older copy of a thread never moves a cursor back, though an event in it has a later time than the last one read", () => {
  // The second line was stamped by a clock that runs ahead.
  const said = [10, 90, 30].map((at, i): ChatEvent => ({ type: "sent", id: `m${i}`, at, text: "Hi", to: "p", label: "AD" }));
  const older = said.slice(0, 2);
  expect(isAhead(older, seenAll(said), seenAll(older))).toBe(false);
});

it("startCursors starts a project with a loaded thread after its last event, and leaves the rest", () => {
  expect(startCursors([{ id: "p" }, { id: "q" }, { id: "r" }], new Map([["p", events], ["r", []]]), { q: { k: "x", n: 1 } })).toEqual({ p: { k: "agent_chat|a1", n: 6, before: ["posted|p1", "sent|s3", "sent|s2", "reply|s1|f", "sent|s1", "sent|s0"] }, r: { k: "", n: 0 } });
  expect(startCursors([{ id: "q" }], new Map(), { q: { k: "x", n: 1 } })).toBeNull();
});

describe("a read cursor of each channel", () => {
  const said = (id: string, at: number, text = "Hello"): ChatEvent => ({ type: "sent", id, at, text, to: "p", label: "AD", author: ana });
  const thread = [said("g1", 1), said("l1", 2), said("d1", 3), said("g2", 4), said("l2", 5, "@DROdio look")];
  const channelAt = (id: string) => (id.startsWith("l") ? "c-launch" : id.startsWith("d") ? "c-design" : "general");
  const start = { k: "sent|g1", n: 0 };
  const end = { k: "sent|l2", n: 4 };
  const count = (read: Record<string, { k: string; n: number }>) => Object.fromEntries(unreadByChannel("p", thread, read, HOST, channelAt));

  it("counts each channel from its own cursor, or the project's while it has none", () => {
    expect(count({ p: start })).toEqual({ "c-launch": 2, "c-design": 1, general: 1 });
    expect(count({ p: start, "p#channel:c-launch": end })).toEqual({ "c-design": 1, general: 1 });
    expect(count({ p: start, "p#channel:c-launch": { k: "sent|d1", n: 2 } })).toEqual({ "c-launch": 1, "c-design": 1, general: 1 });
  });

  it("everything read in the project is read in a channel whose own cursor is behind", () => {
    expect(count({ p: end, "p#channel:c-launch": start })).toEqual({});
    expect(count({})).toEqual({});
  });

  it("a question read with the whole project isn't fresh again in a channel whose own cursor is behind", () => {
    const asked: ChatEvent[] = [...thread, { type: "posted", id: "l3", at: 6, file: "l", text: ask("Ship it?") }];
    const fresh = (read: Record<string, { k: string; n: number }>) =>
      inboxOf([project("p")], new Map([["p", asked]]), HOST, ["DROdio"], read, (_p, id) => channelAt(id)).answer.map((i) => [i.key, i.fresh ?? false]);
    const behind = { "p#channel:c-launch": start };
    expect(fresh({ p: start, ...behind })).toEqual([["l3", true]]);
    expect(fresh({ p: { k: "posted|l3", n: 5 }, ...behind })).toEqual([["l3", false]]);
  });

  it("the Inbox lists a mention until the channel it is in is read, whatever is read in another", () => {
    const listed = (read: Record<string, { k: string; n: number }>) =>
      inboxOf([project("p")], new Map([["p", thread]]), HOST, ["DROdio"], read, (_p, id) => channelAt(id)).mentions.map((i) => i.key);
    expect(listed({ p: start, "p#channel:general": end })).toEqual(["l2"]);
    expect(listed({ p: start, "p#channel:c-launch": end })).toEqual([]);
  });
});

describe("unreadIn", () => {
  const thread: ChatEvent[] = [
    { type: "sent", id: "s1", at: 1, text: "mine", to: "p", label: "AD" },
    { type: "reply", id: "s1", at: 2, file: "a", seq: 1, is_final: false, text: "working on it" },
    { type: "reply", id: "s1", at: 3, file: "b", seq: 2, is_final: true, text: "Done." },
    { type: "sent", id: "s2", at: 4, text: "from Ana", to: "p", label: "AD", author: ana },
    { type: "agent_chat", id: "a1", at: 5, from: { name: "fern", project: "p" }, to: { name: "AD", project: "p" }, text: "Picked it up." },
    { type: "agent_chat", id: "a2", at: 6, from: { name: "fern", project: "p" }, to: { name: "AD", project: "p" }, text: "Hired.", activity: "hired" },
    { type: "reply", id: "s2", at: 7, file: "c", seq: null, is_final: true, text: `${ROOM_MARKER}\nfor the room` },
    { type: "agent_chat", id: "a3", at: 8, from: { name: "AD", project: "p" }, to: { name: "fern", project: "p" }, text: "Ticket: tidy the map", activity: "ticket" },
  ];
  const start = { k: eventKey(thread[0]), n: 0 };

  it("chat counts others' lines the chat shows: final answers and their messages, not progress, room talk or yours", () => {
    expect(unreadIn(thread, start, HOST, "chat")).toBe(2);
  });

  it("agents counts what agents said to each other, tickets included, not hires and retirements", () => {
    expect(unreadIn(thread, start, HOST, "agents")).toBe(2);
  });

  it("your own steered lines are yours; another person's bot message counts like their message", () => {
    const steered: ChatEvent = { type: "steered", id: "st", at: 9, text: "also this", to: "p", label: "fern", cook: "fern", entered: true };
    const botByAna: ChatEvent = { type: "bot", id: "bm", at: 10, alias: "x", role: "me", from: "Ana", text: "@x look", author: ana };
    const note: ChatEvent = { type: "bot", id: "bn", at: 11, alias: "x", role: "note", from: "x", text: "status" };
    expect(unreadIn([...thread, steered], seenAll(thread), HOST, "chat")).toBe(0);
    expect(unreadIn([...thread, botByAna], seenAll(thread), HOST, "chat")).toBe(1);
    expect(unreadIn([...thread, note], seenAll(thread), HOST, "chat")).toBe(0);
  });

  it("chat doesn't count a quiet reply or post, but counts an urgent one and an ordinary answer", () => {
    const quiet: ChatEvent[] = [
      { type: "sent", id: "q1", at: 20, text: "Publish it", to: "p", label: "AD" },
      { type: "reply", id: "q1", at: 21, file: "q", seq: null, is_final: true, text: `${QUIET_MARKER}\nNeeds your phone; it's in Hands.` },
      { type: "posted", id: "q2", at: 22, file: "r", text: `${QUIET_MARKER}\nRenew the domain; it's in Hands.` },
    ];
    const from = seenAll(thread);
    expect(unreadIn([...thread, ...quiet], from, HOST, "chat")).toBe(0);
    const urgent: ChatEvent = { type: "posted", id: "q3", at: 23, file: "s", text: `${QUIET_MARKER}\n${URGENT_MARKER}\nThe site is down.` };
    const asks: ChatEvent = { type: "posted", id: "q4", at: 24, file: "t", text: `${QUIET_MARKER}\n${NEEDS_ANSWER_MARKER}\nShip now?` };
    const plain: ChatEvent = { type: "reply", id: "q1", at: 25, file: "u", seq: null, is_final: true, text: "Published." };
    expect(unreadIn([...thread, ...quiet, urgent, asks, plain], from, HOST, "chat")).toBe(3);
  });

  it("a person's message that starts with the quiet marker still counts: only agents' lines can be quiet", () => {
    const fromAna: ChatEvent = { type: "sent", id: "q5", at: 26, text: `${QUIET_MARKER}\n@DROdio please look`, to: "p", label: "AD", author: ana };
    expect(unreadIn([...thread, fromAna], seenAll(thread), HOST, "chat")).toBe(1);
    const inbox = inboxOf([project("p")], new Map([["p", [...thread, fromAna]]]), HOST, ["DROdio"], { p: seenAll(thread) });
    expect(inbox.mentions.map((i) => i.key)).toEqual(["q5"]);
  });

  it("a quiet reply the viewer read later stays read, and only what came after counts", () => {
    const quiet: ChatEvent[] = [...thread, { type: "posted", id: "q1", at: 20, file: "q", text: `${QUIET_MARKER}\nIt's in Hands.` }];
    const later: ChatEvent[] = [...quiet, { type: "reply", id: "s1", at: 21, file: "v", seq: null, is_final: true, text: "One more thing." }];
    expect(unreadIn(later, seenAll(quiet), HOST, "chat")).toBe(1);
    expect(unreadIn(later, seenAll(later), HOST, "chat")).toBe(0);
  });

  it("nothing counts without a cursor, or once all is seen", () => {
    expect(unreadIn(thread, undefined, HOST, "chat")).toBe(0);
    expect(unreadIn(thread, seenAll(thread), HOST, "chat")).toBe(0);
  });
});

it("names a mention from someone invited with no name as an invited person", () => {
  const nameless = { id: "m-x", name: "", role: "guest" as const };
  const ev: ChatEvent[] = [{ type: "sent", id: "n1", at: 10, text: "@DROdio look", to: "p", label: "AD", author: nameless }];
  const inbox = inboxOf([project("p")], new Map([["p", ev]]), HOST, ["DROdio"], { p: { k: "", n: -1 } });
  expect(inbox.mentions.map((i) => i.who)).toEqual(["Invited person"]);
});

it("names a mention from the project's owner with no name as its Owner, never Host", () => {
  const sam = { id: "m-1", name: "Sam", role: "guest" as const };
  const ev: ChatEvent[] = [{ type: "sent", id: "n2", at: 10, text: "@Sam look", to: "p", label: "AD", author: { name: "", role: "host" } }];
  const inbox = inboxOf([project("p")], new Map([["p", ev]]), sam, ["Sam"], { p: { k: "", n: -1 } });
  expect(inbox.mentions.map((i) => i.who)).toEqual(["Owner"]);
});

describe("an Inbox line that opens by naming the viewer", () => {
  const names = ["DROdio"];
  it("drops the greeting, however it is written", () => {
    for (const text of ["@DROdio, should the relay keep frames?", "DROdio: should the relay keep frames?", "drodio — should the relay keep frames?", "  @DROdio\nshould the relay keep frames?"])
      expect(withoutOwnName(text, names)).toBe("should the relay keep frames?");
    // Why they are addressed stays.
    expect(withoutOwnName("[A] @DROdio should the relay keep frames?", names)).toBe("[A] should the relay keep frames?");
    expect(withoutOwnName("[A] @DROdio", names)).toBe("[A] @DROdio");
  });
  it("keeps text that is about them, names them later, names someone else, or is only their name", () => {
    for (const text of ["DROdio is right about the relay.", "Ask @DROdio before merging.", "@DROdios, all of you", "@Ana, should the relay keep frames?", "@DROdio", "Should the relay keep frames?"])
      expect(withoutOwnName(text, names)).toBe(text);
    expect(withoutOwnName("@DROdio, merge?", [])).toBe("@DROdio, merge?");
  });
});

describe("inboxOf in a project the viewer joined", () => {
  const me = { id: "m-ana", name: "Ana", role: "guest" as const };
  const lena = { name: "Lena", role: "host" as const };
  const raj = { id: "m-raj", name: "Raj", role: "guest" as const };
  const quoting = (id: string, source = `message|${id}`) => encodeReply({ id, source, from: "Someone", text: "Quoted" });
  const sent = (id: string, at: number, text: string, author: typeof me | typeof lena | typeof raj, more = {}): ChatEvent => ({ type: "sent", id, at, text, to: "r", label: "AD", author, ...more });
  const joined = (events: ChatEvent[], from = -1) =>
    inboxOf([{ ...project("r"), joined: { viewer: me, handles: ["ana", "all"] } }], new Map([["r", events]]), HOST, ["DROdio"], { r: from < 0 ? { k: "", n: 0 } : { k: eventKey(events[from]), n: from } });
  const keys = (inbox: ReturnType<typeof joined>) => [inbox.answer, inbox.mentions, inbox.replies].map((l) => l.map((i) => [i.key, i.who]));

  it("lists mentions of them and answers to them, by who they are there, not who they are on this Mac", () => {
    const events = [
      sent("a1", 1, "Is the page live?", me),
      { type: "reply", id: "a1", at: 2, file: "f", seq: 1, is_final: true, text: "It is." } as ChatEvent,
      sent("l1", 3, "@Ana look at this", lena),
      sent("l2", 4, "@all standup now", lena),
      sent("l3", 5, "@DROdio, hello", raj),
      sent("l4", 6, "Ship it", lena),
      { type: "reply", id: "l4", at: 7, file: "g", seq: 1, is_final: true, text: "Shipped, @ana can check." } as ChatEvent,
      sent("a2", 8, "@Ana remember this", me),
    ];
    expect(keys(joined(events))).toEqual([[], [["l4", "AD"], ["l2", "Lena"], ["l1", "Lena"]], [["a1", "AD"]]]);
    expect(keys(joined(events, 7))).toEqual([[], [], []]);
  });

  it("lists a person's reply to one of their messages, once however many agents it went to, and not one to someone else", () => {
    const events = [
      sent("a1", 1, "Is the page live?", me),
      sent("l1", 2, "Not yet", lena, { context: quoting("a1"), group_id: "g" }),
      sent("l2", 2, "Not yet", lena, { context: quoting("a1"), group_id: "g" }),
      sent("r1", 3, "Why not?", raj, { context: quoting("l1") }),
      sent("a2", 4, "Adding to mine", me, { context: quoting("a1") }),
    ];
    expect(keys(joined(events))).toEqual([[], [], [["l1", "Lena"]]]);
  });

  it("doesn't list a person's reply to an agent's answer, which quotes the answer and not their message", () => {
    const events = [
      sent("a1", 1, "Is the page live?", me),
      { type: "reply", id: "a1", at: 2, file: "f", seq: 1, is_final: true, text: "It is." } as ChatEvent,
      sent("l1", 3, "Thanks", lena, { context: quoting("a1", "reply|a1|f") }),
    ];
    expect(keys(joined(events, 1))).toEqual([[], [], []]);
  });

  it("lists every agent's answer to a message that went to several, and one whose first delivery was cancelled", () => {
    const answer = (id: string, at: number, text: string): ChatEvent => ({ type: "reply", id, at, file: id, seq: 1, is_final: true, text });
    const asked = [sent("a1", 1, "Status?", me, { group_id: "g" }), sent("a2", 1, "Status?", me, { group_id: "g" }), answer("a1", 2, "Green."), answer("a2", 3, "Amber.")];
    expect(keys(joined(asked))).toEqual([[], [], [["a2", "AD"], ["a1", "AD"]]]);
    const named = [sent("l1", 1, "@Ana look", lena, { group_id: "h" }), sent("l2", 1, "@Ana look", lena, { group_id: "h" }), { type: "cancelled", id: "l1", at: 2 } as ChatEvent];
    expect(keys(joined(named))).toEqual([[], [["l2", "Lena"]], []]);
  });

  it("keeps what is new when a closed channel takes the last message they read, and others before it, out of the thread", () => {
    // The first was stamped by a clock that runs ahead: only the order of the messages counts.
    const events = [sent("c1", 90, "One", lena), sent("c2", 2, "Two", lena), sent("g1", 80, "Seen", lena), sent("c3", 4, "Three", lena)];
    const read = { r: seenAll(events) };
    const left = [events[2], sent("g2", 5, "@Ana still open", lena), sent("g3", 6, "Later", lena)];
    const found = inboxOf([{ ...project("r"), joined: { viewer: me, handles: ["ana"] } }], new Map([["r", left]]), HOST, [], read);
    expect(found.mentions.map((i) => i.key)).toEqual(["g2"]);
  });

  it("keeps what is new when a closed channel held hundreds of the last messages they read", () => {
    const closed = Array.from({ length: 300 }, (_, i) => sent(`c${i}`, 1, "In the channel", lena));
    const open = Array.from({ length: 100 }, (_, i) => sent(`g${i}`, 1, "In General", lena));
    const after = [sent("n1", 1, "@Ana still open", lena), ...Array.from({ length: 300 }, (_, i) => sent(`n${i + 2}`, 1, "Later", lena))];
    const read = { r: seenAll([...open, ...closed]) };
    const found = inboxOf([{ ...project("r"), joined: { viewer: me, handles: ["ana"] } }], new Map([["r", [...open, ...after]]]), HOST, [], read);
    expect(found.mentions.map((i) => i.key)).toEqual(["n1"]);
  });

  it("starts near the closed channel's messages, not back at the thread's start, where a mention was read", () => {
    const open = Array.from({ length: 300 }, (_, i) => sent(`g${i}`, 1, i === 10 ? "@Ana read long ago" : "In General", lena));
    const closed = Array.from({ length: 300 }, (_, i) => sent(`c${i}`, 1, "In the channel", lena));
    const read = { r: seenAll([...open, ...closed]) };
    const left = [...open, sent("n1", 1, "@Ana still open", lena)];
    const found = inboxOf([{ ...project("r"), joined: { viewer: me, handles: ["ana"] } }], new Map([["r", left]]), HOST, [], read);
    expect(found.mentions.map((i) => i.key)).toEqual(["n1"]);
  });

  it("a second copy of a reply they read, come after new messages, doesn't mark those read", () => {
    const answer = { type: "reply", id: "a1", at: 2, file: "f", seq: 1, is_final: true, text: "Green." } as ChatEvent;
    const read = { r: seenAll([sent("a1", 1, "Status?", lena), answer, sent("c1", 3, "In the channel", lena)]) };
    const left = [sent("a1", 1, "Status?", lena), answer, sent("g1", 4, "@Ana look", lena), { ...answer }];
    const found = inboxOf([{ ...project("r"), joined: { viewer: me, handles: ["ana"] } }], new Map([["r", left]]), HOST, [], read);
    expect(found.mentions.map((i) => i.key)).toEqual(["g1"]);
  });

  it("leaves out what was cancelled, and lists a question still waiting on them as the reply it is", () => {
    const events = [
      sent("a1", 1, "Ship it", me),
      { type: "reply", id: "a1", at: 2, file: "f", seq: 1, is_final: true, text: ask("Today or tomorrow?") } as ChatEvent,
      sent("l1", 3, "@Ana never mind", lena),
      sent("l2", 4, "Not that one", lena, { context: quoting("a1") }),
      { type: "cancelled", id: "l1", at: 5, deleted: true } as ChatEvent,
      { type: "cancelled", id: "l2", at: 6 } as ChatEvent,
    ];
    expect(keys(joined(events))).toEqual([[], [], [["a1", "AD"]]]);
    expect(keys(joined(events.slice(0, 2)))).toEqual([[], [], [["a1", "AD"]]]);
  });

  it("lists the answer of an Owner's own agent to them, not how the message stands, and nothing once deleted", () => {
    const bot = (id: string, at: number, role: "me" | "bot" | "note", text: string, author?: typeof me | typeof raj): ChatEvent => ({ type: "bot", id, at, alias: "finch", role, from: role === "bot" ? "finch" : "", text, ...(author ? { author } : {}) });
    const events = [
      bot("b1", 1, "me", "@finch check the page", me),
      bot("b1", 2, "note", "Waiting for Kim's Approve"),
      bot("b1", 3, "bot", "The page is fine."),
      bot("b2", 4, "me", "@finch and the footer", raj),
      bot("b2", 5, "bot", "The footer too."),
      sent("l1", 6, "@Ana my key is hunter2", lena),
    ];
    expect(keys(joined(events))).toEqual([[], [["l1", "Lena"]], [["b1", "finch"]]]);
    const deleted = (id: string) => ({ type: "cancelled", id, at: 7, deleted: true }) as ChatEvent;
    expect(keys(joined([...events, deleted("l1"), deleted("b1")]))).toEqual([[], [], []]);
  });

  it("changes nothing in the viewer's own projects: a person's reply there isn't listed", () => {
    const events: ChatEvent[] = [{ type: "sent", id: "s1", at: 1, text: "Ship it", to: "p", label: "AD" }, { ...sent("x1", 2, "Done", raj, { context: quoting("s1") }) }];
    expect(inboxOf([project("p")], new Map([["p", events]]), HOST, [], { p: { k: "", n: 0 } }).replies).toEqual([]);
  });
});

describe("a message someone else deleted", () => {
  const deleted: ChatEvent[] = [
    { type: "sent", id: "s0", at: 5, text: "Which key?", to: "p", label: "AD" },
    { type: "sent", id: "s-W1", at: 30, text: "@DROdio my key is hunter2", to: "p", label: "", author: ana },
    { type: "reply", id: "s0", at: 31, file: "server:W2", seq: null, is_final: true, text: ask("Use hunter2?") },
    { type: "cancelled", id: "s-W1", at: 40, deleted: true },
    { type: "cancelled", id: "s0/server:W2", at: 40, deleted: true },
  ];
  it("isn't in the inbox or the unread count", () => {
    const cursor = { k: eventKey(deleted[0]), n: 0 };
    const box = (events: ChatEvent[]) => inboxOf([project("p")], new Map([["p", events]]), HOST, ["DROdio"], { p: cursor });
    expect(inboxCount(box(deleted))).toBe(0);
    expect(unreadIn(deleted, cursor, HOST, "chat")).toBe(0);
    expect([...unreadByChannel("p", deleted, { p: cursor }, HOST, () => "general")]).toEqual([]);
    // Both were there before.
    expect(inboxCount(box(deleted.slice(0, 3)))).toBe(2);
  });
});

it("spells who wrote a mention as they do, from Yoke and from a chat outside it", () => {
  const author = { id: "m-d", name: "drodio", role: "guest" as const };
  const ev: ChatEvent[] = [
    { type: "sent", id: "n3", at: 10, text: "@Sam look", to: "p", label: "AD", author },
    { type: "bot", id: "b1", at: 11, alias: "grok", role: "me", text: "@Sam and here", author } as ChatEvent,
  ];
  const inbox = inboxOf([project("p")], new Map([["p", ev]]), HOST, ["Sam"], { p: { k: "", n: -1 } });
  expect(inbox.mentions.map((i) => [i.key, i.who])).toEqual([["b1", "DROdio"], ["n3", "DROdio"]]);
});
