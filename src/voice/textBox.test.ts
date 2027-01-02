// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { textBox, wordsOf, type Run } from "./textBox";

const marks = (t: string): Run[] => t.split(/(`[^`]*`)/).filter(Boolean).map((text) => (text.startsWith("`") ? { text, mark: "code" } : { text }));
const mount = (mac = true) => {
  const box = textBox({ label: "Message", className: "vc-text", marks, mac });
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

it("writes to the page only when it goes between taking words and not", () => {
  const box = mount();
  let writes = 0;
  const set = box.setAttribute.bind(box);
  box.setAttribute = (name, value) => { writes++; set(name, value); };
  box.disabled = false;
  expect(writes).toBe(0);
  box.disabled = true;
  expect(box.getAttribute("contenteditable")).toBe("false");
  writes = 0;
  box.disabled = true;
  expect(writes).toBe(0);
  box.disabled = false;
  expect(box.getAttribute("contenteditable")).toBe("plaintext-only");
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

it("takes a Mac's keys for Undo and Redo on a Mac, and Control's elsewhere; Control+Y on a Mac stays yank", () => {
  const press = (box: HTMLElement, key: string, mods: KeyboardEventInit) => {
    const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...mods });
    box.dispatchEvent(e);
    return e.defaultPrevented;
  };
  for (const mac of [true, false]) {
    const box = mount(mac);
    const mod = mac ? { metaKey: true } : { ctrlKey: true };
    box.value = "one";
    box.setRangeText(" two", 3, 3, "end");
    expect(press(box, "z", mod)).toBe(true);
    expect(box.value).toBe("one");
    expect(press(box, "z", { ...mod, shiftKey: true })).toBe(true);
    expect(box.value).toBe("one two");
    press(box, "z", mod);
    expect(press(box, "y", { ctrlKey: true })).toBe(!mac);
    expect(box.value).toBe(mac ? "one" : "one two");
    // The other system's keys do nothing here.
    expect(press(box, "z", mac ? { ctrlKey: true } : { metaKey: true })).toBe(false);
    box.remove();
  }
});

it("lets code that sets the words end a composition, as it ends one in a textarea", () => {
  const box = mount();
  box.value = "draft";
  box.focus();
  box.dispatchEvent(new CompositionEvent("compositionstart"));
  box.firstChild!.textContent = "draftにほ";
  expect(box.value).toBe("draftにほ");
  box.value = "";
  expect(box.value).toBe("");
  box.dispatchEvent(new CompositionEvent("compositionend"));
  expect(box.value).toBe("");
  expect(box.hasAttribute("data-empty")).toBe(true);
});

/** Start a composition in `box` that has put `words` in, with the caret after them. */
const compose = (box: HTMLElement, words: string) => {
  box.dispatchEvent(new CompositionEvent("compositionstart"));
  const text = box.firstChild as Text;
  text.data = words;
  const range = document.createRange();
  range.setStart(text, words.length);
  range.collapse(true);
  getSelection()!.removeAllRanges();
  getSelection()!.addRange(range);
};

it("keeps an input method's words when code inserts mid-composition, at the caret it composed to", () => {
  const box = mount();
  box.value = "ab";
  box.focus();
  compose(box, "abにほ");
  expect([box.selectionStart, box.selectionEnd]).toEqual([4, 4]);
  box.setRangeText("!");
  expect(box.value).toBe("abにほ!");
  expect(box.selectionStart).toBe(4);
  box.setRangeText("?", 0, 0, "end");
  expect(box.value).toBe("?abにほ!");
  let heard = 0;
  box.addEventListener("input", () => heard++);
  box.dispatchEvent(new CompositionEvent("compositionend"));
  expect(heard).toBe(0);
  // The composed words are a step of their own: Undo takes the inserts back and leaves them.
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true }));
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true }));
  expect(box.value).toBe("abにほ");
});

it("leaves Undo, Redo, copy and cut to wait while an input method composes", () => {
  const box = mount();
  box.value = "ab";
  box.setRangeText("c", 2, 2, "end");
  box.focus();
  compose(box, "abcにほ");
  const kept = box.firstChild;
  for (const type of ["historyUndo", "historyRedo"]) {
    box.dispatchEvent(new InputEvent("beforeinput", { inputType: type, bubbles: true, cancelable: true }));
  }
  expect(box.firstChild).toBe(kept);
  expect(box.value).toBe("abcにほ");
  // With words selected, copy and cut are the browser's while it composes.
  const range = document.createRange();
  range.setStart(box.firstChild!, 0);
  range.setEnd(box.firstChild!, 3);
  getSelection()!.removeAllRanges();
  getSelection()!.addRange(range);
  for (const type of ["copy", "cut"] as const) {
    const { e, text } = clip(box, type);
    expect([e.defaultPrevented, text]).toEqual([false, undefined]);
  }
  expect(box.value).toBe("abcにほ");
  box.dispatchEvent(new CompositionEvent("compositionend"));
  // Once it commits, Undo takes the composed words back first, then the typed letter.
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true }));
  expect(box.value).toBe("abc");
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true }));
  expect(box.value).toBe("ab");
});

it("places a caret code moves mid-composition in the composed words, and an edit there keeps them", () => {
  const box = mount();
  box.value = "ab";
  box.focus();
  compose(box, "abにほ");
  box.setSelectionRange(4, 4);
  expect([box.selectionStart, box.selectionEnd]).toEqual([4, 4]);
  box.selectionStart = 1;
  expect([box.selectionStart, box.selectionEnd]).toEqual([1, 4]);
  box.setSelectionRange(1, 1);
  let heard = 0;
  box.addEventListener("input", () => heard++);
  box.setRangeText("x");
  expect(box.value).toBe("axbにほ");
  box.dispatchEvent(new CompositionEvent("compositionend"));
  expect([box.value, heard]).toEqual(["axbにほ", 1]);
  // The composed words are a step of their own under the insert.
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true }));
  expect(box.value).toBe("abにほ");
});

it("comes back to where the caret was moved while another app was in front", () => {
  const box = mount();
  box.focus();
  box.value = "See you at 5";
  box.setSelectionRange(11, 11);
  // Switching apps leaves the box the page's active element: it only hears that focus went and came.
  box.dispatchEvent(new FocusEvent("blur"));
  const text = box.firstChild!;
  document.getSelection()!.collapse(text, 12);
  document.dispatchEvent(new Event("selectionchange"));
  box.dispatchEvent(new FocusEvent("focus"));
  expect(document.getSelection()!.anchorOffset).toBe(12);
  expect([box.selectionStart, box.selectionEnd]).toEqual([12, 12]);
});

it("reads the caret of a composition that commits after focus left", () => {
  const box = mount();
  box.value = "cd";
  box.focus();
  box.dispatchEvent(new CompositionEvent("compositionstart"));
  const text = box.firstChild as Text;
  text.data = "cd日本";
  const range = document.createRange();
  range.setStart(text, 4);
  range.collapse(true);
  getSelection()!.removeAllRanges();
  getSelection()!.addRange(range);
  const elsewhere = document.createElement("button");
  document.body.append(elsewhere);
  elsewhere.focus();
  box.dispatchEvent(new CompositionEvent("compositionend"));
  expect(box.value).toBe("cd日本");
  box.setRangeText("?");
  expect(box.value).toBe("cd日本?");
});

it("keeps the caret after a letter still being composed when the window goes and comes back", () => {
  const box = mount();
  box.value = "caf";
  box.focus();
  box.dispatchEvent(new CompositionEvent("compositionstart"));
  const text = box.firstChild as Text;
  text.data = "café";
  getSelection()!.collapse(text, 4);
  // Switching apps leaves the box the page's active element: it only hears that focus went and came.
  box.dispatchEvent(new FocusEvent("blur"));
  box.dispatchEvent(new FocusEvent("focus"));
  expect([getSelection()!.anchorNode, getSelection()!.anchorOffset]).toEqual([text, 4]);
  box.dispatchEvent(new CompositionEvent("compositionend"));
  expect([box.value, box.selectionStart, box.selectionEnd]).toEqual(["café", 4, 4]);
});
