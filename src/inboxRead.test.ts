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
  saveCursors(HOST, { p: { k: "sent|a", n: 1 } }, s);
  saveCursors(HOST, { p: { k: "reply|a|f", n: 2 }, q: { k: "", n: 0 } }, s);
  saveCursors(guest, { p: { k: "sent|z", n: 1 } }, s);
  expect(readCursors(HOST, s)).toEqual({ p: { k: "reply|a|f", n: 2 }, q: { k: "", n: 0 } });
  expect(readCursors(guest, s)).toEqual({ p: { k: "sent|z", n: 1 } });
});

it("an unreadable store reads as no cursors, and a cursor saved in an older shape starts over", () => {
  expect(readCursors(HOST, { getItem: () => "{not json", setItem: () => {} })).toEqual({});
  expect(readCursors(HOST, memory(JSON.stringify({ host: { p: 15, q: "sent|x", r: { k: "sent|y", n: 3 } } })))).toEqual({ r: { k: "sent|y", n: 3 } });
});
