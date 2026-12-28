import { beforeEach, expect, it, vi } from "vitest";
import { forgetTaskAsks, needsNamed, noteNeeds, taskAskOver } from "./taskAsks";

const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });
beforeEach(() => { store.clear(); forgetTaskAsks(); });

const ask = (at: number, text: string) => ({ at, text });

it("is over only for a question asked while its task needed the person", () => {
  noteNeeds("p", new Set(["y-1"]), 100);
  noteNeeds("p", new Set(["y-1"]), 200);
  expect(taskAskOver("p", ask(150, "task-1 needs you"))).toBe(false);
  noteNeeds("p", new Set(), 300);
  expect(taskAskOver("p", ask(150, "task-1 needs you"))).toBe(true);
  // Asked after Yoke last saw the task need them: maybe about something else.
  expect(taskAskOver("p", ask(250, "task-1 is done. Ship it?"))).toBe(false);
  expect(taskAskOver("p", ask(150, "Which logo?"))).toBe(false);
  expect(taskAskOver("q", ask(150, "task-1 needs you"))).toBe(false);
});

it("waits while another task the question names still needs them, or the same one does again", () => {
  noteNeeds("p", new Set(["y-1", "y-2"]), 100);
  noteNeeds("p", new Set(["y-2"]), 200);
  expect(taskAskOver("p", ask(50, "task-1 and task-2 need you"))).toBe(false);
  expect(needsNamed("p", "task-1 and task-2 need you")).toEqual(["y-2"]);
  noteNeeds("p", new Set(), 300);
  expect(taskAskOver("p", ask(50, "task-1 and task-2 need you"))).toBe(true);
  noteNeeds("p", new Set(["y-1"]), 400);
  expect(taskAskOver("p", ask(50, "task-1 needs you"))).toBe(false);
});

it("remembers across a restart, and counts nothing it wasn't open to see", () => {
  noteNeeds("p", new Set(["y-1"]), 100);
  forgetTaskAsks();
  noteNeeds("p", new Set(), 900);
  expect(taskAskOver("p", ask(90, "task-1 needs you"))).toBe(true);
  expect(taskAskOver("p", ask(500, "task-1 is done. Ship it?"))).toBe(false);
});
