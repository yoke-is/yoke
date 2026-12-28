import { beforeEach, expect, it, vi } from "vitest";
import { dropTaskAsks, forgetTaskAsks, noteNeeds, stillAsked, taskAsksVersion } from "./taskAsks";
import type { ChatEvent } from "./thread";

const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });
beforeEach(() => { store.clear(); forgetTaskAsks(); });

const MIN = 60_000;
const IDS = ["y-1", "y-2", "y-3"];
const read = (min: number, ...needs: string[]) => noteNeeds("p", new Set(needs), IDS, min * MIN);
const ask = (min: number, text: string, more: object = {}) => ({ type: "posted", id: "m", at: min * MIN, file: "m.md", text: `<!-- yoke:needs-answer -->\n${text}`, ...more }) as ChatEvent;
const over = (min: number, text: string, more: object = {}) => stillAsked("p", [ask(min, text, more)]).length === 0;

it("is over only for a question asked while its task needed the person", () => {
  read(100, "y-1");
  read(200, "y-1");
  expect(over(150, "**A decision (task-1):** A or B?")).toBe(false);
  read(300);
  expect(over(150, "**A decision (task-1):** A or B?")).toBe(true);
  // Asked just before the label was read.
  expect(over(99, "task-1 needs you")).toBe(true);
  // From before it needed them, or after Yoke last saw it did: maybe about something else.
  expect(over(90, "I started task-1. Which region?")).toBe(false);
  expect(over(250, "task-1 is done. Ship it?")).toBe(false);
  expect(over(150, "Which logo?")).toBe(false);
});

it("goes on waiting when the task is only named in passing, or beside another", () => {
  read(100, "y-1");
  read(200);
  expect(over(100, "GitHub's sign-in stopped working. Please sign in.\n\nThis settles task-1 too.")).toBe(false);
  expect(over(100, "task-1 and task-3: which first?")).toBe(false);
  expect(over(100, "task-1 needs you", { type: "agent_chat", from: { project: "p", name: "a" }, to: { project: "p", name: "b" } })).toBe(false);
});

it("waits again when the task needs them again, and a tracker change settles nothing", () => {
  read(100, "y-1");
  read(200);
  read(300, "y-1");
  expect(over(100, "task-1 needs you")).toBe(false);
  read(400);
  // Both times are over, and so is what was asked in either.
  expect(over(100, "task-1 needs you")).toBe(true);
  expect(over(300, "task-1 needs you")).toBe(true);
  expect(over(250, "task-1 needs you")).toBe(false);
  read(450, "y-1");
  dropTaskAsks("p");
  read(500);
  expect(over(450, "task-1 needs you")).toBe(false);
});

it("remembers across a restart, and counts nothing it wasn't open to see", () => {
  read(100, "y-1");
  forgetTaskAsks();
  expect(over(100, "task-1 needs you")).toBe(false);
  read(900);
  expect(over(100, "task-1 needs you")).toBe(true);
  expect(over(500, "task-1 needs you: ship it?")).toBe(false);
});

// Two real messages and the label between them: an agent asked for a go-ahead, took needs-you off ten
// minutes later, and forty seconds after that asked again with pictures. The go-ahead came later still.
it("keeps a question whose label went while the go-ahead was still owed", () => {
  const first = ask(100, "**The blog's box is built and needs your go to switch on.** It's task-1.\n\nShall I switch it on?", { id: "first" });
  const again = ask(110.65, "**Here's how the blog's box looks** (task-1, not live yet).\n\nPick A or B.", { id: "again" });
  read(100, "y-1");
  read(109.9, "y-1");
  read(110);
  expect(stillAsked("p", [first])).toEqual([first]);
  read(110.6);
  expect(stillAsked("p", [first])).toEqual([first]);
  read(115);
  expect(stillAsked("p", [again, first])).toEqual([again, first]);
  // The second question is settled, and nothing else asks about the task.
  expect(stillAsked("p", [first])).toEqual([]);
  // A later question about something else, or an earlier one about the task, doesn't keep it.
  expect(stillAsked("p", [ask(116, "task-2: which logo?"), first])).toHaveLength(1);
  const before = ask(50, "task-1: which color?");
  expect(stillAsked("p", [first, before])).toEqual([before]);
});

it("a label that goes and comes back settles nothing", () => {
  read(100, "y-1");
  read(109.9, "y-1");
  read(110);
  read(111, "y-1");
  read(112.5);
  expect(over(105, "task-1 needs you")).toBe(false);
  read(114);
  expect(over(105, "task-1 needs you")).toBe(true);
});

it("has a new version whenever a question may be over or wait again, and only then", () => {
  const news = (f: () => void) => { const was = taskAsksVersion("p"); f(); return taskAsksVersion("p") !== was; };
  noteNeeds("p", new Set(["y-1"]), ["y-1"], 100 * MIN);
  noteNeeds("p", new Set(), ["y-1"], 200 * MIN);
  expect(over(100, "task-1 and task-2: which first?")).toBe(true);
  // Another task the question names comes to light.
  expect(news(() => read(201))).toBe(true);
  expect(over(100, "task-1 and task-2: which first?")).toBe(false);
  expect(news(() => read(202))).toBe(false);
  expect(news(() => read(203, "y-1"))).toBe(true);
  expect(news(() => read(204))).toBe(false);
  expect(news(() => read(206))).toBe(true);
});
