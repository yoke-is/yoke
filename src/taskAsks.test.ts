import { beforeEach, expect, it, vi } from "vitest";
import { setAnswered } from "./answeredAsks";
import { dropTaskAsks, forgetTaskAsks, noteNeeds, openAsksIn, stillAsked, taskAsksVersion } from "./taskAsks";
import { HOST, type ChatEvent } from "./thread";

const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });
beforeEach(() => { store.clear(); forgetTaskAsks(); });

const MIN = 60_000;
const IDS = ["y-1", "y-2", "y-3"];
const read = (min: number, ...needs: string[]) => noteNeeds("p", new Set(needs), IDS, min * MIN);
/** Yoke open from `from` to `to`, reading once a minute. */
const watch = (from: number, to: number, ...needs: string[]) => { for (let min = from; min <= to; min++) read(min, ...needs); };
const ask = (min: number, text: string, more: object = {}) => ({ type: "posted", id: "m", at: min * MIN, file: "m.md", text: `<!-- yoke:needs-answer -->\n${text}`, ...more }) as ChatEvent;
/** A label first seen at `min`, two minutes after Yoke began to read. */
const label = (min: number, ...needs: string[]) => { read(min - 2); read(min, ...needs); };
/** The label seen off at `min`, and still off once that is final. */
const off = (min: number) => { read(min); read(min + 2); };
const over = (min: number, text: string, more: object = {}) => stillAsked("p", [ask(min, text, more)]).length === 0;

it("is over only for a question asked while its task needed the person", () => {
  read(98);
  watch(100, 200, "y-1");
  expect(over(150, "**A decision (task-1):** A or B?")).toBe(false);
  off(300);
  expect(over(150, "**A decision (task-1):** A or B?")).toBe(true);
  // Asked just before the label was read.
  expect(over(99, "task-1 needs you")).toBe(true);
  // From before it needed them, or after Yoke last saw it did: maybe about something else.
  expect(over(90, "I started task-1. Which region?")).toBe(false);
  expect(over(250, "task-1 is done. Ship it?")).toBe(false);
  expect(over(150, "Which logo?")).toBe(false);
});

it("goes on waiting when the task is only named in passing, or beside another", () => {
  label(100, "y-1");
  off(200);
  expect(over(100, "GitHub's sign-in stopped working. Please sign in.\n\nThis settles task-1 too.")).toBe(false);
  expect(over(100, "task-1 and task-3: which first?")).toBe(false);
  expect(over(100, "task-1 needs you", { type: "agent_chat", from: { project: "p", name: "a" }, to: { project: "p", name: "b" } })).toBe(false);
});

it("waits again when the task needs them again, and a tracker change settles nothing", () => {
  label(100, "y-1");
  off(200);
  label(300, "y-1");
  expect(over(100, "task-1 needs you")).toBe(false);
  off(400);
  // Both times are over, and so is what was asked in either.
  expect(over(100, "task-1 needs you")).toBe(true);
  expect(over(300, "task-1 needs you")).toBe(true);
  expect(over(250, "task-1 needs you")).toBe(false);
  read(450, "y-1");
  dropTaskAsks("p");
  off(500);
  expect(over(450, "task-1 needs you")).toBe(false);
});

it("remembers across a restart, and counts nothing it wasn't open to see", () => {
  label(100, "y-1");
  forgetTaskAsks();
  expect(over(100, "task-1 needs you")).toBe(false);
  off(900);
  expect(over(100, "task-1 needs you")).toBe(true);
  expect(over(500, "task-1 needs you: ship it?")).toBe(false);
});

// Two real messages and the label between them: an agent asked for a go-ahead, took needs-you off ten
// minutes later, and forty seconds after that asked again with pictures. The go-ahead came later still.
it("keeps a question whose label went while the go-ahead was still owed", () => {
  const first = ask(100, "**The blog's box is built and needs your go to switch on.** It's task-1.\n\nShall I switch it on?", { id: "first" });
  const again = ask(110.65, "**Here's how the blog's box looks** (task-1, not live yet).\n\nPick A or B.", { id: "again" });
  label(100, "y-1");
  read(109.9, "y-1");
  read(110);
  expect(stillAsked("p", [first])).toEqual([first]);
  read(111.9);
  expect(stillAsked("p", [first])).toEqual([first]);
  read(112);
  expect(stillAsked("p", [again, first])).toEqual([again, first]);
  // The second question is settled too.
  expect(stillAsked("p", [first])).toEqual([]);
  // What doesn't keep it: a question about another task that mentions this one, one asked long
  // after, or one from before.
  const passing = ask(111, "task-2: which logo?\n\ntask-1 shipped yesterday."), later = ask(500, "task-1: which color?"), before = ask(50, "task-1: which color?");
  expect(stillAsked("p", [later, passing, first, before])).toEqual([later, passing, before]);
});

it("counts the time from when the label was first seen off, not last seen on", () => {
  label(100, "y-1");
  read(110);
  expect(over(100, "task-1 needs you")).toBe(false);
  read(111);
  expect(over(100, "task-1 needs you")).toBe(false);
  read(112);
  expect(over(100, "task-1 needs you")).toBe(true);
});

it("a label that goes and comes back starts the time again", () => {
  read(98);
  watch(100, 109, "y-1");
  read(110);
  read(111, "y-1");
  read(112.5);
  expect(over(105, "task-1 needs you")).toBe(false);
  read(114.5);
  expect(over(105, "task-1 needs you")).toBe(true);
});

it("has a new version whenever a question may be over or wait again, and only then", () => {
  const news = (f: () => void) => { const was = taskAsksVersion("p"); f(); return taskAsksVersion("p") !== was; };
  for (const [min, needs] of [[98, []], [100, ["y-1"]], [200, []], [202, []]] as const) noteNeeds("p", new Set(needs), ["y-1"], min * MIN);
  expect(over(100, "task-1 and task-2: which first?")).toBe(true);
  // Another task the question names comes to light.
  expect(news(() => read(203))).toBe(true);
  expect(over(100, "task-1 and task-2: which first?")).toBe(false);
  expect(news(() => read(204))).toBe(false);
  expect(news(() => read(205, "y-1"))).toBe(true);
  expect(news(() => read(206))).toBe(false);
  expect(news(() => read(208))).toBe(true);
});

it("starts the time again after a restart too, when the label had come back", () => {
  label(100, "y-1");
  read(101.5);
  read(101.7, "y-1");
  forgetTaskAsks();
  read(900);
  expect(over(100, "task-1 needs you")).toBe(false);
});

it("remembers across a restart when the label went off", () => {
  label(100, "y-1");
  read(100.1);
  forgetTaskAsks();
  read(102);
  read(102.2);
  expect(over(100, "task-1 needs you")).toBe(true);
});

it("keeps a question asked while Yoke was closed, though the task needed the person before and after", () => {
  label(0, "y-1");
  forgetTaskAsks();
  watch(400, 409, "y-1");
  watch(410, 413);
  expect(over(100, "task-1: which color?")).toBe(false);
  // What was asked while it was open, on either side, is over.
  expect(over(0, "task-1 needs you")).toBe(true);
  expect(over(405, "task-1 needs you")).toBe(true);
});

it("keeps one asked while its window was hidden, which stops the reads too", () => {
  label(0, "y-1");
  read(2.1, "y-1");
  off(3);
  expect(over(0.05, "task-1: which color?")).toBe(false);
  expect(over(0, "task-1 needs you")).toBe(true);
});

it("is over for one asked between two reads no further apart than the label must stay off", () => {
  label(0, "y-1");
  read(2, "y-1");
  read(4, "y-1");
  off(5);
  expect(over(1, "task-1 needs you")).toBe(true);
});

it("keeps a question from before Yoke closed while one asked since about its task waits", () => {
  const first = ask(0, "task-1: A or B?", { id: "first" }), closed = ask(100, "task-1: which color?", { id: "closed" });
  const after = ask(411, "task-1: ship it?", { id: "after" });
  label(0, "y-1");
  forgetTaskAsks();
  watch(400, 409, "y-1");
  watch(410, 413);
  expect(stillAsked("p", [closed, first])).toEqual([closed, first]);
  expect(stillAsked("p", [after, first])).toEqual([after, first]);
  expect(stillAsked("p", [first])).toEqual([]);
});

it("starts the two minutes again when Yoke closed during them, since the label may have come back", () => {
  label(100, "y-1");
  read(101);
  forgetTaskAsks();
  read(900);
  expect(over(100, "task-1 needs you")).toBe(false);
  read(901);
  expect(over(100, "task-1 needs you")).toBe(false);
  read(902);
  expect(over(100, "task-1 needs you")).toBe(true);
});

it("reaches back from a label first seen, but not past the first read after a gap", () => {
  label(0, "y-1");
  read(10, "y-1");
  read(11, "y-1", "y-2");
  off(12);
  // An agent's question makes Yoke read the tasks seconds later, even with its window hidden.
  expect(over(9.9, "task-1: which color?")).toBe(false);
  expect(over(10, "task-1 needs you")).toBe(true);
  expect(over(10, "task-2 needs you")).toBe(true);
});

it.each([["the first read after it", 10], ["the next one", 11]])("keeps a question asked in a gap when the task is first seen to need the person at %s", (_, seen) => {
  read(0);
  for (let min = 10; min < seen; min++) read(min);
  watch(seen, 12, "y-1");
  watch(13, 15);
  expect(over(9.9, "task-1: which color?")).toBe(false);
  // Asked while Yoke was reading, before the label or with it.
  expect(over(seen === 10 ? 11 : 10.5, "task-1 needs you")).toBe(true);
});

it.each([["go on waiting", 25, false], ["are settled too", 15, true]] as const)("still counts a settled question as over after 100 closings of Yoke, when the other tasks %s", (_, n, settled) => {
  label(100, "y-1");
  off(101);
  const waiting = Array.from({ length: n }, (_, i) => `z-q${i}`);
  for (let gap = 1; gap <= 100; gap++) watch(gap * 1000, gap * 1000 + 3, ...waiting);
  if (settled) off(100_004);
  expect(over(100, "task-1 needs you")).toBe(true);
});

it("is still over after a night of single reads, minutes apart, while many tasks go on needing the person", () => {
  const others = Array.from({ length: 25 }, (_, i) => `z-q${i}`);
  label(100, "y-1", ...others);
  for (let gap = 1; gap <= 300; gap++) read(100 + gap * 5, "y-1", ...others);
  off(1700);
  expect(over(100, "task-1 needs you")).toBe(true);
});

it("is still over after a night of short bursts of reads, whose stretches go before the one it was asked in", () => {
  label(100, "y-1");
  for (let gap = 1; gap <= 60; gap++) {
    read(100 + gap * 5, "y-1");
    read(101 + gap * 5, "y-1");
  }
  off(1000);
  expect(over(100, "task-1 needs you")).toBe(true);
});

it("leaves out a question the viewer marked answered, which holds no earlier one open either", () => {
  label(100, "y-1");
  const events = [ask(100, "task-1 needs you", { id: "a" }), ask(101, "task-1: A or B?", { id: "b", file: "b.md" })];
  const open = () => openAsksIn("p", events, HOST, new Set()).map((e) => e.id).sort();
  expect(open()).toEqual(["a", "b"]);
  setAnswered(HOST, "p", "posted|b", true);
  expect(open()).toEqual(["a"]);
  off(200);
  expect(open()).toEqual([]);
  setAnswered(HOST, "p", "posted|b", false);
  expect(openAsksIn("other", events, HOST, new Set())).toHaveLength(2);
});
