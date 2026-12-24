// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import { focusKeyed, keepingFocus } from "./dom";

const btn = (key: string, fallback?: string, disabled = false) => {
  const b = focusKeyed(document.createElement("button"), key, fallback);
  b.disabled = disabled;
  b.textContent = key;
  return b;
};
/** Replace the page with `next` inside keepingFocus, as a render does, and say who has focus. */
const redraw = (...next: HTMLElement[]) => {
  keepingFocus(() => document.body.replaceChildren(...next));
  return document.activeElement === document.body ? "body" : document.activeElement?.textContent;
};

beforeEach(() => {
  document.body.replaceChildren(btn("a", "x"), btn("x"));
  document.querySelector<HTMLElement>("button")!.focus();
});

it("hands focus to the redrawn element with the same key, before any fallback", () => {
  expect(redraw(btn("x"), btn("a", "x"))).toBe("a");
});

it("falls back when the keyed element is gone or disabled, and leaves focus alone with neither", () => {
  expect(redraw(btn("x"))).toBe("x");
  document.body.replaceChildren(btn("a", "x"));
  document.querySelector<HTMLElement>("button")!.focus();
  expect(redraw(btn("a", "x", true), btn("x"))).toBe("x");
  document.body.replaceChildren(btn("a"));
  document.querySelector<HTMLElement>("button")!.focus();
  expect(redraw(btn("b"))).toBe("body");
});

it("re-keying an element without a fallback drops the old one", () => {
  const b = btn("a", "x");
  focusKeyed(b, "a");
  expect(b.dataset.focusFallback).toBeUndefined();
});

it("puts the caret back in a new field that says the same, and leaves it alone in one that doesn't", () => {
  const draw = (value: string) => {
    const box = focusKeyed(document.createElement("textarea"), "note");
    box.value = value;
    document.body.replaceChildren(box);
    return box;
  };
  const first = draw("It ships by hand.");
  first.focus();
  first.setSelectionRange(3, 8);
  let next = first;
  keepingFocus(() => void (next = draw("It ships by hand.")));
  expect(next).not.toBe(first);
  expect(document.activeElement).toBe(next);
  expect([next.selectionStart, next.selectionEnd]).toEqual([3, 8]);
  // Selected backwards, its start is the end that moves next.
  next.setSelectionRange(3, 8, "backward");
  keepingFocus(() => void (next = draw("It ships by hand.")));
  expect([next.selectionStart, next.selectionEnd, next.selectionDirection]).toEqual([3, 8, "backward"]);
  // The same field, moved.
  keepingFocus(() => document.body.replaceChildren(next));
  expect([document.activeElement === next, next.selectionStart, next.selectionEnd, next.selectionDirection]).toEqual([true, 3, 8, "backward"]);
  let other = next;
  keepingFocus(() => void (other = draw("Cleared and written again.")));
  expect(document.activeElement).toBe(other);
  expect([other.selectionStart, other.selectionEnd]).not.toEqual([3, 8]);
});
