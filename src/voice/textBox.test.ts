// @vitest-environment happy-dom
import { afterEach, beforeAll, expect, it } from "vitest";
import { textBox, wordsOf, type Run } from "./textBox";

const marks = (t: string): Run[] => t.split(/(`[^`]*`)/).filter(Boolean).map((text) => (text.startsWith("`") ? { text, mark: "code" } : { text }));
const mount = () => {
  const box = textBox({ label: "Message", className: "vc-text", marks });
  document.body.append(box);
  return box;
};
afterEach(() => document.body.replaceChildren());
// The box takes a Mac's keys for Undo and Redo; it reads the platform when it is made.
beforeAll(() => Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true }));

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
  expect(box.getAttribute("aria-disabled")).toBe("true");
  box.disabled = false;
  expect(box.getAttribute("contenteditable")).toBe("plaintext-only");
  expect(box.hasAttribute("aria-disabled")).toBe(false);
});

/** A `beforeinput` the browser would send, with what it carries. */
const before = (box: HTMLElement, inputType: string, extra: { data?: string; text?: string } = {}) => {
  const e = new InputEvent("beforeinput", { inputType, data: extra.data ?? null, bubbles: true, cancelable: true });
  if (extra.text !== undefined) Object.defineProperty(e, "dataTransfer", { value: { getData: (t: string) => (t === "text/plain" ? extra.text : "") } });
  box.dispatchEvent(e);
  return e;
};
const clip = (box: HTMLElement, type: "copy" | "cut") => {
  const data = new Map<string, string>();
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(e, "clipboardData", { value: { setData: (t: string, v: string) => data.set(t, v) } });
  box.dispatchEvent(e);
  return { e, text: data.get("text/plain") };
};

it("puts pastes, drops and line breaks into the words as plain text, where the caret is", () => {
  const box = mount();
  box.value = "run  now";
  box.focus();
  box.setSelectionRange(4, 4);
  expect(before(box, "insertFromPaste", { text: "`npm\r\ntest`" }).defaultPrevented).toBe(true);
  expect(box.value).toBe("run `npm\ntest` now");
  expect([box.selectionStart, box.selectionEnd]).toEqual([14, 14]);
  before(box, "insertParagraph");
  expect(box.value).toBe("run `npm\ntest`\n now");
  before(box, "insertText", { data: "a\nb" });
  expect(box.value).toBe("run `npm\ntest`\na\nb now");
  box.setSelectionRange(0, 3);
  before(box, "insertFromDrop", { text: "go" });
  expect(box.value).toBe("go `npm\ntest`\na\nb now");
  // A format command would put markup in the words.
  expect(before(box, "formatBold").defaultPrevented).toBe(true);
});

it("copies and cuts the words as typed, not the drawing around them", () => {
  const box = mount();
  box.value = "run `npm test` now";
  box.focus();
  box.setSelectionRange(4, 14);
  const copied = clip(box, "copy");
  expect(copied.e.defaultPrevented).toBe(true);
  expect(copied.text).toBe("`npm test`");
  expect(box.value).toBe("run `npm test` now");
  expect(clip(box, "cut").text).toBe("`npm test`");
  expect(box.value).toBe("run  now");
});

it("leaves an input method's words alone while it composes, then draws them when it commits", () => {
  const box = mount();
  box.value = "run `npm test` now";
  box.focus();
  box.dispatchEvent(new CompositionEvent("compositionstart"));
  // The input method's uncommitted words, which a redraw mid-composition would wipe.
  const code = box.querySelector(".vc-code")!;
  code.firstChild!.textContent = "`npm test にほん`";
  box.redraw();
  expect(box.querySelector(".vc-code")).toBe(code);
  expect(box.value).toBe("run `npm test にほん` now");
  let heard = "";
  box.addEventListener("input", () => (heard = box.value));
  code.firstChild!.textContent = "`npm test 日本`";
  box.dispatchEvent(new CompositionEvent("compositionend"));
  expect(heard).toBe("run `npm test 日本` now");
  expect(box.querySelector(".vc-code")!.textContent).toBe("`npm test 日本`");
});

it("keeps the caret where it was when focus leaves the box", () => {
  const box = mount();
  const elsewhere = document.createElement("button");
  document.body.append(elsewhere);
  box.value = "hello world";
  box.focus();
  const text = box.firstChild!;
  const range = document.createRange();
  range.setStart(text, 5);
  range.collapse(true);
  getSelection()!.removeAllRanges();
  getSelection()!.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  elsewhere.focus();
  getSelection()!.removeAllRanges();
  expect([box.selectionStart, box.selectionEnd]).toEqual([5, 5]);
  box.setRangeText(",");
  expect(box.value).toBe("hello, world");
});
