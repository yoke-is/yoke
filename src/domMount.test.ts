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
