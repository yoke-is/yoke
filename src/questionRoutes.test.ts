import { describe, expect, it, vi } from "vitest";

const { state } = vi.hoisted(() => ({ state: { mode: { kind: "view" }, view: "chat", projects: [], selected: null, role: "host" } }));
vi.mock("./app", () => ({ call: vi.fn(async () => {}), select: vi.fn(), setMode: vi.fn(), setView: vi.fn(), showNotice: vi.fn(), inboxShown: vi.fn(), state }));
vi.mock("./components/toast", () => ({ toast: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
const { Attention, itemsIn } = await import("./attention");
import { encodeCardChat } from "./cardChatLogic";
import { inboxCount, inboxOf } from "./inboxLogic";
import { encodeReply } from "./replyLogic";
import { answersIn, canGiveBack, canTake, routeWhy, routeWords, type RouteEvent } from "./questionRoutes";
import { HOST, waitingAsks, type Author, type ChatEvent } from "./thread";

const HOUR = 3_600_000;
const priya: Author = { id: "m7", name: "Priya", role: "guest" };
const namesake: Author = { id: "m3", name: "Priya", role: "guest" };
const asked: ChatEvent = { type: "posted", id: "q", at: 10, file: "q.md", text: "<!-- yoke:needs-answer -->\nWhich?" };
const p7 = { id: "m7", name: "Priya" }, dana = { id: "host", name: "Dana" };
const one: RouteEvent = { type: "route", id: "q", file: null, at: 11, rev: 1, waiting_on: [p7], why: { rule: "accountable", ref: "epic-ab12" }, since: 11, returns_at: 11 + 4 * HOUR, approval: null, ended: null };
const back: RouteEvent = { ...one, at: 11 + 4 * HOUR, rev: 2, waiting_on: [p7, dana], why: { rule: "timeout" }, returns_at: null };
const taken: RouteEvent = { ...one, at: 20, rev: 2, waiting_on: [dana], why: { rule: "taken" }, since: 20, returns_at: null };
const held: RouteEvent = { ...one, at: 20, rev: 2, returns_at: null, approval: { by: "m7", since: 20 } };
const ended: RouteEvent = { ...one, at: 30, rev: 3, waiting_on: [], returns_at: null, ended: { by: "m7", how: "answered" } };
const said = (author: Author): ChatEvent => ({ type: "sent", id: "s", at: 15, text: "Morning.", to: "p", label: "AD", author });
const waits = (events: ChatEvent[], who: Author) => waitingAsks(events, who, new Set()).map((e) => e.id);

describe("whom a question waits on", () => {
  it("waits on the person named alone, by id, until the Owner's app says otherwise", () => {
    expect([HOST, priya, namesake].map((v) => waits([asked, one], v))).toEqual([[], ["q"], []]);
    // A message that isn't an answer leaves it open.
    expect(waits([asked, one, said(priya)], priya)).toEqual(["q"]);
    expect([HOST, priya].map((v) => waits([asked, one, said(HOST), back], v))).toEqual([["q"], ["q"]]);
    expect([HOST, priya].map((v) => waits([asked, one, taken], v))).toEqual([["q"], []]);
    expect([HOST, priya].map((v) => waits([asked, one, held, ended], v))).toEqual([[], []]);
  });
  it("goes by the highest rev, whatever order the lines came in", () => {
    expect(waits([asked, taken, one], HOST)).toEqual(["q"]);
  });
  it("waits on everyone, as before, when no line says whom", () => {
    expect([HOST, priya].map((v) => waits([asked], v))).toEqual([["q"], ["q"]]);
    expect(waits([asked, said(HOST)], HOST)).toEqual([]);
  });
});

describe("what it says", () => {
  it("names who it waits on, and why", () => {
    expect(routeWords(one, HOST)).toBe("Waiting on Priya");
    expect(routeWords(one, priya)).toBe("Waiting on you");
    expect(routeWords(back, HOST)).toBe("Waiting on Priya and you");
    expect(routeWords(back, namesake)).toBe("Waiting on Priya and Dana");
    expect(routeWords(held, HOST)).toBe("Priya answered. Waiting on you to approve");
    expect(routeWords(held, priya)).toBe("You answered. Waiting on the Owner to approve");
    expect(routeWords(ended, HOST)).toBeUndefined();
    expect(routeWhy(one)).toBe("Accountable for epic-ab12");
    expect(routeWhy({ ...one, why: { rule: "of a later version" } })).toBe("");
  });
  it("offers the Owner alone to take it, and to hand it back", () => {
    expect([one, back, held, taken, ended].map((r) => canTake(r, HOST))).toEqual([true, true, true, false, false]);
    expect(canTake(one, priya)).toBe(false);
    expect([one, taken].map((r) => canGiveBack(r, HOST))).toEqual([false, true]);
  });
});

describe("answering", () => {
  const quote = encodeReply({ id: "q", source: "posted|q", from: "AD", text: "Which?" });
  it("says which question a reply answers only while it is open and waits on someone named", () => {
    expect(answersIn([asked, one], quote)).toEqual({ id: "q", file: null });
    expect(answersIn([asked], quote)).toBeUndefined();
    expect(answersIn([asked, one, ended], quote)).toBeUndefined();
    expect(answersIn([asked, one], undefined)).toBeUndefined();
  });
  it("counts words typed in the question's Inbox card, but not the card's talk moved to the chat", () => {
    const card = (more = {}) => encodeCardChat({ card: "ask:p:q", about: "Which?", ...more });
    expect(answersIn([asked, one], card())).toEqual({ id: "q", file: null });
    expect(answersIn([asked, one, ended], card())).toBeUndefined();
    expect(answersIn([asked, one], card({ moved: ["s#0"] }))).toBeUndefined();
    expect(answersIn([asked, one], encodeCardChat({ card: "task:p:q", about: "Which?" }))).toBeUndefined();
  });
});

describe("the Inbox", () => {
  const box = (events: ChatEvent[], who: Author) => inboxOf([{ id: "p", name: "P", concierge: "AD", reachable: new Set() }], new Map([["p", events]]), who, [], {});
  it("lists what waits on others apart, in no count, until it comes back", () => {
    const now = box([asked, one], HOST);
    expect([now.answer.length, now.others.map((i) => i.key), inboxCount(now)]).toEqual([0, ["q"], 0]);
    const later = box([asked, one, back], HOST);
    expect([later.answer.map((i) => i.key), later.others.length, inboxCount(later)]).toEqual([["q"], 0, 1]);
    expect(box([asked, one], priya).answer.map((i) => i.key)).toEqual(["q"]);
    // Its answer waits for the Owner to approve it, which the Inbox lists with the requests.
    expect(box([asked, one, held], HOST).others).toEqual([]);
    expect(box([asked, one, held], namesake).others.length).toBe(1);
    expect(box([asked, one, held, ended], HOST).others).toEqual([]);
  });
});

describe("telling people", () => {
  const away = { looking: false, inFront: false, now: 100_000 };
  it("tells the person asked, and the Owner once it comes back", () => {
    expect(itemsIn([asked, one], HOST)).toEqual([]);
    expect(itemsIn([asked, one], priya).map((i) => i.key)).toEqual(["posted|q"]);
    expect(itemsIn([asked, one, back], HOST).map((i) => i.key)).toEqual(["route|posted|q|2"]);
    expect(itemsIn([asked, one, taken], HOST)).toEqual([]);
    expect(itemsIn([asked, one, ended], priya)).toEqual([]);
  });
  it("tells no one twice when the question came before its line, and stops counting it for others", () => {
    const see = (a: InstanceType<typeof Attention>, events: ChatEvent[], who: Author) => [a.observe("p", events, who, away)?.body, a.count()];
    const theirs = new Attention(), ours = new Attention();
    for (const [a, who] of [[theirs, priya], [ours, HOST]] as const) {
      expect(see(a, [], who)).toEqual([undefined, 0]);
      expect(see(a, [asked], who)).toEqual(["Which?", 1]);
    }
    expect(see(theirs, [asked, one], priya)).toEqual([undefined, 1]);
    expect(see(ours, [asked, one], HOST)).toEqual([undefined, 0]);
    expect(see(ours, [asked, one, back], HOST)).toEqual(["Which?", 1]);
    expect(see(theirs, [asked, one, back], priya)).toEqual([undefined, 1]);
    expect(see(ours, [asked, one, back, ended], HOST)).toEqual([undefined, 0]);
  });
  it("tells no one of a question for another agent, when it is asked or when it comes back", () => {
    const known = { leads: ["Dragon"], agents: [], viewer: [] };
    const told = (text: string, who: Author, after: ChatEvent[]) => {
      const a = new Attention();
      a.observe("p", [], who, { ...away, known });
      return [a.observe("p", [{ ...asked, text } as ChatEvent, ...after], who, { ...away, known })?.body, a.count()];
    };
    const theirs = "<!-- yoke:needs-answer -->\nFor Dragon: Ship it?", people = "<!-- yoke:needs-answer -->\nShip it?";
    expect([told(theirs, priya, [one]), told(theirs, HOST, [one, back])]).toEqual([[undefined, 0], [undefined, 0]]);
    expect([told(people, priya, [one]), told(people, HOST, [one, back])]).toEqual([["Ship it?", 1], ["Ship it?", 1]]);
  });
});
