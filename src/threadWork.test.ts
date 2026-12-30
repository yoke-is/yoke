// A long thread's old messages are read once: a new one costs the reading of its own words, however
// many came before it (src/thread.ts `readOnce`). Each pass a new message sets off is run here on
// the whole thread, with every search of a string watched for words that were there already.
import { afterEach, expect, it, vi } from "vitest";

vi.mock("./app", () => ({ call: vi.fn(), render: vi.fn(), state: { projects: [], mode: { kind: "view" }, view: "chat" } }));

import { itemsIn } from "./attention";
import { hostOnlyIds } from "./imessageLogic";
import { inboxOf, seenAll } from "./inboxLogic";
import { readingsIn } from "./readingLogic";
import { readOnce } from "./readOnce";
import { asksByAsker, drawnPlaces, HOST, mergePolled, takePolled, roomConversationKeys, settledAsks, turns, waitingAsksAt, type ChatEvent } from "./thread";

const MARK = "<!-- yoke:needs-answer -->";
const PICTURE = `![shot](data:image/png;base64,${"iVBORw0KGgo".repeat(50)})`;
const agent = (name: string) => ({ name, project: "p" });

const preview = (over: object) => `\`\`\`preview\n${JSON.stringify({ id: "landing", url: "http://localhost:3000/", title: "OLD page", ...over })}\n\`\`\``;

/** `rounds` of everything a project's thread holds, each text carrying the word OLD. */
function longThread(rounds: number): ChatEvent[] {
  return Array.from({ length: rounds }, (_, i): ChatEvent[] => [
    { type: "sent", id: `s${i}`, at: i, text: `OLD ask ${i} ${PICTURE}`, to: "p", label: "AD" },
    { type: "sent", id: `i${i}`, at: i, text: `<!-- yoke:imessage {"chat":"c","message":"m${i}"} Private. -->\nOLD iMessage ${i}`, to: "p", label: "AD" },
    { type: "sent", id: `k${i}`, at: i, text: `<!-- yoke:imessage quoted Private. -->\nOLD quoting ${i}`, to: "p", label: "AD" },
    { type: "sent", id: `g${i}`, at: i, text: `OLD guest's ask ${i}`, to: "p", label: "AD", author: { name: "Sam", role: "guest", id: "u_sam" } },
    { type: "agent_chat", id: `t${i}`, at: i, from: agent("AD"), to: agent("wren"), activity: "ticket", text: `OLD ticket ${i}` },
    { type: "agent_chat", id: `r${i}`, at: i, from: agent("wren"), to: agent("AD"), activity: "report", text: `OLD report ${i} \`code\`` },
    { type: "reply", id: `s${i}`, at: i, file: `s${i}.md`, seq: null, is_final: true, text: `_Shown before review._\n\nOLD answer ${i} ${PICTURE}` },
    { type: "reply", id: `s${i}`, at: i, file: `e${i}.md`, seq: null, is_final: true, text: `_Reviewer edit: OLD note_\n\nOLD edited ${i}\n\n<!-- yoke:reviews s${i}.md -->` },
    { type: "reply", id: `g${i}`, at: i, file: `g${i}.md`, seq: null, is_final: true, text: `OLD now\n\n_Reviewer edit: OLD note_\n\n**Original reply**\n\nOLD before` },
    { type: "posted", id: `p${i}`, at: i, file: `p${i}.md`, text: `_Shown before review._\n\nOLD post ${i} ${PICTURE}` },
    { type: "posted", id: `q${i}`, at: i, file: `q${i}.md`, text: `${MARK}\n_Reviewer edit: OLD note_\n\nOLD question ${i}?\n\nReply check for msg-p${i}.` },
    { type: "posted", id: `x${i}`, at: i, file: `x${i}.md`, text: `<!-- yoke:resolved msg-q${i} -->\nOLD settled ${i}` },
    { type: "posted", id: `n${i}`, at: i, file: `n${i}.md`, text: `${MARK}\nOLD plain question ${i}?` },
    { type: "posted", id: `y${i}`, at: i, file: `y${i}.md`, text: `<!-- yoke:resolved msg-n${i} -->\nOLD settled too ${i}` },
    { type: "posted", id: `f${i}`, at: i, file: `f${i}.md`, text: `OLD first\n\n_Reviewer edit: OLD note_\n\n**Original reply**\n\nOLD before` },
    { type: "posted", id: `d${i}`, at: i, file: `yoke-preview/${i}.json`, text: preview({ url: `https://built${i}.example.test/`, publishedFrom: "http://localhost:3000/" }) },
    { type: "posted", id: `l${i}`, at: i, file: `l${i}.md`, text: `OLD page:\n\n${preview({})}` },
  ]).flat();
}

/** What the window asks of a thread when something new is in it. */
function passes(events: ChatEvent[], shown: ChatEvent[], cursor: ReturnType<typeof seenAll>) {
  const reachable = new Set(["wren"]);
  const { thread } = mergePolled(events, shown);
  return {
    turns: turns(thread).map((t) => t.replies.map((r) => r.text)),
    hostOnly: hostOnlyIds(thread).size,
    places: drawnPlaces(thread).length,
    settled: settledAsks(thread).size,
    waiting: waitingAsksAt(thread, HOST, reachable).map((w) => w.ask.id),
    asked: [...asksByAsker(thread, HOST, reachable).keys()],
    room: roomConversationKeys(thread, HOST).size,
    items: itemsIn(thread, HOST, "AD", ["drodio"]).length,
    readings: readingsIn(thread, { ids: new Set(["yoke-1"]), epic: () => false }, "p").size,
    inbox: inboxOf([{ id: "p", name: "P", concierge: "AD", reachable }], new Map([["p", thread]]), HOST, ["drodio"], { p: cursor }).replies.length,
  };
}

afterEach(() => vi.restoreAllMocks());

/** Every string searched, split or matched while `work` runs. */
function searched(work: () => void): string[] {
  const seen: string[] = [];
  const watch = (on: object, name: string, subject: (self: unknown, args: unknown[]) => unknown) => {
    const real = (on as Record<string, (...a: unknown[]) => unknown>)[name];
    vi.spyOn(on as never, name as never).mockImplementation(function (this: unknown, ...args: unknown[]) {
      const s = subject(this, args);
      if (typeof s === "string" || s instanceof String) seen.push(String(s));
      return Reflect.apply(real, this, args);
    } as never);
  };
  for (const name of ["includes", "indexOf", "replace", "split", "match", "matchAll", "search"]) watch(String.prototype, name, (self) => self);
  for (const name of ["exec", "test"]) watch(RegExp.prototype, name, (_, [s]) => s);
  work();
  vi.restoreAllMocks();
  return seen;
}

const arrivals: [string, ChatEvent][] = [
  ["an answer", { type: "reply", id: "s1", at: 9e9, file: "new.md", seq: null, is_final: true, text: `NEW ${MARK}` }],
  ["a post with a picture", { type: "posted", id: "new", at: 9e9, file: "new.md", text: `NEW ${PICTURE}` }],
  ["an agent's report", { type: "agent_chat", id: "new", at: 9e9, from: agent("wren"), to: agent("AD"), activity: "report", text: "NEW report" }],
];

it.each(arrivals)("%s costs a reading of its own words, not of the thread's", (_, arrival) => {
  const cost = (rounds: number) => {
    const before = longThread(rounds);
    const cursor = seenAll(before);
    passes(before, before, cursor);
    const reads = searched(() => passes([...before, { ...arrival }], before, cursor));
    expect(reads.filter((s) => s.includes("OLD")).slice(0, 3).map((s) => s.slice(0, 80))).toEqual([]);
    expect(reads.some((s) => s.includes("NEW"))).toBe(true);
    return reads.filter((s) => s.includes("NEW")).length;
  };
  // Ten times the thread, the same work.
  expect(cost(200)).toBe(cost(20));
});

it("a whole answer, as a joined room and the web app give, costs no more", () => {
  const before = longThread(20);
  const cursor = seenAll(before);
  passes(before, before, cursor);
  const answer = { events: structuredClone([...before, arrivals[1][1]]), errors: [], cursor: null, full: true };
  const reads = searched(() => passes(takePolled(undefined, undefined, answer, before).copy!, before, cursor));
  expect(reads.filter((s) => s.includes("OLD")).slice(0, 3).map((s) => s.slice(0, 80))).toEqual([]);
  expect(reads.some((s) => s.includes("NEW"))).toBe(true);
});

it("a whole answer keeps an event only while it says the same, and each of two alike once", () => {
  const line = (text: string): ChatEvent => ({ type: "bot", id: "b", at: 1, role: "bot", alias: "arci", text } as ChatEvent);
  const shown = [line("one"), line("one"), line("two")];
  const { copy } = takePolled(undefined, undefined, { events: [line("one"), line("one"), line("three")], errors: [], cursor: null, full: true }, shown);
  expect(copy![0]).toBe(shown[0]);
  expect(copy![1]).toBe(shown[1]);
  expect(copy![2]).toEqual(line("three"));
});

it("who is named is asked again when the viewer's handles change", () => {
  const thread: ChatEvent[] = [{ type: "sent", id: "m", at: 1, text: "@ana please look", to: "p", label: "AD", author: { name: "Sam", role: "guest", id: "u_sam" } }];
  const named = (me: string[]) => itemsIn(thread, HOST, "AD", me).map((i) => !!i.mentionsYou);
  expect(named(["drodio"])).toEqual([false]);
  expect(named(["ana"])).toEqual([true]);
  expect(named(["drodio"])).toEqual([false]);
});

it("what is kept answers as a first reading does", () => {
  const before = longThread(3);
  const cursor = seenAll(before);
  passes(before, before, cursor);
  for (const [, arrival] of arrivals) {
    const kept = passes([...before, arrival], before, cursor);
    expect(kept).toEqual(passes(structuredClone([...before, arrival]), [], cursor));
    expect(kept.turns.flat()).toContain("OLD edited 2");
    expect(kept.turns.flat()).toContain(`${MARK}\nOLD question 2?`);
    expect(kept.turns.flat()).toContain("OLD now");
    // The page's card opens the newest build of it.
    expect(kept.turns.flat().filter((t) => t.startsWith("OLD page:")).every((t) => t.includes("https://built2.example.test/"))).toBe(true);
  }
});

it("a page's card opens a newer build once one is published", () => {
  const published = (n: number): ChatEvent => ({ type: "posted", id: `d${n}`, at: n, file: `yoke-preview/${n}.json`, text: preview({ url: `https://build${n}.example.test/`, publishedFrom: "http://localhost:3000/" }) });
  const thread: ChatEvent[] = [{ type: "posted", id: "l", at: 0, file: "l.md", text: preview({}) }, published(1)];
  const card = (events: ChatEvent[]) => turns(events).find((t) => t.id === "l")!.replies[0].text;
  expect(card(thread)).toContain("https://build1.example.test/");
  expect(card([...thread, published(2)])).toContain("https://build2.example.test/");
});

it("a text still being read is kept while newer ones come and go, and an old one isn't", () => {
  const e = {};
  const read = vi.fn((text: string) => text.length);
  for (let n = 1; n <= 10; n++) { readOnce(e, "its own words", "length", read); readOnce(e, `build ${n}`, "length", read); }
  expect(read.mock.calls.filter(([text]) => text === "its own words")).toHaveLength(1);
  readOnce(e, "build 1", "length", read);
  expect(read.mock.calls.filter(([text]) => text === "build 1")).toHaveLength(2);
});
