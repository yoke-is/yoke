// A long thread's old messages are read once: a new one costs the reading of its own words, however
// many came before it (src/thread.ts `readOnce`). Each pass a new message sets off is run here on
// the whole thread, with every search of a string watched for words that were there already.
import { afterEach, expect, it, vi } from "vitest";

vi.mock("./app", () => ({ call: vi.fn(), render: vi.fn(), state: { projects: [], mode: { kind: "view" }, view: "chat" } }));

import { itemsIn } from "./attention";
import { inboxOf, seenAll } from "./inboxLogic";
import { readingsIn } from "./readingLogic";
import { asksByAsker, drawnPlaces, HOST, mergePolled, roomConversationKeys, settledAsks, turns, waitingAsksAt, type ChatEvent } from "./thread";

const MARK = "<!-- yoke:needs-answer -->";
const PICTURE = `![shot](data:image/png;base64,${"iVBORw0KGgo".repeat(50)})`;
const agent = (name: string) => ({ name, project: "p" });

/** `rounds` of everything a project's thread holds, each text carrying the word OLD. */
function longThread(rounds: number): ChatEvent[] {
  return Array.from({ length: rounds }, (_, i): ChatEvent[] => [
    { type: "sent", id: `s${i}`, at: i, text: `OLD ask ${i} ${PICTURE}`, to: "p", label: "AD" },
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
  ]).flat();
}

/** What the window asks of a thread when something new is in it. */
function passes(events: ChatEvent[], shown: ChatEvent[], cursor: ReturnType<typeof seenAll>) {
  const reachable = new Set(["wren"]);
  const { thread } = mergePolled(events, shown);
  return {
    turns: turns(thread).map((t) => t.replies.map((r) => r.text)),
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
  }
});
