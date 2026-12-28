import { expect, it } from "vitest";
import { matchesAll, searchSummary, searchWords } from "./inboxSearchLogic";

it("splits a search into words, ignoring case, accents and spacing", () => {
  expect(searchWords("  Déploy   NOW ")).toEqual(["deploy", "now"]);
  expect(searchWords("   ")).toEqual([]);
});

it("matches only text holding every word, in any order", () => {
  expect(matchesAll("Yoke · Deploy now?", searchWords("now yoke"))).toBe(true);
  expect(matchesAll("Yoke · Deploy now?", searchWords("now later"))).toBe(false);
  expect(matchesAll("Café opening", searchWords("cafe"))).toBe(true);
  expect(matchesAll("anything", [])).toBe(true);
});

it("says how many items the search shows, or that none do", () => {
  expect(searchSummary(2, 5, " deploy ")).toBe("2 of 5 items match “deploy”.");
  expect(searchSummary(1, 1, "x")).toBe("1 of 1 item matches “x”.");
  expect(searchSummary(0, 5, "zzz")).toBe("Nothing in the Inbox matches “zzz”.");
});
