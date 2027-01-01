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

/** Focus `a`, then redraw it disabled, as a button's own press does. */
const press = () => {
  document.body.replaceChildren(btn("a"), btn("b"));
  document.querySelector<HTMLElement>("button")!.focus();
  expect(redraw(btn("a", undefined, true), btn("b"))).toBe("body");
};

it("gives focus back to a control its own press disabled, in the first redraw that finds it enabled", () => {
  press();
  expect(redraw(btn("a", undefined, true), btn("b"))).toBe("body");
  expect(redraw(btn("a"), btn("b"))).toBe("a");
  // Once only: focus the person then leaves is not pulled back.
  (document.activeElement as HTMLElement).blur();
  expect(redraw(btn("a"), btn("b"))).toBe("body");
});

it("goes to the fallback when the control its press disabled is gone once the press is over", () => {
  expect(redraw(btn("a", "x", true), btn("x", undefined, true))).toBe("body");
  expect(redraw(btn("x"))).toBe("x");
});

it("stops waiting for a disabled control once a redraw comes without it", () => {
  press();
  expect(redraw(btn("b"))).toBe("body");
  expect(redraw(btn("a"), btn("b"))).toBe("body");
});

it("stops waiting for a disabled control once something else took focus, even if that lost it again", () => {
  press();
  document.querySelectorAll<HTMLElement>("button")[1].focus();
  expect(redraw(btn("a"), btn("b"))).toBe("b");
  press();
  const other = document.querySelectorAll<HTMLElement>("button")[1];
  other.focus();
  other.blur();
  expect(redraw(btn("a"), btn("b"))).toBe("body");
});

it("stops waiting for a disabled control when the window goes to show something else with the same key", () => {
  const move = (...next: HTMLElement[]) => {
    keepingFocus(() => document.body.replaceChildren(...next), true);
    return document.activeElement === document.body ? "body" : document.activeElement?.textContent;
  };
  press();
  expect(move(btn("a"))).toBe("body");
  document.querySelector<HTMLElement>("button")!.focus();
  expect(move(btn("a", undefined, true))).toBe("body");
  expect(redraw(btn("a"))).toBe("body");
});

it("stops waiting for a disabled control behind an open modal, though the modal took no focus", () => {
  for (const [tag, attr, value] of [["div", "aria-modal", "true"], ["dialog", "open", ""]]) {
    press();
    const modal = document.createElement(tag);
    modal.setAttribute(attr, value);
    expect(redraw(btn("a"), modal)).toBe("body");
    expect(redraw(btn("a"))).toBe("body");
    // Closed again before the control is enabled: it had its turn.
    press();
    expect(redraw(btn("a", undefined, true), modal)).toBe("body");
    expect(redraw(btn("a", undefined, true))).toBe("body");
    expect(redraw(btn("a"))).toBe("body");
    // Opened by the same redraw that disables the control.
    document.body.replaceChildren(btn("a"));
    document.querySelector<HTMLElement>("button")!.focus();
    expect(redraw(btn("a", undefined, true), modal)).toBe("body");
    expect(redraw(btn("a"))).toBe("body");
    // One pressed inside the modal still gets its focus back.
    modal.append(btn("in"));
    document.body.replaceChildren(btn("a"), modal);
    modal.querySelector("button")!.focus();
    const inside = (b: HTMLElement) => {
      keepingFocus(() => modal.replaceChildren(b));
      return document.activeElement?.textContent;
    };
    inside(btn("in", undefined, true));
    expect(document.activeElement).toBe(document.body);
    expect(inside(btn("in"))).toBe("in");
  }
  // An open dialog that isn't modal, as a page preview is, stops nothing.
  press();
  const preview = document.createElement("dialog");
  preview.setAttribute("open", "");
  preview.setAttribute("aria-modal", "false");
  expect(redraw(btn("a"), preview)).toBe("a");
});

it("stops waiting for a disabled control once the person presses anywhere, though that moves no focus", () => {
  press();
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(redraw(btn("a"), btn("b"))).toBe("body");
});
