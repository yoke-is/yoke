// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { opensOnClick } from "./threadClick";

describe("a click on a message", () => {
  let list: HTMLElement;
  const open = vi.fn();
  const at = (selector: string) => list.querySelector<HTMLElement>(selector)!;
  const press = (el: Element, more: MouseEventInit = {}, from: MouseEventInit = {}) => {
    el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 10, clientY: 10, ...from }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 10, clientY: 10, detail: 1, ...more }));
  };
  const opened = () => { vi.advanceTimersByTime(1000); return open.mock.calls.map(([id]) => id); };

  beforeEach(() => {
    vi.useFakeTimers();
    open.mockReset();
    document.body.innerHTML = `<div id="list"><p id="between">Between</p>
      <div class="msg" data-msg="a#0" tabindex="-1"><p>Words <a href="#x">link</a> <button><b>pill</b></button> <img alt=""></p>
        <details class="msg-menu"><summary>More</summary><div class="items">Copy</div></details>
        <details class="reaction-add"><summary>React</summary></details></div></div>`;
    list = document.getElementById("list")!;
    opensOnClick(list, open);
  });
  afterEach(() => {
    getSelection()?.removeAllRanges();
    vi.useRealTimers();
  });

  it("opens the thread of the message, not of a reply's own key", () => {
    press(at("p:not(#between)"));
    expect(opened()).toEqual(["a"]);
  });

  it.each(["a", "button b", "img", "summary", ".items", "#between"])("leaves a press on %s alone", (selector) => {
    press(at(selector));
    expect(opened()).toEqual([]);
  });

  it.each([{ metaKey: true }, { shiftKey: true }, { button: 1 }])("leaves %o alone", (more) => {
    press(at(".msg"), more);
    expect(opened()).toEqual([]);
  });

  it("leaves a press something else took alone", () => {
    at(".msg p").addEventListener("click", (e) => e.preventDefault());
    press(at(".msg p"));
    expect(opened()).toEqual([]);
  });

  it("opens nothing after a drag or a double click", () => {
    press(at(".msg"), { clientX: 60 });
    expect(opened()).toEqual([]);
    press(at(".msg"));
    vi.advanceTimersByTime(200);
    press(at(".msg"), { detail: 2 });
    expect(opened()).toEqual([]);
  });

  it("opens nothing while words are selected, nor on the press that lets go of them", () => {
    const select = () => getSelection()!.selectAllChildren(at(".msg p"));
    select();
    press(at(".msg"));
    expect(opened()).toEqual([]);
    select();
    at(".msg").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 10, clientY: 10 }));
    getSelection()!.removeAllRanges();
    at(".msg").dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 10, clientY: 10, detail: 1 }));
    expect(opened()).toEqual([]);
  });

  it.each([".msg-menu", ".reaction-add"])("opens nothing on the press that closes an open %s", (kind) => {
    const menu = at(kind) as HTMLDetailsElement;
    menu.open = true;
    at(".msg p").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 10, clientY: 10 }));
    menu.open = false;
    at(".msg p").dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 10, clientY: 10, detail: 1 }));
    expect(opened()).toEqual([]);
    press(at(".msg p"));
    expect(opened()).toEqual(["a"]);
  });

  it("opens nothing once the chat has left the page", () => {
    press(at(".msg"));
    list.remove();
    expect(opened()).toEqual([]);
  });
});
