import { expect, it } from "vitest";
import { advanceCursors, readCursors } from "./inboxRead";
import { HOST } from "./thread";

const memory = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

it("cursors only move forward, and each person keeps their own", () => {
  const s = memory();
  const guest = { id: "g1", name: "Ana", role: "guest" as const };
  advanceCursors(HOST, { p: 10 }, s);
  advanceCursors(HOST, { p: 5, q: 3 }, s);
  advanceCursors(guest, { p: 1 }, s);
  expect(readCursors(HOST, s)).toEqual({ p: 10, q: 3 });
  expect(readCursors(guest, s)).toEqual({ p: 1 });
});

it("an unreadable store reads as no cursors", () => {
  expect(readCursors(HOST, { getItem: () => "{not json", setItem: () => {} })).toEqual({});
});
