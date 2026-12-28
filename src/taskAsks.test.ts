import { beforeEach, expect, it, vi } from "vitest";
import { dropTaskAsks, forgetTaskAsks, noteNeeds, taskAskOver } from "./taskAsks";
import type { ChatEvent } from "./thread";

const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });
beforeEach(() => { store.clear(); forgetTaskAsks(); });

const MIN = 60_000;
const IDS = ["y-1", "y-2", "y-3"];
const read = (min: number, ...needs: string[]) => noteNeeds("p", new Set(needs), IDS, min * MIN);
const over = (min: number, text: string, more: object = {}) => taskAskOver("p", { type: "posted", id: "m", at: min * MIN, file: "m.md", text: `<!-- yoke:needs-answer -->\n${text}`, ...more } as ChatEvent);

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
