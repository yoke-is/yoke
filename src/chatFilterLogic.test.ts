import { describe, expect, it } from "vitest";
import { chatFilters, clearChatFilters, filteredWords, filtersKey, filtersOn, fitsFilters, hasLink, hiddenWords, pickChatFrom, toggleChatFlag, type ChatFlag, type ThreadFacts } from "./chatFilterLogic";
import type { Turn } from "./thread";

const turn = (text: string, ...replies: { text: string; isFinal?: boolean; note?: boolean }[]) =>
  ({ id: "t", at: 1, text, replies: replies.map((r) => ({ at: 2, isFinal: true, ...r })) }) as unknown as Turn;

const facts = (from: string, ...is: ChatFlag[]): ThreadFacts =>
  ({ from: () => from, is: Object.fromEntries((["needs", "unread", "mine", "link", "pinned"] as const).map((k) => [k, () => is.includes(k)])) as ThreadFacts["is"] });

describe("a channel's filters", () => {
  it("are kept apart for each channel and project, and turn off the way they turned on", () => {
    toggleChatFlag("p", "general", "needs");
    pickChatFrom("p", "general", "lena");
    expect(filtersOn(chatFilters("p", "general"))).toBe(2);
    expect(filtersOn(chatFilters("p", "launch"))).toBe(0);
    expect(filtersOn(chatFilters("q", "general"))).toBe(0);
    pickChatFrom("p", "general", "marcus");
    expect(chatFilters("p", "general").from).toBe("marcus");
    pickChatFrom("p", "general", "marcus");
    toggleChatFlag("p", "general", "needs");
    expect(filtersKey(chatFilters("p", "general"))).toBe("");
    toggleChatFlag("p", "general", "link");
    clearChatFilters("p", "general");
    expect(filtersOn(chatFilters("p", "general"))).toBe(0);
  });

  it("have one key whatever order they were picked in", () => {
    for (const [channel, flags] of [["a", ["needs", "link"]], ["b", ["link", "needs"]]] as const) for (const f of flags) toggleChatFlag("p", channel, f);
    expect(filtersKey(chatFilters("p", "a"))).toBe(filtersKey(chatFilters("p", "b")));
  });

  it("leave only what fits every one of them", () => {
    const f = { flags: new Set<ChatFlag>(["needs", "link"]), from: "lena" };
    expect(fitsFilters(f, facts("lena", "needs", "link"))).toBe(true);
    expect(fitsFilters(f, facts("lena", "needs"))).toBe(false);
    expect(fitsFilters(f, facts("marcus", "needs", "link"))).toBe(false);
  });
});

it("finds a web address in a message or its answers, not in progress, Yoke's notes or a file's name", () => {
  expect(hasLink([turn("see https://example.com/a")])).toBe(true);
  expect(hasLink([turn("where?"), turn("more", { text: "[Here](http://example.com)" })])).toBe(true);
  expect(hasLink([turn("open notes.md, then https:// something", { text: "reading https://example.com", isFinal: false }, { text: "https://example.com", note: true })])).toBe(false);
});

it("says what is shown and hidden in words that fit the number", () => {
  expect(filteredWords(1, 1)).toBe("1 of 1 thread");
  expect(filteredWords(2, 14)).toBe("2 of 14 threads");
  expect(hiddenWords(1)).toBe("1 thread is hidden by filters.");
  expect(hiddenWords(12)).toBe("12 threads are hidden by filters.");
});
