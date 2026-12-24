import { describe, expect, it } from "vitest";
import { EMOJI_GROUPS, emojiAt, emojiCalled, findEmoji, stepGrid } from "./emojiLogic";

const at = (s: string) => {
  const caret = s.indexOf("|");
  const found = emojiAt(s.replace("|", ""), caret);
  return found && [found.start, found.query, found.closed];
};
const chars = (q: string, n = 3) => findEmoji(q, n).map((e) => e.char);

describe("emoji names after a colon", () => {
  it("reads the name being typed, at the start, after a space and before more words", () => {
    expect(at(":hap|")).toEqual([0, "hap", false]);
    expect(at("so :hap| today")).toEqual([3, "hap", false]);
    expect(at("one\n:tada:|")).toEqual([4, "tada", true]);
    expect(at("(:+1|")).toEqual([1, "+1", false]);
  });
  it("leaves addresses, times, code and ordinary colons alone", () => {
    for (const s of ["https://ex|", "see http:ex|", "at 10:30|", "at :30|", "note: ok|", "note:ok|", ":D|", ":|", "std::vec|", " ::before|", "`:hap|", "`a :hap|`", "`a :hap|", "```\n:hap|\n```", "```\n:hap|", ":hap |", "yoke#1:hap|"]) expect(at(s), s).toBeNull();
    // Code that is closed before the colon doesn't count.
    expect(at("`a` :hap|")).toEqual([4, "hap", false]);
  });
});

describe("finding emoji", () => {
  it("finds common ones by the words people use, and any other by its Unicode name", () => {
    expect(chars("hap")).toEqual(["😀", "😄", "😃"]);
    expect(chars("tada", 1)).toEqual(["🎉"]);
    expect(chars("+1")).toEqual(["👍"]);
    expect(chars("giraffe")).toEqual(["🦒"]);
    expect(chars("crossed fing", 1)).toEqual(["🤞"]);
    expect(findEmoji("")).toEqual([]);
    expect(findEmoji("zzzq")).toEqual([]);
  });
  it("puts the one called exactly that first", () => {
    expect(chars("star", 1)).toEqual(["⭐"]);
    expect(chars("smile", 1)).toEqual(["😄"]);
    expect(emojiCalled("TADA")?.char).toBe("🎉");
    expect(emojiCalled("lol")?.char).toBe("😂");
    expect(emojiCalled("giraffe_face")?.char).toBe("🦒");
    for (const word of ["tad", "face", "with", "of"]) expect(emojiCalled(word), word).toBeUndefined();
  });
  it("offers each emoji once, all named, the common ones first", () => {
    const all = EMOJI_GROUPS.flatMap((g) => g.emoji);
    expect(new Set(all.map((e) => e.char)).size).toBe(all.length);
    expect(all.length).toBeGreaterThan(1300);
    // Each name shown is one that can be typed.
    expect(all.filter((e) => emojiAt(`:${e.code}`, e.code.length + 1)?.query !== e.code).map((e) => e.code)).toEqual([]);
    // Parts of joined emoji aren't emoji to send.
    expect(all.filter((e) => e.code.includes("component"))).toEqual([]);
    expect(EMOJI_GROUPS[0].title).toBe("Common");
    expect(EMOJI_GROUPS[0].emoji.length).toBe(80);
  });
});

describe("moving in the picker", () => {
  it("steps along a row, and up and down to the same place across groups", () => {
    // Rows of 4: [0-3] [4 5] | [6-9] [10]
    const go = (from: number, key: Parameters<typeof stepGrid>[3]) => stepGrid([6, 5], 4, from, key);
    expect([go(0, "ArrowLeft"), go(3, "ArrowRight"), go(10, "ArrowRight")]).toEqual([0, 4, 10]);
    expect([go(1, "ArrowDown"), go(3, "ArrowDown"), go(5, "ArrowDown"), go(9, "ArrowDown"), go(10, "ArrowDown")]).toEqual([5, 5, 7, 10, 10]);
    expect([go(2, "ArrowUp"), go(5, "ArrowUp"), go(8, "ArrowUp")]).toEqual([2, 1, 5]);
  });
});
