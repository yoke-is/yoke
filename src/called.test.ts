// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { countSearches, onUsed } from "./called";

afterEach(() => onUsed(null));

it("counts a search once when words go in an empty box, also after Yoke emptied it", () => {
  const counted: string[] = [];
  onUsed((f) => counted.push(f));
  const box = document.createElement("input");
  countSearches(box);
  const type = (text: string) => {
    box.dispatchEvent(new Event("beforeinput"));
    box.value = text;
    box.dispatchEvent(new Event("input"));
  };
  for (const text of [" ", "p", "pl", "plan"]) type(text);
  expect(counted).toEqual(["search"]);
  // Deleting is no search, and the next word is another.
  type("");
  type("b");
  expect(counted).toHaveLength(2);
  // Escape empties the box with no event.
  box.value = "";
  type("c");
  type("cd");
  expect(counted).toHaveLength(3);
});
