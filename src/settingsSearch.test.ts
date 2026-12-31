// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { settingsSearch } from "./settingsSearch";

it("does not move focus to a different setting after duplicate labels redraw", () => {
  const section = document.createElement("section");
  const draw = () => {
    section.innerHTML = '<h2>Accounts</h2><button id="first">Change</button><button id="second">Change</button>';
  };
  draw();
  const search = settingsSearch(document.createElement("nav"), () => [section], () => {});
  document.body.append(search.element, section);
  try {
    const input = search.element.querySelector("input")!;
    input.value = "change";
    input.dispatchEvent(new Event("input"));
    const buttons = () => search.element.querySelectorAll<HTMLButtonElement>(".settings-search-results button");
    const oldButton = buttons()[1];
    draw();
    oldButton.click();
    expect(section.querySelector(".settings-search-highlight")).toBeNull();
    buttons()[1].click();
    expect(section.querySelector(".settings-search-highlight")?.id).toBe("second");
    expect(document.activeElement?.id).toBe("second");
  } finally {
    search.dispose();
    search.element.remove();
    section.remove();
  }
});

function mounted(html: string) {
  const section = document.createElement("section");
  section.innerHTML = html;
  const nav = document.createElement("nav");
  const search = settingsSearch(nav, () => [section], () => {});
  document.body.append(search.element, section);
  const input = search.element.querySelector("input")!;
  const type = (text: string) => {
    input.value = text;
    input.dispatchEvent(new Event("input"));
  };
  const key = (target: Element, k: string, keyCode = 0) => {
    const e = new KeyboardEvent("keydown", { key: k, keyCode, bubbles: true, cancelable: true });
    target.dispatchEvent(e);
    return e;
  };
  const buttons = () => [...search.element.querySelectorAll<HTMLButtonElement>(".settings-search-results button")];
  const done = () => { search.dispose(); search.element.remove(); section.remove(); };
  return { section, nav, search, input, type, key, buttons, done };
}

it("Escape clears a query and brings the sections back; with the box empty it goes on", () => {
  const t = mounted('<h2>Read aloud</h2><label>Use Google natural voice <input type="checkbox"></label>');
  try {
    t.type("google");
    expect(t.nav.hidden).toBe(true);
    const cleared = t.key(t.input, "Escape");
    expect(cleared.defaultPrevented).toBe(true);
    expect(t.input.value).toBe("");
    expect(t.nav.hidden).toBe(false);
    expect(t.buttons()).toEqual([]);
    expect(t.key(t.input, "Escape").defaultPrevented).toBe(false);

    // With the shortcut sheet (or any dialog or menu) over Settings, Escape is for it.
    t.type("google");
    const sheet = document.createElement("div");
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-modal", "true");
    document.body.append(sheet);
    expect(t.key(t.input, "Escape").defaultPrevented).toBe(false);
    expect(t.input.value).toBe("google");
    sheet.remove();
  } finally { t.done(); }
});

it("leaves the keys that an input method's word takes alone", () => {
  const t = mounted('<h2>Read aloud</h2><label>Default voice <select></select></label>');
  try {
    t.type("default");
    t.input.focus();
    for (const k of ["Enter", "ArrowDown", "Escape"]) expect(t.key(t.input, k, 229).defaultPrevented, k).toBe(false);
    expect([document.activeElement, t.input.value, t.section.querySelector(".settings-search-highlight")]).toEqual([t.input, "default", null]);
  } finally { t.done(); }
});

it("the arrow keys go from the box through the results and back", () => {
  const t = mounted('<h2>Read aloud</h2><label>Default voice <select></select></label><label>Default reading speed <select></select></label>');
  try {
    t.type("default");
    const [first, second] = t.buttons();
    t.input.focus();
    expect(t.key(t.input, "ArrowDown").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);
    t.key(first, "ArrowDown");
    expect(document.activeElement).toBe(second);
    t.key(second, "ArrowDown");
    expect(document.activeElement).toBe(second);
    t.key(second, "ArrowUp");
    t.key(first, "ArrowUp");
    expect(document.activeElement).toBe(t.input);
  } finally { t.done(); }
});

it("a query's results follow a setting added to a section that was already there, and keep focus when nothing changed", async () => {
  const t = mounted('<h2>Accounts</h2><label>Rename <input></label>');
  try {
    t.type("zebra");
    expect(t.buttons()).toEqual([]);
    const row = document.createElement("label");
    row.innerHTML = 'Zebra crossings <input type="checkbox">';
    t.section.append(row);
    t.search.scheduleRefresh([{ target: row } as unknown as MutationRecord]);
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(t.buttons().map((b) => b.textContent)).toEqual(["Zebra crossingsAccounts"]);
    const button = t.buttons()[0];
    button.focus();
    t.section.append(document.createElement("p"));
    t.search.scheduleRefresh([{ target: t.section } as unknown as MutationRecord]);
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(t.buttons()[0]).toBe(button);
    expect(document.activeElement).toBe(button);
  } finally { t.done(); }
});

it("⌘F reaches the box only while it is on screen", () => {
  const t = mounted('<h2>Updates</h2>');
  try {
    expect(t.search.focus()).toBe(true);
    expect(document.activeElement).toBe(t.input);
  } finally { t.done(); }
  expect(t.search.focus()).toBe(false);
});
