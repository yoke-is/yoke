// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import { focusKeyed, keepingFocus } from "./dom";

const btn = (key: string, fallback?: string, disabled = false) => {
  const b = focusKeyed(document.createElement("button"), key, ...(fallback ? [fallback] : []));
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

it("tries several fallbacks in the order given", () => {
  const from = () => {
    const b = focusKeyed(document.createElement("button"), "a", "x", "y");
    document.body.replaceChildren(b);
    b.focus();
  };
  from();
  expect(redraw(btn("y"), btn("x"))).toBe("x");
  from();
  expect(redraw(btn("y"))).toBe("y");
});

it("re-keying an element without a fallback drops the old one", () => {
  const b = btn("a", "x");
  focusKeyed(b, "a");
  expect(b.dataset.focusFallback).toBeUndefined();
});
