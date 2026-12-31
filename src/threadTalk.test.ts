// The agents' routine records (tickets, reports, who joined) are nearly all of a long thread. The
// chat, its questions and the Inbox are worked out without them (`talkIn` in src/thread.ts).
import { expect, it, vi } from "vitest";

vi.mock("./app", () => ({ call: vi.fn(), render: vi.fn(), state: { projects: [], mode: { kind: "view" }, view: "chat" } }));

import { itemsIn } from "./attention";
import { inboxOf, seenAll, unreadIn } from "./inboxLogic";
import { asksByAsker, HOST, roomConversationKeys, settledAsks, talkIn, turns, waitingAsksAt, type ChatEvent } from "./thread";

const ASK = "<!-- yoke:needs-answer -->";
const who = (name: string, person?: boolean) => ({ name, project: "p", ...(person ? { person } : {}) });
const record = (id: string, over: object = {}) =>
  ({ type: "agent_chat", id, at: 1, from: who("wren"), to: who("AD"), activity: "report", text: `Report ${id}`, is_final: true, ...over }) as ChatEvent;
const sent = (id: string, over: object = {}): ChatEvent => ({ type: "sent", id, at: 1, text: `Message ${id}`, to: "p", label: "AD", ...over });
const answer = (id: string, text = "Done."): ChatEvent => ({ type: "reply", id, at: 2, file: `${id}.md`, seq: null, is_final: true, text });
const reachable = new Set(["wren"]);

const read = (events: ChatEvent[], cursor = seenAll([])) => ({
  turns: turns(events),
  waiting: waitingAsksAt(events, HOST, reachable).map((w) => events[w.at].id),
  settled: [...settledAsks(events)],
  asked: [...asksByAsker(events, HOST, reachable)],
  room: [...roomConversationKeys(events, HOST)],
  items: itemsIn(events, HOST, "AD", ["drodio"]),
  inbox: inboxOf([{ id: "p", name: "P", concierge: "AD", reachable }], new Map([["p", events]]), HOST, ["drodio"], { p: cursor }),
});

it("a new message looks at no routine record that was there before", () => {
  let looks = 0;
  const look = <T>(value: T) => ({ enumerable: true, get: () => (looks++, value) });
  const watched = Array.from({ length: 50 }, (_, i) => Object.defineProperties(record(`r${i}`), { at: look(1), text: look(`Report ${i}`) }));
  const before = [sent("a"), ...watched, answer("a"), sent("b")];
  read(before);
  looks = 0;
  read([...before, answer("b", `${ASK}\nShip it?`)], seenAll(before));
  expect(looks).toBe(0);
});

it("says the same with routine records between the messages as without", () => {
  const talk = [
    sent("a"), answer("a", `${ASK}\nWhich one?`), { type: "posted", id: "q", at: 3, file: "q.md", text: `${ASK}\nMerge it?` },
    { type: "posted", id: "s", at: 4, file: "s.md", text: "<!-- yoke:resolved msg-q -->\nNever mind." }, answer("a", "<!-- yoke:room-conversation -->\nHi."),
  ] as ChatEvent[];
  const mixed = talk.flatMap((e, i) => [record(`x${i}`), e, record(`y${i}`, { activity: "ticket" })]);
  expect(read(mixed)).toEqual(read(talk));
  expect(read(talk).waiting).toEqual(["a"]);
  // Where each waits is its place in the thread asked about, not among the messages alone.
  expect(waitingAsksAt(mixed, HOST, reachable).map((w) => w.at)).toEqual([4]);
});

it("keeps a record that asks the person, or that another event is about", () => {
  const asks = record("asks", { text: `${ASK}\nMay I?` });
  const reply = record("reply", { reply_to: "m" });
  const inThread = record("in-thread", { thread: "t1" });
  const byPerson = record("by-person", { from: who("DROdio", true) });
  const named = record("named");
  const about = record("about", { activity: undefined, reply_to: "named" });
  const plain = record("plain");
  const { talk, at } = talkIn([asks, reply, inThread, byPerson, named, plain, about]);
  expect(talk).toEqual([asks, reply, inThread, byPerson, named, about]);
  expect(at).toEqual([0, 1, 2, 3, 4, 6]);
  expect(talkIn(talk).talk).toBe(talk);
  expect(read([plain, asks]).waiting).toEqual(["asks"]);
});

it("the Inbox still lists a new report that mentions the viewer, and marks only a new question fresh", () => {
  const old = [record("r0"), { type: "posted", id: "q0", at: 1, file: "q0.md", text: `${ASK}\nOld one?` } as ChatEvent, record("r1")];
  const now = [...old, record("r2", { text: "@drodio the build is red" }), { type: "posted", id: "q1", at: 2, file: "q1.md", text: `${ASK}\nNew one?` } as ChatEvent];
  const { inbox } = read(now, seenAll(old));
  expect(inbox.mentions.map((i) => i.key)).toEqual(["r2"]);
  expect(inbox.answer.map((i) => [i.key, !!i.fresh])).toEqual([["q1", true], ["q0", false]]);
});

it("works out what waits once for the chat and the Inbox", () => {
  let looks = 0;
  const ask = Object.defineProperty({ type: "posted", id: "q", at: 1, file: "q.md" }, "text", { enumerable: true, get: () => (looks++, `${ASK}\nMerge it?`) }) as ChatEvent;
  const events = [record("r"), ask];
  const { talk } = talkIn(events);
  waitingAsksAt(events, HOST, reachable);
  looks = 0;
  expect(waitingAsksAt(talk, HOST, reachable).map((w) => w.at)).toEqual([0]);
  expect(looks).toBe(0);
});

it("a saved note that an agent's request may not have arrived is no post, question or news to anyone", () => {
  const note = { type: "posted", id: "n", at: 2, file: "agent-uncertain-01REQUEST.md", text: "<!-- yoke:urgent -->\nYoke could not confirm delivery of this agent request." } as ChatEvent;
  const { turns: drawn, items, waiting } = read([sent("a"), note]);
  expect(drawn.map((t) => t.id)).toEqual(["a"]);
  expect([items, waiting]).toEqual([[], []]);
  expect(unreadIn([sent("a"), note], seenAll([sent("a")]), HOST, "chat")).toBe(0);
  // Any other post still is one, whatever it says.
  const post = { ...note, file: "note.md" } as ChatEvent;
  expect(turns([post]).map((t) => t.id)).toEqual(["n"]);
  expect(unreadIn([sent("a"), post], seenAll([sent("a")]), HOST, "chat")).toBe(1);
});

const DELIVERY = "Yoke couldn't confirm that AD got this message. It may have arrived: check before sending it again.";
// As Yoke wrote it until now, marked urgent, and as it writes it.
it.each([`<!-- yoke:urgent -->\n${DELIVERY}`, DELIVERY])("Yoke's note that a message may not have arrived is no post, question or news to anyone", (text) => {
  const note = { type: "posted", id: "n", at: 2, file: "send-unconfirmed-a.md", text: `${text} @drodio` } as ChatEvent;
  const after = read([sent("a"), note, answer("a"), sent("b")]);
  expect(after.turns.map((t) => [t.id, t.unconfirmed])).toEqual([["a", "n"], ["b", undefined]]);
  expect(after.items.map((i) => i.key)).toEqual(["reply|a|a.md"]);
  expect([after.waiting, after.inbox.answer, after.inbox.mentions]).toEqual([[], [], []]);
  expect(unreadIn([sent("a"), note], seenAll([sent("a")]), HOST, "chat")).toBe(0);
  // The Concierge's own post still is one, whatever it says.
  expect(turns([{ ...note, file: "note.md" } as ChatEvent]).map((t) => t.posted)).toEqual([true]);
});

it("the message keeps the note whichever way the thread was read first", () => {
  const events = [sent("a"), { type: "posted", id: "n", at: 2, file: "send-unconfirmed-a.md", text: DELIVERY }] as ChatEvent[];
  const { talk } = talkIn(events);
  expect(talkIn(talk).talk).toBe(talk);
  turns(talk);
  expect(turns(events)[0].unconfirmed).toBe("n");
});

it("the host's message that quotes their iMessage and may not have arrived is read as both", () => {
  const quoting = { ...sent("a"), text: "<!-- yoke:imessage quoted Private. -->\nWhy now?" } as ChatEvent;
  const note = { type: "posted", id: "n", at: 2, file: "send-unconfirmed-a.md", text: DELIVERY } as ChatEvent;
  expect(turns([quoting, note])[0]).toMatchObject({ text: "Why now?", quotesImessage: true, unconfirmed: "n" });
});
