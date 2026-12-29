// Follow-along: while a reply is read aloud, the word being said is highlighted and the words
// already said are tinted. Painted with the CSS Custom Highlight API; where that is missing
// (macOS 13), the paragraph being read is outlined instead.
import { prepareSpeech, spokenRange, type SpokenParagraph } from "./prepare";
import type { PlayerState } from "./player";
import { followsReading, type Span } from "./followAlongLogic";
import { STILL, whenStill } from "../scrollStill";

export type Painter = {
  /** `word` is the word being said, `said` what was read before it, `block` its paragraph. */
  paint(word: Range | null, said: Range[], block: Element | null): void;
  clear(): void;
};

const BLOCKS = "p, li, td, th, pre, blockquote, h1, h2, h3, h4, h5, h6";

type HighlightCtor = new (...ranges: Range[]) => unknown;
type HighlightRegistry = { set(name: string, h: unknown): void; delete(name: string): void };

export function cssPainter(win: typeof globalThis = globalThis): Painter {
  const registry = (win.CSS as unknown as { highlights?: HighlightRegistry } | undefined)?.highlights;
  const Highlight = (win as unknown as { Highlight?: HighlightCtor }).Highlight;
  let outlined: Element | null = null;
  const unoutline = () => {
    outlined?.classList.remove("speaking-block");
    outlined = null;
  };
  if (registry && Highlight) {
    return {
      paint(word, said) {
        if (word) registry.set("speaking", new Highlight(word));
        else registry.delete("speaking");
        registry.set("spoken", new Highlight(...said));
      },
      clear() {
        registry.delete("speaking");
        registry.delete("spoken");
      },
    };
  }
  return {
    paint(_word, _said, block) {
      if (block === outlined) return;
      unoutline();
      block?.classList.add("speaking-block");
      outlined = block;
    },
    clear: unoutline,
  };
}

const connected = (ps: SpokenParagraph[]) => ps.every((p) => p.pieces.every((x) => x.from.node.isConnected && x.to.node.isConnected));
const sameText = (a: SpokenParagraph[], b: SpokenParagraph[]) => a.length === b.length && a.every((p, i) => p.text === b[i].text);

function blockOf(range: Range | null): Element | null {
  const node = range?.startContainer;
  const el = node && (node.nodeType === 1 ? (node as Element) : node.parentElement);
  return el?.closest(BLOCKS) ?? el ?? null;
}

const UP_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);
const DOWN_KEYS = new Set(["ArrowDown", "PageDown", "End"]);

/** A scroll by the person: its number in order, and whether it went up. */
type Scroll = { n: number; up: boolean };
/** The latest scroll of each box a wheel or trackpad turned (`page`: the page itself), and the
 *  latest by key, which moves whatever the reader is looking at. */
type Scrolls = { count: number; byBox: WeakMap<Element, Scroll>; page: Scroll | null; key: Scroll | null };

/** One record for each place listened to, however many readers follow along there. */
const heard = new WeakMap<EventTarget, Scrolls>();

function scrolls(input: EventTarget): Scrolls {
  const known = heard.get(input);
  if (known) return known;
  const s: Scrolls = { count: 0, byBox: new WeakMap(), page: null, key: null };
  // The box a wheel turns is found when it turns: a redraw can replace what was under the pointer.
  // A trackpad sends many over the same element, so the last one found is kept.
  let last: { target: EventTarget | null; box: Element | null } = { target: null, box: null };
  input.addEventListener("wheel", (e) => {
    const dy = (e as WheelEvent).deltaY;
    if (!dy) return;
    if (e.target !== last.target) last = { target: e.target, box: e.target instanceof Element ? scrollerAt(e.target) : null };
    const scroll = { n: ++s.count, up: dy < 0 };
    if (last.box) s.byBox.set(last.box, scroll);
    else s.page = scroll;
  }, { capture: true, passive: true });
  input.addEventListener("keydown", (e) => {
    const { key, target } = e as KeyboardEvent;
    // Keys in a text box move its caret, not the page.
    if (target instanceof Element && target.closest("input, textarea, [contenteditable]")) return;
    if (UP_KEYS.has(key)) s.key = { n: ++s.count, up: true };
    else if (DOWN_KEYS.has(key)) s.key = { n: ++s.count, up: false };
  }, { capture: true });
  heard.set(input, s);
  return s;
}

/** A player listener that paints the reading. `bodyOf(key)` finds the reply's body on the page
 *  now: a chat redraw replaces the nodes the reading was prepared from. `input` is where the
 *  person's scrolling is heard. */
export function followAlong(bodyOf: (key: string) => Element | null, painter: Painter = cssPainter(), input: EventTarget = document): (s: PlayerState) => void {
  let key: string | null = null;
  let paragraph = -1;
  let start = -1;
  let len = 0;
  let fresh: { root: Element; paragraphs: SpokenParagraph[] } | null = null;
  const scrolled = scrolls(input);
  // The scroll count when this reading began: a scroll up of the reading's box after it, not yet
  // undone by one down, means the person is reading something else.
  let began = 0;
  /** Whether the latest scroll of the box the reading is in, since the reading began, went up. */
  const scrolledAway = (reading: Element) => {
    const box = scrollerOf(reading);
    const latest = [box ? scrolled.byBox.get(box) : scrolled.page, scrolled.key]
      .filter((x): x is Scroll => !!x && x.n > began)
      .sort((a, b) => b.n - a.n)[0];
    return latest?.up ?? false;
  };

  let callOff = () => {};
  const reset = () => {
    callOff();
    key = null;
    paragraph = -1;
    start = -1;
    fresh = null;
    painter.clear();
  };

  /** The reading's paragraphs on the current page, or null if the reply isn't shown. */
  function onPage(s: PlayerState): SpokenParagraph[] | null {
    if (connected(s.paragraphs)) return s.paragraphs;
    const root = bodyOf(s.key!);
    if (!root?.isConnected) return null;
    if (fresh?.root !== root) {
      const paragraphs = prepareSpeech(root);
      fresh = sameText(paragraphs, s.paragraphs) ? { root, paragraphs } : null;
    }
    return fresh?.paragraphs ?? null;
  }

  return (s) => {
    if (s.status !== "playing" || !s.key) {
      if (key !== null) reset();
      return;
    }
    if (s.key !== key) {
      reset();
      key = s.key;
      began = scrolled.count;
    }
    const newParagraph = s.paragraph !== paragraph;
    if (newParagraph) {
      paragraph = s.paragraph;
      start = -1;
    }
    // A voice can report a range that starts before the last one (a hyphenated id did):
    // the highlight only moves forward.
    if (s.word && s.word.start > start) ({ start, len } = s.word);
    const ps = onPage(s);
    if (!ps) {
      painter.clear();
      return;
    }
    const p = ps[paragraph];
    const word = start >= 0 ? spokenRange(p, start, start + len) : null;
    const said = ps.slice(0, paragraph).map((x) => spokenRange(x, 0, x.text.length));
    if (start > 0) said.push(spokenRange(p, 0, start));
    const block = blockOf(word ?? spokenRange(p, 0, p.text.length));
    painter.paint(word, said.filter((r): r is Range => r !== null), block);
    if (newParagraph && block) {
      // What the person was watching: the paragraph just read, as the page now draws it, or at
      // the start, the reply.
      const before = paragraph > 0 ? blockOf(spokenRange(ps[paragraph - 1], 0, ps[paragraph - 1].text.length)) : null;
      const reading = before ?? block.closest(".reply-body") ?? block;
      // Someone scrolling up, away from the reading, keeps their place even while it's in view.
      const follow = () => {
        if (!scrolledAway(reading) && followsReading(reading.getBoundingClientRect(), viewOf(reading))) block.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
      };
      callOff();
      const box = scrollerOf(reading);
      if (box && STILL.ms) callOff = whenStill(box, () => false, follow);
      else follow();
    }
  };
}

/** The part of the page `el` scrolls in: its nearest ancestor that scrolls up and down, else the
 *  window. One that only scrolls sideways (a code block or a wide table) computes overflow-y as
 *  auto too, but holds no more than it shows. */
function viewOf(el: Element): Span {
  return scrollerOf(el)?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight };
}

/** The nearest ancestor of `el` that scrolls up and down, if any. */
function scrollerOf(el: Element): Element | null {
  return el.parentElement ? scrollerAt(el.parentElement) : null;
}

/** `el` or its nearest ancestor that scrolls up and down, short of the page itself. */
function scrollerAt(el: Element): Element | null {
  for (let a: Element | null = el; a && a !== document.body && a !== document.documentElement; a = a.parentElement) if (scrollsUpAndDown(a)) return a;
  return null;
}

/** Whether `el` scrolls up and down. */
const scrollsUpAndDown = (el: Element) => /(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight;
