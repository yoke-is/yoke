// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { markThreadRead, pickThreads, resetThreads, threadsPick, threadUnread } from "./threadOpen";

beforeEach(() => {
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) });
  resetThreads();
});

it("counts what came before threads were first shown as read, and what came since as new until read", () => {
  const now = Date.now();
  expect(threadUnread("p", "a", now - 1_000)).toBe(false);
  expect(threadUnread("p", "a", now + 1_000)).toBe(true);
  markThreadRead("p", "a", now + 1_000);
  // Read again from storage, as after a restart.
  resetThreads();
  expect(threadUnread("p", "a", now + 1_000)).toBe(false);
  expect(threadUnread("p", "a", now + 2_000)).toBe(true);
  expect(threadUnread("p", "b", now + 1_000)).toBe(true);
});

it("keeps the newest 500 read marks, and shows no thread whose mark it dropped as new", () => {
  const now = Date.now() + 1_000;
  for (let i = 0; i <= 500; i++) markThreadRead("p", `t${i}`, now + i);
  expect(Object.keys(JSON.parse(localStorage.getItem("yoke.threads-read.p")!).at)).toHaveLength(500);
  expect(threadUnread("p", "t0", now)).toBe(false);
});

it("works with no storage", () => {
  vi.stubGlobal("localStorage", { getItem: () => { throw new Error("no storage"); }, setItem: () => { throw new Error("no storage"); } });
  const now = Date.now() + 1_000;
  expect(threadUnread("p", "a", now)).toBe(true);
  markThreadRead("p", "a", now);
  expect(threadUnread("p", "a", now)).toBe(false);
});

it("remembers how the list of threads was picked, and starts from the unread, newest first", () => {
  expect(threadsPick()).toEqual({ all: false, mentions: false });
  pickThreads({ all: true });
  pickThreads({ mentions: true });
  resetThreads();
  expect(threadsPick()).toEqual({ all: true, mentions: true });
  resetThreads();
  localStorage.setItem("yoke.threads-list", "not JSON");
  expect(threadsPick()).toEqual({ all: false, mentions: false });
});
