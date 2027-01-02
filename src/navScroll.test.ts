// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { keepingScroll } from "./scroll";
import { bringBack, HELD, newPlace, spots, watchScroll } from "./navScroll";

const frames = new Map<number, () => void>();
let asked = 0;
vi.stubGlobal("requestAnimationFrame", (f: () => void) => { frames.set(++asked, f); return asked; });
vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
const frame = () => { const due = [...frames.values()]; frames.clear(); for (const f of due) f(); };
watchScroll();

/** The page of `scope`, `long` px of it to scroll over. */
function page(scope: string, long: number) {
  const main = document.createElement("main");
  main.dataset.scrollScope = scope;
  const size = { long };
  let top = 0;
  Object.defineProperty(main, "scrollTop", { get: () => top, set: (to: number) => { top = Math.min(to, size.long); main.dispatchEvent(new Event("scroll")); } });
  document.body.replaceChildren(main);
  return { main, size };
}
beforeEach(() => {
  frames.clear();
  document.body.replaceChildren();
  newPlace();
});

/** Read Settings down to 900, go elsewhere, and come back to it still loading. */
async function comeBack() {
  page("settings", 2_000).main.scrollTop = 900;
  const kept = spots();
  page("board:a", 0);
  newPlace();
  const again = page("settings", 100);
  bringBack(kept);
  await Promise.resolve();
  expect(again.main.scrollTop).toBe(100);
  return again;
}

it("brings a page back to where it was once it is long enough", async () => {
  const { main, size } = await comeBack();
  size.long = 2_000;
  frame();
  expect(main.scrollTop).toBe(900);
  expect(frames.size).toBe(0);
});

it("brings a page back to that place's scroll, not to where the page was last left", async () => {
  const root = document.body;
  const show = (scope: string, long: number) => {
    let shown!: ReturnType<typeof page>;
    keepingScroll(root, () => { shown = page(scope, long); });
    return shown;
  };
  show("settings", 2_000);
  newPlace();
  const atTop = spots();
  show("settings", 2_000).main.scrollTop = 900;
  show("board:a", 0);
  const { main, size } = show("settings", 0);
  bringBack(atTop);
  await Promise.resolve();
  size.long = 2_000;
  frame();
  expect(main.scrollTop).toBe(0);
});

it("still knows where the page was when it is left again before that", async () => {
  await comeBack();
  expect([...spots().values()].map((s) => s.top)).toEqual([900]);
});

it("leaves a page alone once the person scrolls it, but not for the rest of the swipe back", async () => {
  const { main, size } = await comeBack();
  window.dispatchEvent(new WheelEvent("wheel", { deltaX: -30, deltaY: 1 }));
  frame();
  expect(frames.size).toBe(1);
  window.dispatchEvent(new WheelEvent("wheel", { deltaX: 0, deltaY: 30 }));
  size.long = 2_000;
  frame();
  expect(main.scrollTop).toBe(100);
});

it.each(["thread-list", "task-scroll"])("brings a %s read from its top back there, though it opens at its end", async (kind) => {
  /** One opened at its end, 500 px down. */
  const open = () => {
    const list = document.body.appendChild(document.createElement("div"));
    list.className = kind;
    list.addEventListener(HELD, held);
    Object.defineProperties(list, { scrollHeight: { value: 800 }, clientHeight: { value: 300 } });
    list.scrollTop = 500;
    return list;
  };
  const held = vi.fn();
  open();
  newPlace();
  const atEnd = spots();
  open().scrollTop = 0;
  document.body.firstElementChild!.remove();
  newPlace();
  const kept = spots();
  document.body.replaceChildren();
  bringBack(kept);
  await Promise.resolve();
  const list = open();
  frame();
  expect(list.scrollTop).toBe(0);
  // Its owner stops following what is new; one left at its end goes on doing that.
  expect(held).toHaveBeenCalled();
  held.mockClear();
  bringBack(atEnd);
  await Promise.resolve();
  expect(list.scrollTop).toBe(500);
  expect(held).not.toHaveBeenCalled();
});
