// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { readsSame, setClocks, shows } from "./arrivalRedraw";

const part = (html: string) => Object.assign(document.createElement("aside"), { innerHTML: html });

it("a chat shows its own project's messages, and how its messages to another project stand", () => {
  expect(shows("p", [{ to: "p" }], new Set(["p"]))).toBe(true);
  expect(shows("p", [{ to: "p" }, { to: "q" }], new Set(["q"]))).toBe(true);
  expect(shows("p", [{ to: "p" }], new Set(["q"]))).toBe(false);
});

it("a part reads the same while only its clocks moved", () => {
  const row = (clock: string, name = "wren") => part(`<b>${name}</b><span class="ring"><i>${clock}</i></span><span data-retires-at="9">${clock}</span><span data-since="1">${clock}</span>`);
  expect(readsSame(row("4:59"), row("4:58"))).toBe(true);
  expect(readsSame(row("4:59"), row("4:59", "scout"))).toBe(false);
  expect(readsSame(part("<b>4:59</b>"), part("<b>4:58</b>"))).toBe(false);
  // Another countdown, not the same one further on.
  expect(readsSame(part('<span data-since="1">1s</span>'), part('<span data-since="2">1s</span>'))).toBe(false);
});

it("sets the clocks of the part on the page, and replaces nothing else", () => {
  const row = (clock: string) => part(`<b>wren</b><span class="ring"><i>${clock}</i></span><span data-since="1">${clock}</span>`);
  const was = row("1s");
  const kept = [...was.children];
  setClocks(was, row("2s"));
  expect([...was.children]).toEqual(kept);
  expect(was.children[0]).toBe(kept[0]);
  expect(was.textContent).toBe("wren2s2s");
});
