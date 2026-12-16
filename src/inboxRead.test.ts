import { expect, it } from "vitest";
import { readCursors, saveCursors } from "./inboxRead";
import { HOST } from "./thread";

const memory = (init?: string) => {
  const m = new Map<string, string>(init ? [["yoke.inbox.read", init]] : []);
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

it("each person keeps their own cursors", () => {
  const s = memory();
  const guest = { id: "g1", name: "Ana", role: "guest" as const };
  saveCursors(HOST, { p: "sent|a" }, s);
  saveCursors(HOST, { p: "reply|a|f", q: "" }, s);
  saveCursors(guest, { p: "sent|z" }, s);
  expect(readCursors(HOST, s)).toEqual({ p: "reply|a|f", q: "" });
  expect(readCursors(guest, s)).toEqual({ p: "sent|z" });
});

it("an unreadable store reads as no cursors, and a cursor saved as a time starts over", () => {
  expect(readCursors(HOST, { getItem: () => "{not json", setItem: () => {} })).toEqual({});
  expect(readCursors(HOST, memory(JSON.stringify({ host: { p: 15, q: "sent|x" } })))).toEqual({ q: "sent|x" });
});
