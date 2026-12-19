// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { h } from "../dom";
import { NEEDS_YOU_TITLE, ONLY_YOU_TITLE, needsDisclosure, resetNeedsDisclosures, revealNeedsDisclosure } from "./needsDisclosure";

afterEach(() => resetNeedsDisclosures());

const make = (place: string, title: string) =>
  needsDisclosure(place, title, { class: "inbox-section" }, h("h2", {}, title, h("span", { class: "inbox-count" }, "3")), h("ul", {}, h("li", {}, "row")));
const toggle = (s: HTMLElement) => s.querySelector<HTMLButtonElement>(":scope > h2 > button.needs-toggle")!;
const isOpen = (s: HTMLElement) => !s.classList.contains("collapsed");

it("starts Needs you open and Only you can do closed, the count showing in the heading either way", () => {
  const needs = make("inbox", NEEDS_YOU_TITLE);
  const only = make("inbox", ONLY_YOU_TITLE);
  expect([isOpen(needs), toggle(needs).getAttribute("aria-expanded")]).toEqual([true, "true"]);
  expect([isOpen(only), toggle(only).getAttribute("aria-expanded")]).toEqual([false, "false"]);
  expect(toggle(only).textContent).toBe(`${ONLY_YOU_TITLE}3`);
  expect(only.getAttribute("aria-label")).toBe(ONLY_YOU_TITLE);
  expect(only.querySelector(":scope > ul > li")?.textContent).toBe("row");
});

it("keeps the person's choice through a redraw, separately for each place", () => {
  toggle(make("inbox", ONLY_YOU_TITLE)).click();
  toggle(make("task", NEEDS_YOU_TITLE)).click();
  expect(isOpen(make("inbox", ONLY_YOU_TITLE))).toBe(true);
  expect(isOpen(make("task", NEEDS_YOU_TITLE))).toBe(false);
  expect(isOpen(make("inbox", NEEDS_YOU_TITLE))).toBe(true);
  expect(isOpen(make("person", ONLY_YOU_TITLE))).toBe(false);
});

it("opens for a search without remembering it as opened", () => {
  const only = make("inbox", ONLY_YOU_TITLE);
  revealNeedsDisclosure(only);
  expect([isOpen(only), toggle(only).getAttribute("aria-expanded")]).toEqual([true, "true"]);
  expect(isOpen(make("inbox", ONLY_YOU_TITLE))).toBe(false);
});
