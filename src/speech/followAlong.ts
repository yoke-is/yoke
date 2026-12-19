// Follow-along: while a reply is read aloud, the word being said is highlighted and the words
// already said are tinted. Painted with the CSS Custom Highlight API; where that is missing
// (macOS 13), the paragraph being read is outlined instead.
import { prepareSpeech, spokenRange, type SpokenParagraph } from "./prepare";
import type { PlayerState } from "./player";
import { followsReading, type Span } from "./followAlongLogic";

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

/** The person's scrolls by wheel, trackpad or key, counted: `up()` is the count at their latest
 *  scroll up, or -1 once a scroll down came after it. */
function scrolls(input: EventTarget): { count: () => number; up: () => number } {
  let count = 0;
  let up = -1;
  const went = (isUp: boolean) => {
    count++;
    up = isUp ? count : -1;
  };
  input.addEventListener("wheel", (e) => {
    const dy = (e as WheelEvent).deltaY;
    if (dy) went(dy < 0);
  }, { capture: true, passive: true });
  input.addEventListener("keydown", (e) => {
    const { key, target } = e as KeyboardEvent;
    // Keys in a text box move its caret, not the page.
    if (target instanceof Element && target.closest("input, textarea, [contenteditable]")) return;
    if (UP_KEYS.has(key)) went(true);
    else if (DOWN_KEYS.has(key)) went(false);
  }, { capture: true });
  return { count: () => count, up: () => up };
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
  // The scroll count when this reading began: a scroll up after it, not yet undone by one down,
  // means the person is reading something else.
  let began = 0;

  const reset = () => {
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
      began = scrolled.count();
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
      if (scrolled.up() <= began && followsReading(reading.getBoundingClientRect(), viewOf(reading))) block.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    }
  };
}

/** The part of the page `el` scrolls in: its nearest ancestor that scrolls up and down, else the
 *  window. One that only scrolls sideways (a code block or a wide table) computes overflow-y as
 *  auto too, but holds no more than it shows. */
function viewOf(el: Element): Span {
  for (let a = el.parentElement; a; a = a.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(a).overflowY) && a.scrollHeight > a.clientHeight) return a.getBoundingClientRect();
  }
  return { top: 0, bottom: window.innerHeight };
}
