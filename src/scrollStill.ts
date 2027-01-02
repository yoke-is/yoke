// While a slow piece of work holds the page, macOS goes on scrolling it, and `scrollTop` keeps
// saying where the reader was before. Writing a scroll position then throws them back there. So
// code that scrolls a box by itself first gives the page a moment to hear where the reader is.

/** How long the page is left alone for the reader's position to arrive. One frame isn't enough in
 *  WebKit. Zero, as in the unit tests, trusts the position at once. */
export const STILL = { ms: 50 };
/** A pause that ran over by this much was itself held up, so the position may be old again. */
const LATE_MS = 50;
/** How many such pauses in a row are given up on: on a Mac too busy for a quiet one, what waits
 *  must still be drawn. */
const LATE_TRIES = 5;

/** Run `then` once `el`'s scroll position is the reader's and has stopped changing, and nothing is
 *  `busy`. It runs at the start of a frame, so what it changes and how it scrolls for that are seen
 *  together. Gives back what calls it off. */
export function whenStill(el: Element, busy: () => boolean, then: () => void): () => void {
  let late = 0;
  let timer: ReturnType<typeof setTimeout>;
  let frame = 0;
  // Nobody scrolls a page that is hidden, and it has no frames.
  const watched = () => el.isConnected && document.visibilityState !== "hidden";
  // What is scheduled here can outlive the page (a test file's environment torn down): then there is
  // nothing to scroll, and nothing `then` could draw on.
  const gone = () => typeof document === "undefined";
  const pause = () => {
    const from = performance.now();
    const top = el.scrollTop;
    timer = setTimeout(() => {
      if (gone()) return;
      if (!watched()) return then();
      // A scroll under way moves only as a frame is drawn, and a busy page may have drawn none yet.
      frame = requestAnimationFrame(() => {
        if (gone()) return;
        late = performance.now() - from > STILL.ms + LATE_MS ? late + 1 : 0;
        const heldUp = late > 0 && late <= LATE_TRIES;
        if (watched() && (heldUp || busy() || Math.abs(el.scrollTop - top) >= 1)) pause();
        else then();
      });
    }, STILL.ms);
  };
  pause();
  return () => {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
  };
}

/** How long after the reader's last wheel step, touch or scroll key a box counts as theirs to scroll:
 *  a trackpad glide keeps sending wheel steps, and a scroll key's animation runs about this long. */
export const READER_MS = 250;

/** Run `then` at each wheel step, touch or scroll key of the reader's in `el`, until `signal` ends it. */
export function onReaderScroll(el: HTMLElement, then: () => void, signal?: AbortSignal) {
  el.addEventListener("wheel", then, { passive: true, signal });
  el.addEventListener("touchmove", then, { passive: true, signal });
  el.addEventListener("keydown", (e) => {
    // In a field these keys type or move the caret, and Space presses a button.
    const on = e.target as Element | null;
    if (on?.closest?.("input, textarea, select, [contenteditable]") || (e.key === " " && on?.closest?.("button, summary"))) return;
    if (/^(Arrow(Up|Down)|Page(Up|Down)|Home|End| )$/.test(e.key)) then();
  }, { signal });
}

/** Run `then` at the next frame, unless the reader scrolls `el` before it. */
export function nextFrameUnlessScrolled(el: HTMLElement, then: () => void) {
  const scrolled = new AbortController();
  onReaderScroll(el, () => scrolled.abort(), scrolled.signal);
  requestAnimationFrame(() => {
    if (scrolled.signal.aborted) return;
    scrolled.abort();
    then();
  });
}
