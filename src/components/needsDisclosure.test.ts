// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { h } from "../dom";
import { KEEP_SHOWN, NEEDS_YOU_TITLE, ONLY_YOU_TITLE, endNeedsSearch, needsDisclosure, resetNeedsDisclosures, revealNeedsDisclosure } from "./needsDisclosure";

afterEach(() => resetNeedsDisclosures());

const make = (place: string, title: string, ...extra: HTMLElement[]) =>
  needsDisclosure(place, title, { class: "inbox-section" }, h("h2", {}, title, h("span", { class: "inbox-count" }, "3")), ...extra, h("ul", {}, h("li", {}, "row")));
const toggle = (s: HTMLElement) => s.querySelector<HTMLButtonElement>(":scope > h2 > button.needs-toggle")!;
const isOpen = (s: HTMLElement) => !s.classList.contains("collapsed");

it("starts Needs you and Only you can do open, and a closed one still shows its count in the heading", () => {
  const needs = make("inbox", NEEDS_YOU_TITLE);
  const only = make("inbox", ONLY_YOU_TITLE);
  expect([isOpen(needs), toggle(needs).getAttribute("aria-expanded")]).toEqual([true, "true"]);
  expect([isOpen(only), toggle(only).getAttribute("aria-expanded")]).toEqual([true, "true"]);
  toggle(only).click();
  expect([isOpen(only), toggle(only).getAttribute("aria-expanded")]).toEqual([false, "false"]);
  expect(toggle(only).textContent).toBe(`${ONLY_YOU_TITLE} 3`);
  expect(only.getAttribute("aria-label")).toBe(ONLY_YOU_TITLE);
  expect(only.querySelector(":scope > ul > li")?.textContent).toBe("row");
});

it("keeps the person's choice through a redraw, separately for each place", () => {
  toggle(make("inbox", ONLY_YOU_TITLE)).click();
  toggle(make("task", NEEDS_YOU_TITLE)).click();
  expect(isOpen(make("inbox", ONLY_YOU_TITLE))).toBe(false);
  expect(isOpen(make("task", NEEDS_YOU_TITLE))).toBe(false);
  expect(isOpen(make("inbox", NEEDS_YOU_TITLE))).toBe(true);
  expect(isOpen(make("task", ONLY_YOU_TITLE))).toBe(true);
});

it("keeps the choice after a reload", async () => {
  toggle(make("inbox", ONLY_YOU_TITLE)).click();
  vi.resetModules();
  const fresh = await import("./needsDisclosure");
  const again = fresh.needsDisclosure("inbox", ONLY_YOU_TITLE, {}, h("h2", {}, ONLY_YOU_TITLE));
  expect(again.classList.contains("collapsed")).toBe(true);
});

it("gives each toggle a focus key, so a keyboard toggle keeps focus through a redraw", () => {
  expect(toggle(make("inbox", ONLY_YOU_TITLE)).dataset.focusKey).toBe(`needs-toggle inbox ${ONLY_YOU_TITLE}`);
});

it("marks a notice to stay shown while the section is closed", () => {
  const only = make("inbox", ONLY_YOU_TITLE, h("p", { class: `notice ${KEEP_SHOWN}` }, "Couldn't read the list."));
  toggle(only).click();
  expect([isOpen(only), only.querySelector(`:scope > .${KEEP_SHOWN}`)?.textContent]).toEqual([false, "Couldn't read the list."]);
});

it("opens for a search without saving it as opened, and a close during that search holds through its redraws", () => {
  toggle(make("inbox", ONLY_YOU_TITLE)).click();
  const only = make("inbox", ONLY_YOU_TITLE);
  revealNeedsDisclosure(only);
  expect([isOpen(only), toggle(only).getAttribute("aria-expanded")]).toEqual([true, "true"]);
  expect(isOpen(make("inbox", ONLY_YOU_TITLE))).toBe(false);
  toggle(only).click();
  const redrawn = make("inbox", ONLY_YOU_TITLE);
  revealNeedsDisclosure(redrawn);
  expect(isOpen(redrawn)).toBe(false);
  endNeedsSearch();
  const next = make("inbox", ONLY_YOU_TITLE);
  revealNeedsDisclosure(next);
  expect(isOpen(next)).toBe(true);
});
