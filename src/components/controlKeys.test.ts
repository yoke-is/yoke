// @vitest-environment happy-dom
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { focusBefore, followModal, installControlKeys, type FocusBefore } from "./controlKeys";

beforeAll(installControlKeys);
afterEach(() => {
  document.body.replaceChildren();
  followModal({ page: null, x: null });
});

const at = () => document.activeElement?.id;
const focus = (id: string) => document.getElementById(id)!.focus();
function press(key: string, init: KeyboardEventInit = {}) {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  (document.activeElement ?? document.body).dispatchEvent(e);
  return e;
}
const page = (html: string) => (document.body.innerHTML = html);
const WINDOW = '<button id="behind">Behind</button><div role="dialog" aria-modal="true" id="w"><button id="a">A</button><button disabled>B</button>' +
  '<div hidden><button>C</button></div><input type="radio" name="r" id="r1"><input type="radio" name="r" id="r2" checked><button id="z">Z</button></div>';

describe("Tab in a window", () => {
  it("goes round what can take focus, and a radio group is one stop", () => {
    page(WINDOW);
    focus("a");
    const went = ["Tab", "Tab", "Tab"].map((k) => (press(k), at()));
    expect(went).toEqual(["r2", "z", "a"]);
    press("Tab", { shiftKey: true });
    expect(at()).toBe("z");
  });

  it("comes in from the page behind", () => {
    page(WINDOW);
    focus("behind");
    press("Tab");
    expect(at()).toBe("a");
  });

  it("is left alone with no window open, in a picker drawn over the window, under a native dialog, and once handled", () => {
    page('<button id="behind"></button>');
    focus("behind");
    expect(press("Tab").defaultPrevented).toBe(false);
    page(`${WINDOW}<div role="dialog"><button id="over">Over</button></div>`);
    focus("over");
    expect(press("Tab").defaultPrevented).toBe(false);
    page(`${WINDOW}<dialog open><button id="native">N</button></dialog>`);
    focus("native");
    expect(press("Tab").defaultPrevented).toBe(false);
    page(WINDOW);
    focus("a");
    document.getElementById("a")!.addEventListener("keydown", (e) => e.preventDefault());
    press("Tab");
    expect(at()).toBe("a");
  });
});

describe("the arrows", () => {
  it("leave a field and a set of choices inside a menu alone, and a key with a modifier", () => {
    page('<div role="menu"><button role="menuitem" id="one"></button><input id="field"><div role="radiogroup"><button role="radio" id="radio"></button></div><button role="menuitem" id="two"></button></div>');
    for (const id of ["field", "radio"]) {
      focus(id);
      expect(press("End").defaultPrevented).toBe(false);
    }
    focus("one");
    press("ArrowDown", { metaKey: true });
    expect(at()).toBe("one");
    press("ArrowUp");
    expect(at()).toBe("two");
  });

  it("move between tabs left and right only", () => {
    page('<div role="tablist"><button role="tab" id="t1"></button><button id="close"></button><button role="tab" id="t2"></button></div>');
    focus("t1");
    press("ArrowDown");
    expect(at()).toBe("t1");
    press("ArrowRight");
    expect(at()).toBe("t2");
    press("ArrowRight");
    expect(at()).toBe("t1");
  });
});

describe("followModal", () => {
  /** A draw that was given `before`, and what it queued. */
  const drawn = async (before: FocusBefore | HTMLElement | null) => (followModal(before && "page" in before ? before : { page: before, x: null }), await Promise.resolve());

  it("moves focus into a window that opened, and back to what opened it once it closes", async () => {
    page('<button id="behind"></button>');
    focus("behind");
    document.body.insertAdjacentHTML("beforeend", '<div role="dialog" aria-modal="true" id="w"><button id="a"></button></div>');
    await drawn(document.getElementById("behind"));
    expect(at()).toBe("w");
    document.getElementById("w")!.remove();
    await drawn(null);
    expect(at()).toBe("behind");
  });

  it("leaves focus the window or its closing already placed, in a microtask too", async () => {
    page('<button id="behind"></button><button id="other"></button><div role="dialog" aria-modal="true" id="w"><input id="a"></div>');
    queueMicrotask(() => focus("a"));
    await drawn(document.getElementById("behind"));
    expect(at()).toBe("a");
    document.getElementById("w")!.remove();
    focus("other");
    await drawn(null);
    expect(at()).toBe("other");
  });

  it("goes back to what had focus at the draw that opened the window, when one press draws twice", async () => {
    page('<button id="item"></button><button id="row"></button>');
    const item = document.getElementById("item");
    item!.remove();
    followModal({ page: item, x: null });
    document.body.insertAdjacentHTML("beforeend", '<div role="dialog" aria-modal="true" id="w"></div>');
    await drawn(document.getElementById("row"));
    document.getElementById("w")!.remove();
    await drawn(null);
    expect(at()).toBe("row");
  });

  it("goes back to the page when a redraw had already met another window, such as the search palette", async () => {
    page('<button id="behind"></button><div role="dialog" aria-modal="true" id="palette"><input id="search"></div>');
    focus("search");
    await drawn(focusBefore());
    document.getElementById("palette")!.remove();
    focus("behind");
    const before = focusBefore();
    document.body.insertAdjacentHTML("beforeend", '<div role="dialog" aria-modal="true" id="w"></div>');
    await drawn(before);
    document.getElementById("w")!.remove();
    await drawn(focusBefore());
    expect(at()).toBe("behind");
  });

  it("leaves focus in a page's live preview over the window, as a redraw comes", async () => {
    page('<button id="behind"></button><div role="dialog" aria-modal="true" id="w"><button id="a"></button></div>');
    await drawn(document.getElementById("behind"));
    document.body.insertAdjacentHTML("beforeend", '<dialog open aria-modal="false"><input id="live"></dialog>');
    focus("live");
    await drawn(focusBefore());
    expect(at()).toBe("live");
    expect(press("Tab").defaultPrevented).toBe(false);
    // The window still goes back to what opened it.
    document.querySelector("dialog")!.remove();
    document.getElementById("w")!.remove();
    await drawn(focusBefore());
    expect(at()).toBe("behind");
  });

  it("takes focus from a live preview the window opened over, and gives it back", async () => {
    page('<div id="app"></div><dialog open aria-modal="false"><input id="live"></dialog>');
    focus("live");
    const before = focusBefore();
    document.getElementById("app")!.innerHTML = '<div role="dialog" aria-modal="true" id="w"></div>';
    await drawn(before);
    expect(at()).toBe("w");
    document.getElementById("w")!.remove();
    await drawn(focusBefore());
    expect(at()).toBe("live");
  });

  it("a second window takes focus from a preview over the first, which still goes back to its opener", async () => {
    page('<button id="behind"></button><div id="app"><div role="dialog" aria-modal="true" aria-label="Card" id="w"></div></div>');
    await drawn(document.getElementById("behind"));
    document.body.insertAdjacentHTML("beforeend", '<dialog open aria-modal="false"><button id="reload"></button></dialog>');
    focus("reload");
    const before = focusBefore();
    document.getElementById("app")!.insertAdjacentHTML("beforeend", '<div role="dialog" aria-modal="true" aria-label="Shortcuts" id="sheet"></div>');
    await drawn(before);
    expect(at()).toBe("sheet");
    document.getElementById("sheet")!.remove();
    await drawn(focusBefore());
    document.querySelector("dialog")!.remove();
    document.getElementById("w")!.remove();
    await drawn(focusBefore());
    expect(at()).toBe("behind");
  });

  it("a redraw that builds a window anew leaves focus on its X, and closing it goes to no other window's X", async () => {
    const sheet = '<div role="dialog" aria-modal="true" aria-label="Sheet" id="w"><button class="dialog-x" id="x"></button></div>';
    page(`<button id="behind"></button><div role="dialog" aria-label="Update ready"><button class="dialog-x" id="update"></button></div><div id="app">${sheet}</div>`);
    await drawn(document.getElementById("behind"));
    focus("x");
    const before = focusBefore();
    document.getElementById("app")!.innerHTML = sheet;
    await drawn(before);
    expect(at()).toBe("x");
    const last = focusBefore();
    document.getElementById("app")!.replaceChildren();
    await drawn(last);
    expect(at()).toBe("behind");
  });

  it("keeps the first opener while one window gives way to a native dialog", async () => {
    page('<button id="behind"></button><div role="dialog" aria-modal="true" id="w"></div>');
    await drawn(document.getElementById("behind"));
    document.getElementById("w")!.outerHTML = '<dialog open id="d"></dialog>';
    await drawn(null);
    document.getElementById("d")!.remove();
    await drawn(null);
    expect(at()).toBe("behind");
  });
});

it("leaves a Sketch workspace's keyboard and focus with its own editor", async () => {
  page('<div class="sketch-workspace" role="dialog" aria-modal="true"><textarea id="drawing"></textarea><div role="dialog" aria-modal="true"><button id="format">Format</button></div></div>');
  focus('drawing');
  expect(press('Tab').defaultPrevented).toBe(false);
  expect(at()).toBe('drawing');
  await followModal(focusBefore());
  await Promise.resolve();
  expect(at()).toBe('drawing');
});


it("leaves the message box alone beside a collapsed sketch's editor picker", async () => {
  page('<textarea id="message"></textarea><section class="inline-sketch"><div class="canvas-host"><div role="dialog" aria-modal="true"><button>Format</button></div></div></section>');
  focus("message");
  expect(press("Tab").defaultPrevented).toBe(false);
  expect(at()).toBe("message");
  followModal(focusBefore());
  await Promise.resolve();
  expect(at()).toBe("message");
});
