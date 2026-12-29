import { describe, expect, it } from "vitest";
import { ARCI, ARCI_HELP, splitArci } from "./arciLogic";

describe("ARCI letters in a run of text", () => {
  it("finds each of the four letters right before an @mention", () => {
    expect(splitArci("[A] @ana [R] @eng1 [C] @ops were you aware? (I) [I]@app")).toEqual([
      { letter: "A" }, { text: " @ana " }, { letter: "R" }, { text: " @eng1 " }, { letter: "C" }, { text: " @ops were you aware? (I) " }, { letter: "I" }, { text: "@app" },
    ]);
  });

  it("leaves lettered options, list markers and look-alikes as text", () => {
    for (const text of ["[A] ship now  [B] wait  [C] drop it", "[I] first point", "[a] @lower", "x[A] @glued", "[B] @other", "[AB] @two", "[A](https://x.test) @link", "[C] Were you aware?", "plain text"]) {
      expect(splitArci(text)).toEqual([{ text }]);
    }
  });

  it("takes a handle in any script", () => {
    expect(splitArci("[A] @Émile")).toEqual([{ letter: "A" }, { text: " @Émile" }]);
  });

  it("takes a letter after an opening bracket", () => {
    expect(splitArci("([C] @ops)")).toEqual([{ text: "(" }, { letter: "C" }, { text: " @ops)" }]);
  });

  it("names each letter's role", () => {
    expect(ARCI).toEqual({ A: "Accountable", R: "Responsible", C: "Consulted", I: "Informed" });
  });
});

it("a role's tooltip says who Yoke tells: a person put on either list, and not a Consulted agent", () => {
  expect(ARCI_HELP.C).toBe("Consulted: people whose input the work should get. Yoke tells people you've let in when you add them, but doesn't tell agents.");
  expect(ARCI_HELP.I).toBe("Informed: people kept up to date. Yoke tells them, and agents, when the task is blocked or done. It also tells people you've let in when you add them.");
});
