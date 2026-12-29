// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { h, mount } from "./dom";

it("replaces the children around one it keeps without taking that one off the page", () => {
  const kept = h("div", { class: "thread" });
  const parent = h("main", {}, h("p", {}, "old banner"), kept, h("p", {}, "old composer"));
  document.body.replaceChildren(parent);
  // Inserting an element anywhere, even where it already is, takes it off the page first.
  const moved = vi.spyOn(parent, "insertBefore");
  const removed = vi.spyOn(kept, "remove");
  const banner = h("p", {}, "banner");
  mount(parent, [banner, null, kept, "text", h("p", {}, "composer")]);
  expect([...parent.childNodes].map((n) => n.textContent)).toEqual(["banner", "", "text", "composer"]);
  expect(parent.childNodes[1]).toBe(kept);
  expect(moved.mock.calls.map(([node]) => node)).not.toContain(kept);
  expect(removed).not.toHaveBeenCalled();
  // Kept children that change order are moved; the rest go.
  const other = h("p", {}, "other");
  mount(parent, [other, kept, banner]);
  expect([...parent.childNodes]).toEqual([other, kept, banner]);
});

it("puts what is new in before it takes anything out, so a box is never shorter partway through", () => {
  const parent = h("div", {}, h("p", {}, "old 1"), h("p", {}, "kept"), h("p", {}, "old 2"));
  const kept = parent.children[1];
  document.body.replaceChildren(parent);
  const seen: string[] = [];
  const remove = Element.prototype.remove;
  // Chromium lays the page out as the element with focus is removed.
  const spy = vi.spyOn(Element.prototype, "remove").mockImplementation(function (this: Element) {
    seen.push([...parent.children].map((c) => c.textContent).join(", "));
    remove.call(this);
  });
  mount(parent, [h("p", {}, "new 1"), kept, h("p", {}, "new 2")]);
  spy.mockRestore();
  expect(seen).toEqual(["old 1, new 1, kept, old 2, new 2", "new 1, kept, old 2, new 2"]);
  expect([...parent.children].map((c) => c.textContent)).toEqual(["new 1", "kept", "new 2"]);
});
