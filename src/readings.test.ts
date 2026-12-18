import { beforeEach, expect, it, vi } from "vitest";
import type { ReadingAnswer, ReadingCard } from "./readingLogic";

const call = vi.fn();
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("./app", () => ({ call: (...a: unknown[]) => call(...a), render: () => {} }));
vi.mock("./chat", () => ({ loadBeadIds: async () => {} }));

const card = { message: "m", at: 1, bead: "p-x", a: { id: "a", found: false }, b: { id: "b", found: false }, held: true, owner: null, closed: null, answer: null } satisfies ReadingCard;
const answer = { id: "r1" } as ReadingAnswer;

beforeEach(() => {
  vi.resetModules();
  call.mockReset();
});

it("keeps an answer just given over a read that began before it", async () => {
  const r = await import("./readings");
  let finish = (_: ReadingAnswer[]) => {};
  let reads = 0;
  call.mockImplementation((cmd: string) => (cmd === "readings_list" && !reads++ ? new Promise((ok) => (finish = ok)) : Promise.resolve([answer])));
  const read = r.loadAnswers("p");
  const given = r.answerReading("p", card, "agree", "CSV");
  expect(r.readingBusy("p", card)).toBe(true);
  // A second press while the first is being saved sends nothing.
  await r.answerReading("p", card, "keep_both", "");
  await given;
  finish([]);
  await read;
  expect(reads).toBe(2);
  expect(r.answersIn("p")).toEqual([answer]);
  expect(r.readingBusy("p", card)).toBe(false);
  expect(call.mock.calls.filter(([cmd]) => cmd === "reading_answer")).toHaveLength(1);
});

it("says why an answer was refused, and never shows a raw error", async () => {
  const r = await import("./readings");
  const failing = (e: { kind: string; message: string }) => call.mockImplementation(async (cmd: string) => {
    if (cmd === "readings_list") return [];
    throw e;
  });
  failing({ kind: "refused", message: "That task is closed." });
  await r.answerReading("p", card, "agree", "CSV");
  expect(r.readingProblem("p", card)).toBe("That task is closed.");
  failing({ kind: "failed", message: "bd: exit 1" });
  await r.answerReading("p", card, "agree", "CSV");
  expect(r.readingProblem("p", card)).toBe("Couldn't save that. Try again.");
});
