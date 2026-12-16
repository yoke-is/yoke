// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { keepFocus, redrawKeepingFocus, type FocusSpot } from "./focusKeep";

/** A menu drawn the way the app draws views: each render replaces the whole subtree. */
let disabled = new Set<string>();
let names = ["Profile", "Settings", "Sign out"];
function render() {
  const menu = document.createElement("div");
  menu.className = "menu";
  for (const n of names) {
    const b = document.createElement("button");
    b.className = "item";
    b.dataset.name = n;
    b.textContent = n;
    b.disabled = disabled.has(n);
    menu.append(b);
  }
  const close = document.createElement("button");
  close.className = "close";
  document.body.replaceChildren(menu, close);
}
const item = (n: string) => document.querySelector<HTMLButtonElement>(`.item[data-name="${n}"]`)!;
const MENU: FocusSpot = { within: ".menu", controls: ".item", key: "data-name", fallback: ".close" };

afterEach(() => {
  disabled = new Set();
  names = ["Profile", "Settings", "Sign out"];
  document.body.replaceChildren();
});

it("puts focus back on the same control when an answer that arrives later redraws the page", async () => {
  render();
  item("Settings").focus();
  let answer = () => {};
  const later = new Promise<void>((r) => (answer = r)).then(() => redrawKeepingFocus(render, MENU));
  answer();
  await later;
  expect(document.activeElement).toBe(item("Settings"));
  expect(item("Settings").isConnected).toBe(true);
});

it("finds the control by its key when the redraw moves it", () => {
  render();
  item("Sign out").focus();
  const back = keepFocus(MENU);
  names = ["Sign out", "Profile", "Settings"];
  render();
  back();
  expect(document.activeElement).toBe(item("Sign out"));
});

it("finds the control by its place when there's no key", () => {
  render();
  item("Settings").focus();
  redrawKeepingFocus(render, { within: ".menu", controls: ".item" });
  expect(document.activeElement).toBe(item("Settings"));
});

it("falls back when the control is gone or disabled after the redraw", () => {
  render();
  item("Settings").focus();
  disabled.add("Settings");
  redrawKeepingFocus(render, MENU);
  expect(document.activeElement).toBe(document.querySelector(".close"));
  item("Profile").focus();
  names = ["Settings"];
  redrawKeepingFocus(render, MENU);
  expect(document.activeElement).toBe(document.querySelector(".close"));
});

it("with a spot per control, a control that disappears before the focused one doesn't move focus onto another", () => {
  render();
  item("Sign out").focus();
  const spots = ["Profile", "Settings", "Sign out"].map((n) => ({ within: ".menu", controls: `.item[data-name="${n}"]`, fallback: ".close" }));
  names = ["Settings", "Sign out"];
  redrawKeepingFocus(render, ...spots);
  expect(document.activeElement).toBe(item("Sign out"));
});

it("leaves focus alone outside its controls, and when the control survives or focus moved on", () => {
  render();
  const outside = document.createElement("input");
  document.body.after(outside);
  outside.focus();
  redrawKeepingFocus(render, MENU);
  expect(document.activeElement).toBe(outside);
  outside.remove();

  item("Profile").focus();
  const back = keepFocus(MENU);
  render();
  item("Sign out").focus();
  back();
  expect(document.activeElement).toBe(item("Sign out"));
});
