// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { fitAboveKeyboard } from "./keyboard";

const root = document.documentElement;
/** An iPhone's window: `innerHeight` stays at 844 whatever covers it. */
function phone() {
  vi.stubGlobal("innerHeight", 844);
  const scrollTo = vi.fn();
  vi.stubGlobal("scrollTo", scrollTo);
  const seen = Object.assign(new EventTarget(), { height: 844, scale: 1 });
  fitAboveKeyboard(seen as unknown as VisualViewport);
  const show = (height: number, scale = 1) => { Object.assign(seen, { height, scale }); seen.dispatchEvent(new Event("resize")); };
  return { show, scrollTo };
}
const drawn = () => [root.classList.contains("keyboard"), root.style.getPropertyValue("--seen")];
afterEach(() => { root.removeAttribute("class"); root.removeAttribute("style"); vi.unstubAllGlobals(); });

describe("the page above a phone's keyboard", () => {
  it("takes the height left above it, and its own back once it goes", () => {
    const { show, scrollTo } = phone();
    show(510);
    expect(drawn()).toEqual([true, "510px"]);
    expect(scrollTo).toHaveBeenLastCalledWith(0, 0);
    show(844);
    expect(drawn()).toEqual([false, ""]);
    expect(scrollTo).toHaveBeenCalledTimes(2);
  });

  it("leaves the page alone when someone zooms in, or a bar takes a little", () => {
    const { show, scrollTo } = phone();
    show(422, 2);
    expect(drawn()).toEqual([false, ""]);
    show(790);
    expect(drawn()).toEqual([false, ""]);
    expect(scrollTo).not.toHaveBeenCalled();
  });
});
