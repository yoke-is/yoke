import { beforeEach, expect, it } from "vitest";
import type { Bead } from "./boardLogic";
import { ASK_FOR_MS, RELEASE_WITHIN_MS, finishedAsks, forgetKept, noteShown, setAnswered, startAsking, toAsk } from "./shippedAskLogic";

const A = "01MADK2QG7A1B2C3D4E5F6G7H8";
const B = "01MADK2QG7A1B2C3D4E5F6G7H9";
const T0 = Date.parse("2026-12-20T10:00:00Z");
const task = (id: string, over: Partial<Bead> = {}): Bead => ({
  id, title: id, description: `Yoke msg-${A}`, status: "closed", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null,
  dependencies: [], created_at: null, updated_at: null, closed_at: "2026-12-20T10:00:00Z", close_reason: "Merged in #12", ...over,
});
const said = (m: string) => (m === A ? { text: "Make it blue", at: 1 } : m === B ? { text: "Blue please", at: 2 } : null);
const ids = (beads: Bead[]) => finishedAsks("p", beads, said).map((a) => [a.message, a.tasks]);

it("is one ask for all of a message's tasks, finished with the last of them", () => {
  const [ask, ...more] = finishedAsks("p", [task("t-1"), task("t-2", { closed_at: "2026-12-20T12:00:00Z", close_reason: "Merged in #15" })], said);
  expect(more).toEqual([]);
  expect(ask.text).toBe("Make it blue");
  expect(ask.tasks).toEqual(["t-1", "t-2"]);
  expect(ask.last.id).toBe("t-2");
  expect(ask.at).toBe(Date.parse("2026-12-20T12:00:00Z"));
  expect(ask.reasons).toBe("Merged in #12\nMerged in #15");
});

it("waits for every task, those under an epic the message is cited on too", () => {
  expect(ids([task("t-1"), task("t-2", { status: "open", closed_at: null, close_reason: null })])).toEqual([]);
  const epic = task("e", { issue_type: "epic", status: "open", closed_at: null, close_reason: null });
  const child = task("e.1", { parent: "e", description: "" });
  expect(ids([epic, child])).toEqual([[A, ["e.1"]]]);
  expect(ids([epic, child, task("e.2", { parent: "e", description: "", status: "blocked" })])).toEqual([]);
  expect(ids([epic])).toEqual([]);
});

it("asks nothing when no pull request was named, or the message isn't the host's", () => {
  expect(ids([task("t-1", { close_reason: "Not needed" })])).toEqual([]);
  expect(ids([task("t-1", { close_reason: null })])).toEqual([]);
  expect(finishedAsks("p", [task("t-1")], () => null)).toEqual([]);
  // A task dropped beside one that shipped doesn't hold the ask back.
  expect(ids([task("t-1"), task("t-2", { close_reason: "Not needed" })])).toEqual([[A, ["t-1", "t-2"]]]);
});

it("puts the answer on the task that shipped, not one dropped after it", () => {
  const [a] = finishedAsks("p", [task("t-1"), task("t-2", { close_reason: "Not needed", closed_at: "2026-12-20T12:00:00Z" })], said);
  expect(a.last.id).toBe("t-1");
  expect(a.at).toBe(Date.parse("2026-12-20T12:00:00Z"));
});

it("asks about the first ask to ship on a Mac that has just begun", () => {
  const s = store();
  startAsking(T0, s);
  expect(toAsk(ask(T0 + 1000), T0 + 60_000, s)).toBe(true);
});

it("asks once for two messages with the same tasks, under the newer", () => {
  expect(ids([task("t-1", { description: `msg-${A} and msg-${B}` })])).toEqual([[B, ["t-1"]]]);
});

const store = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};
it("one message sent to two agents is one ask, once the tasks of both are done", () => {
  const both = (m: string) => { const s = said(m); return s && { ...s, group: "g" }; };
  const one = task("t-1", { description: `msg-${A}` });
  const two = task("t-2", { description: `msg-${B}` });
  expect(finishedAsks("p", [one, { ...two, status: "open" }], both)).toEqual([]);
  for (const beads of [[one, two], [two, one]]) {
    expect(finishedAsks("p", beads, both).map((a) => [a.message, a.tasks])).toEqual([[A < B ? A : B, ["t-1", "t-2"]]]);
  }
});

const ask = (at: number) => finishedAsks("p", [task("t-1", { closed_at: new Date(at).toISOString() })], said)[0];
beforeEach(forgetKept);

it("doesn't ask about what was finished before this Mac began asking", () => {
  const s = store();
  expect(toAsk(ask(T0 - 1000), T0, s)).toBe(false);
  expect(toAsk(ask(T0 + 1000), T0 + 2000, s)).toBe(true);
  // The start is kept across a restart.
  forgetKept();
  expect(toAsk(ask(T0 + 1000), T0 + 5000, s)).toBe(true);
  expect(toAsk(ask(T0 - 1000), T0 + 5000, s)).toBe(false);
});

it("asks for a week from when it is first shown, however long the release took", () => {
  const s = store();
  startAsking(T0, s);
  const a = ask(T0 + 1000);
  const late = T0 + 20 * 86_400_000;
  expect(toAsk(a, late, s)).toBe(true);
  noteShown(a, late, s);
  noteShown(a, late + 5000, s);
  forgetKept();
  expect(toAsk(a, late + ASK_FOR_MS - 1, s)).toBe(true);
  expect(toAsk(a, late + ASK_FOR_MS, s)).toBe(false);
  // One never released stops being looked for.
  expect(toAsk(ask(T0 + 2000), T0 + 2000 + RELEASE_WITHIN_MS, s)).toBe(false);
});

it("keeps an answer across a restart, until it is taken back or the work is done again", () => {
  const s = store();
  toAsk(ask(T0), T0, s);
  const a = ask(T0 + 1000);
  setAnswered(a, true, T0 + 2000, s);
  forgetKept();
  expect(toAsk(a, T0 + 3000, s)).toBe(false);
  expect(toAsk(ask(T0 + 4000), T0 + 5000, s)).toBe(true);
  setAnswered(a, false, T0 + 5000, s);
  expect(toAsk(a, T0 + 5000, s)).toBe(true);
});

it("still keeps answers in this window when storage refuses", () => {
  const broken = { getItem: () => null, setItem: () => { throw new Error("full"); } };
  toAsk(ask(T0), T0, broken);
  const a = ask(T0 + 1000);
  expect(toAsk(a, T0 + 2000, broken)).toBe(true);
  setAnswered(a, true, T0 + 2000, broken);
  expect(toAsk(a, T0 + 2000, broken)).toBe(false);
});
