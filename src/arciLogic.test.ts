import { describe, expect, it } from "vitest";
import { ARCI, splitArci } from "./arciLogic";

describe("ARCI letters in a run of text", () => {
  it("finds each of the four letters before a mention or a question", () => {
    expect(splitArci("[A] @ana [R] @eng1 [C] Were you aware? [I] @ops")).toEqual([
      { letter: "A" }, { text: " @ana " }, { letter: "R" }, { text: " @eng1 " }, { letter: "C" }, { text: " Were you aware? " }, { letter: "I" }, { text: " @ops" },
    ]);
  });

  it("leaves text alone that only looks like one", () => {
    for (const text of ["[a] lower case", "x[A] glued to a word", "[B] another letter", "[AB] two letters", "list[0]", "[A](link)", "plain text"]) {
      expect(splitArci(text)).toEqual([{ text }]);
    }
  });

  it("takes a letter after an opening bracket or before punctuation", () => {
    expect(splitArci("([C]) ok")).toEqual([{ text: "(" }, { letter: "C" }, { text: ") ok" }]);
    expect(splitArci("ask [C].")).toEqual([{ text: "ask " }, { letter: "C" }, { text: "." }]);
  });

  it("names each letter's role", () => {
    expect(Object.fromEntries(Object.entries(ARCI).map(([k, v]) => [k, v]))).toEqual({ A: "Accountable", R: "Responsible", C: "Consulted", I: "Informed" });
  });
});
