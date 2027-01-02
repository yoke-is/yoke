// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cssPainter, followAlong, type Painter } from "./followAlong";
import { prepareSpeech } from "./prepare";
import { IDLE, type PlayerState } from "./player";

function reply(html: string): HTMLElement {
  const el = document.createElement("div");
  el.className = "reply-body";
  el.innerHTML = html;
  document.body.append(el);
  return el;
}

/** A painter that records what it was asked to paint, as text. */
function recorder() {
  const painted: { word: string | null; said: string[]; block: string | null }[] = [];
  const painter: Painter & { cleared: number } = {
    cleared: 0,
    paint: (word, said, block) => void painted.push({ word: word?.toString() ?? null, said: said.map(String), block: block?.tagName ?? null }),
    clear: () => void painter.cleared++,
  };
  return { painted, painter, last: () => painted.at(-1)! };
}

const HTML = "<p>Tests pass on <code>main</code> now.</p><p>See https://github.com/yoke-is/yoke for more.</p><pre><code>npm test</code></pre><p>Done.</p>";

function playing(root: Element, paragraph: number, word: [number, number] | null): PlayerState {
  return { ...IDLE, key: "p:t#0", status: "playing", paragraphs: prepareSpeech(root), paragraph, word: word && { start: word[0], len: word[1] } };
}

/** The [start, len] of `w` in paragraph `i`'s spoken text. */
function at(root: Element, i: number, w: string, from = 0): [number, number] {
  const text = prepareSpeech(root)[i].text;
  return [text.indexOf(w, from), w.length];
}

describe("followAlong", () => {
  beforeEach(() => document.body.replaceChildren());

  it("paints the word being said, with what came before it in the reply tinted", async () => {
    const root = reply(HTML);
    const { painter, last } = recorder();
    const follow = followAlong(() => root, painter);
    const s = playing(root, 0, at(root, 0, "main"));
    follow(s);
    expect(last()).toEqual({ word: "main", said: ["Tests pass on "], block: "P" });
    // A spoken link maps back to the URL on the page; earlier paragraphs are all said.
    follow({ ...s, paragraph: 1, word: { start: at(root, 1, "link to github.com")[0], len: "link to github.com".length } });
    expect(last().word).toBe("https://github.com/yoke-is/yoke");
    expect(last().said).toEqual(["Tests pass on main now.", "See "]);
  });

  it("maps a word after omitted code to the page text that follows the code block", () => {
    const root = reply(HTML);
    const { painter, last } = recorder();
    const follow = followAlong(() => root, painter);
    const ps = prepareSpeech(root);
    const done = ps.findIndex((p) => p.text === "Done.");
    follow({ ...playing(root, done, [0, 4]) });
    expect(last().word).toBe("Done");
  });

  it("only moves forward when a voice reports a range that starts earlier", () => {
    const root = reply("<p>Look at yoke-0stj.16 then merge.</p>");
    const { painter, last } = recorder();
    const follow = followAlong(() => root, painter);
    const s = playing(root, 0, at(root, 0, "then"));
    follow(s);
    follow({ ...s, word: { start: at(root, 0, "yoke")[0], len: 4 } });
    expect(last().word).toBe("then");
    follow({ ...s, word: { start: at(root, 0, "merge")[0], len: 5 } });
    expect(last().word).toBe("merge");
  });

  it("starts over at each paragraph, and scrolls only when the paragraph changes", () => {
    const root = reply("<p>One two.</p><p>Three four.</p>");
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const { painter, last } = recorder();
    const follow = followAlong(() => root, painter);
    follow(playing(root, 0, [4, 3]));
    follow(playing(root, 0, [0, 3]));
    expect(scrolled).toHaveBeenCalledTimes(1);
    follow(playing(root, 1, [0, 5]));
    expect(last().word).toBe("Three");
    expect(scrolled).toHaveBeenCalledTimes(2);
  });

  it("leaves a person who scrolled away from the reading where they are, and follows again once they're back", () => {
    const thread = document.createElement("div");
    thread.style.overflowY = "auto";
    document.body.append(thread);
    Object.defineProperty(thread, "scrollHeight", { value: 5000 });
    Object.defineProperty(thread, "clientHeight", { value: 800 });
    // The reply sits in a box that scrolls only sideways (it computes overflow-y: auto too).
    const wide = document.createElement("div");
    wide.style.overflowX = "auto";
    wide.style.overflowY = "auto";
    thread.append(wide);
    const root = reply("<p>One two.</p><p>Three four.</p><p>Five six.</p><p>Seven.</p>");
    wide.append(root);
    const [p1, p2, p3, p4] = [...root.querySelectorAll("p")];
    // The thread shows 0–800px; the reply is far below it, at the end of the thread.
    const box = (el: Element, top: number) => vi.spyOn(el, "getBoundingClientRect").mockReturnValue({ top, bottom: top + 40 } as DOMRect);
    box(thread, 0).mockReturnValue({ top: 0, bottom: 800 } as DOMRect);
    for (const [i, el] of [root, wide, p1, p2, p3, p4].entries()) box(el, 2000 + i * 40);
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const follow = followAlong(() => root, recorder().painter);
    follow(playing(root, 0, [0, 3]));
    follow(playing(root, 1, [0, 5]));
    expect(scrolled).not.toHaveBeenCalled();
    // The person scrolls back down to the reading: the next paragraph is followed.
    box(p2, 400);
    follow(playing(root, 2, [0, 4]));
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled.mock.contexts[0]).toBe(p3);
  });

  it("follows only once the page has heard where the person is, as after a slow redraw", async () => {
    const { STILL } = await import("../scrollStill");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    STILL.ms = 50;
    try {
      const thread = document.createElement("div");
      thread.style.overflowY = "auto";
      document.body.append(thread);
      Object.defineProperty(thread, "scrollHeight", { value: 5000 });
      Object.defineProperty(thread, "clientHeight", { value: 800 });
      const root = reply("<p>One two.</p><p>Three four.</p>");
      thread.append(root);
      const box = (el: Element, top: number, bottom: number) => vi.spyOn(el, "getBoundingClientRect").mockReturnValue({ top, bottom } as DOMRect);
      box(thread, 0, 800);
      const p1 = root.querySelector("p")!;
      box(p1, 400, 440);
      const scrolled = vi.fn();
      Element.prototype.scrollIntoView = scrolled;
      const follow = followAlong(() => root, recorder().painter);
      follow(playing(root, 1, [0, 5]));
      expect(scrolled).not.toHaveBeenCalled();
      // Where they had gone arrives: far from the reading.
      box(p1, 2400, 2440);
      vi.advanceTimersByTime(100);
      expect(scrolled).not.toHaveBeenCalled();
      box(p1, 400, 440);
      follow(playing(root, 0, [0, 3]));
      vi.advanceTimersByTime(100);
      expect(scrolled).toHaveBeenCalledTimes(1);
    } finally {
      STILL.ms = 0;
      vi.useRealTimers();
    }
  });

  it("stops following once the person scrolls up during a reading, though it is in view, until they scroll down", () => {
    const root = reply("<p>One two.</p><p>Three four.</p><p>Five six.</p><p>Seven.</p><p>Eight.</p>");
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const wheel = (deltaY: number) => document.body.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true }));
    // A scroll up before the reading began doesn't count against it.
    wheel(-40);
    const follow = followAlong(() => root, recorder().painter);
    follow(playing(root, 0, [0, 3]));
    expect(scrolled).toHaveBeenCalledTimes(1);
    wheel(-12);
    follow(playing(root, 1, [0, 5]));
    expect(scrolled).toHaveBeenCalledTimes(1);
    // A key typed in a text box moves its caret, so it doesn't count as scrolling back down.
    const field = document.body.appendChild(document.createElement("textarea"));
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    follow(playing(root, 2, [0, 4]));
    expect(scrolled).toHaveBeenCalledTimes(1);
    wheel(30);
    follow(playing(root, 3, [0, 5]));
    expect(scrolled).toHaveBeenCalledTimes(2);
    // A key up on the page counts as a scroll up.
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }));
    follow(playing(root, 4, [0, 5]));
    expect(scrolled).toHaveBeenCalledTimes(2);
  });

  it("counts only a scroll over the box the reading scrolls in, not one in a panel beside it", () => {
    const box = (el: HTMLElement) => {
      el.style.overflowY = "auto";
      Object.defineProperty(el, "scrollHeight", { value: 5000 });
      Object.defineProperty(el, "clientHeight", { value: 800 });
      return el;
    };
    const thread = box(document.body.appendChild(document.createElement("div")));
    const panel = box(document.body.appendChild(document.createElement("aside")));
    const root = reply("<p>One.</p><p>Two.</p><p>Three.</p><p>Four.</p>");
    thread.append(root);
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const wheel = (el: Element, deltaY: number) => el.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true }));
    const follow = followAlong(() => root, recorder().painter);
    follow(playing(root, 0, [0, 3]));
    wheel(panel, -30);
    follow(playing(root, 1, [0, 3]));
    expect(scrolled).toHaveBeenCalledTimes(2);
    // Up in the thread, over something a redraw then takes away, then down and up in the panel:
    // the thread's scroll up still stands.
    const under = root.querySelector("p")!.appendChild(document.createElement("span"));
    wheel(under, -30);
    under.remove();
    wheel(panel, 30);
    follow(playing(root, 2, [0, 5]));
    wheel(panel, -30);
    follow(playing(root, 3, [0, 4]));
    expect(scrolled).toHaveBeenCalledTimes(2);
  });

  it("where the page itself scrolls, doesn't count a scroll in a box of its own", () => {
    const panel = document.body.appendChild(document.createElement("aside"));
    panel.style.overflowY = "auto";
    Object.defineProperty(panel, "scrollHeight", { value: 5000 });
    Object.defineProperty(panel, "clientHeight", { value: 800 });
    const root = reply("<p>One.</p><p>Two.</p><p>Three.</p>");
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const follow = followAlong(() => root, recorder().painter);
    follow(playing(root, 0, [0, 3]));
    // A scroll in the panel, which a redraw then takes away before the next paragraph.
    panel.dispatchEvent(new WheelEvent("wheel", { deltaY: -30, bubbles: true }));
    panel.remove();
    follow(playing(root, 1, [0, 3]));
    expect(scrolled).toHaveBeenCalledTimes(2);
    root.dispatchEvent(new WheelEvent("wheel", { deltaY: -30, bubbles: true }));
    // However many scrolls in other boxes come after, the page's own scroll up stands.
    const other = document.body.appendChild(panel);
    for (let i = 0; i < 150; i++) other.dispatchEvent(new WheelEvent("wheel", { deltaY: i % 2 ? 30 : -30, bubbles: true }));
    follow(playing(root, 2, [0, 5]));
    expect(scrolled).toHaveBeenCalledTimes(2);
  });

  it("follows the reply onto the page a chat redraw put up, and clears when reading ends", () => {
    const first = reply(HTML);
    const s = playing(first, 0, at(first, 0, "pass"));
    first.remove();
    const again = reply(HTML);
    const { painter, last } = recorder();
    let onPage = false;
    const paint = painter.paint;
    painter.paint = (word, said, block) => ((onPage = !!word && again.contains(word.startContainer)), paint(word, said, block));
    const follow = followAlong(() => again, painter);
    follow(s);
    expect(last().word).toBe("pass");
    expect(onPage).toBe(true);
    follow(IDLE);
    expect(painter.cleared).toBeGreaterThan(0);
  });

  it("paints nothing over a redrawn reply whose text changed", () => {
    const first = reply("<p>Old words here.</p>");
    const s = playing(first, 0, [4, 5]);
    first.remove();
    const changed = reply("<p>Brand new words.</p>");
    const { painter, painted } = recorder();
    followAlong(() => changed, painter)(s);
    expect(painted).toEqual([]);
    expect(painter.cleared).toBeGreaterThan(0);
  });
});

describe("cssPainter", () => {
  beforeEach(() => document.body.replaceChildren());

  it("sets the speaking and spoken highlights where the Highlight API exists", () => {
    const root = reply("<p>One two.</p>");
    const map = new Map<string, Range[]>();
    const win = { CSS: { highlights: { set: (n: string, h: { ranges: Range[] }) => map.set(n, h.ranges), delete: (n: string) => map.delete(n) } }, Highlight: class { ranges: Range[]; constructor(...r: Range[]) { this.ranges = r; } } };
    const painter = cssPainter(win as unknown as typeof globalThis);
    const word = document.createRange();
    word.setStart(root.querySelector("p")!.firstChild!, 4);
    word.setEnd(root.querySelector("p")!.firstChild!, 7);
    painter.paint(word, [], root.querySelector("p"));
    expect(map.get("speaking")?.map(String)).toEqual(["two"]);
    expect(root.querySelector(".speaking-block")).toBeNull();
    painter.clear();
    expect(map.size).toBe(0);
  });

  it("outlines the paragraph being read where it doesn't", () => {
    const root = reply("<p>One.</p><p>Two.</p>");
    const [a, b] = root.querySelectorAll("p");
    const painter = cssPainter({} as typeof globalThis);
    painter.paint(null, [], a);
    expect(a.classList.contains("speaking-block")).toBe(true);
    painter.paint(null, [], b);
    expect(a.classList.contains("speaking-block")).toBe(false);
    expect(b.classList.contains("speaking-block")).toBe(true);
    painter.clear();
    expect(root.querySelector(".speaking-block")).toBeNull();
  });
});
