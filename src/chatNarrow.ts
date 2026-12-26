/** Under this width (the channels list's 168px plus a 400px thread) the chat's channels list runs
 *  above the thread (`main.chat.narrow` in styles.css). A class, not a container query: in WebKit
 *  a size container around the thread throws the reader to the top whenever a redraw replaces the
 *  messages. */
export const NARROW_CHAT = 568;

const narrow = new WeakMap<HTMLElement, boolean>();

/** Marks the chat `.narrow` while it is under NARROW_CHAT wide. Call it after each draw of the
 *  chat: it sets the mark from the last width the observer saw. The draw keeps the mark on
 *  meanwhile (see chatView), so it never flickers.
 *  `keeping` runs each change of the mark, keeping the reader's place through it, or doesn't, and the
 *  mark stays: a chat off the page reads as 0 wide, which says nothing of the width it comes back to. */
export function markNarrowChat(main: HTMLElement, keeping: (change: () => void) => void = (change) => change()): void {
  if (!main.classList.contains("chat")) return;
  if (!narrow.has(main)) {
    narrow.set(main, false);
    if (typeof ResizeObserver !== "undefined") new ResizeObserver(([{ contentRect }]) => {
      // The width it is told, not measured: in WebKit measuring here can correct a size just
      // reported, which it raises as a "ResizeObserver loop" error.
      const now = contentRect.width < NARROW_CHAT;
      if (now === narrow.get(main)) return;
      keeping(() => {
        narrow.set(main, now);
        main.classList.toggle("narrow", now);
      });
    }).observe(main);
  }
  main.classList.toggle("narrow", narrow.get(main) === true);
}
