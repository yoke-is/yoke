// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { textBox, wordsOf, type Run } from "./textBox";

const marks = (t: string): Run[] => t.split(/(`[^`]*`)/).filter(Boolean).map((text) => (text.startsWith("`") ? { text, mark: "code" } : { text }));
const mount = () => {
  const box = textBox({ label: "Message", className: "vc-text", marks });
  document.body.append(box);
  return box;
};
afterEach(() => document.body.replaceChildren());

it("answers as a textarea: value, selection kept while unfocused, and edits that move the caret", () => {
  const box = mount();
  box.value = "run `npm test` now";
  expect(box.value).toBe("run `npm test` now");
  expect([box.selectionStart, box.selectionEnd]).toEqual([18, 18]);
  expect(box.querySelector(".vc-code")!.textContent).toBe("`npm test`");
  expect(wordsOf(box)).toBe(box.value);
  box.setSelectionRange(4, 14);
  expect([box.selectionStart, box.selectionEnd]).toEqual([4, 14]);
  box.setRangeText("it", 4, 14, "end");
  expect(box.value).toBe("run it now");
  expect([box.selectionStart, box.selectionEnd]).toEqual([6, 6]);
  expect(box.querySelector(".vc-code")).toBeNull();
});

it("keeps line breaks as characters, with an end marker that holds no words", () => {
  const box = mount();
  box.value = "one\n";
  expect(box.querySelector("br[data-end]")).not.toBeNull();
  expect(wordsOf(box)).toBe("one\n");
  box.value = "";
  expect(box.hasAttribute("data-empty")).toBe(true);
});

it("takes its own edits back with Undo, and Redo puts them again", () => {
  const box = mount();
  let heard = 0;
  box.addEventListener("input", () => heard++);
  box.value = "hello world";
  box.setRangeText("", 5, 11, "start");
  expect(box.value).toBe("hello");
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true }));
  expect(box.value).toBe("hello world");
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, shiftKey: true }));
  expect(box.value).toBe("hello");
  // Setting `value` is a new start, as it is for a textarea.
  box.value = "fresh";
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true }));
  expect(box.value).toBe("fresh");
  expect(heard).toBe(3);
});

it("is greyed and takes no words while disabled, and shows its placeholder while empty", () => {
  const box = mount();
  box.placeholder = "Message";
  expect(box.dataset.placeholder).toBe("Message");
  box.disabled = true;
  expect(box.getAttribute("contenteditable")).toBe("false");
  expect(box.hasAttribute("aria-disabled")).toBe(true);
  box.disabled = false;
  expect(box.getAttribute("contenteditable")).toBe("plaintext-only");
});
