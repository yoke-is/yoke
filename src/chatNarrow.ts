/** Under this width (the channels list's 168px plus a 400px thread) the chat's channels list runs
 *  above the thread (`main.chat.narrow` in styles.css). A class, not a container query: in WebKit
 *  a size container around the thread throws the reader to the top whenever a redraw replaces the
 *  messages. */
export const NARROW_CHAT = 568;

const narrow = new WeakMap<HTMLElement, boolean>();

/** Marks the chat `.narrow` while it is under NARROW_CHAT wide. Call it after each draw of the
 *  chat: it sets the mark from the last width the observer saw. The draw keeps the mark on
 *  meanwhile (see chatView), so it never flickers. `around` makes each later change of the mark. */
export function markNarrowChat(main: HTMLElement, around = (_main: HTMLElement, change: () => void) => change()): void {
  if (!main.classList.contains("chat")) return;
  if (!narrow.has(main)) {
    narrow.set(main, false);
    if (typeof ResizeObserver !== "undefined") new ResizeObserver(([{ contentRect }]) => {
      // The width it is told, not measured: in WebKit measuring here can correct a size just
      // reported, which it raises as a "ResizeObserver loop" error.
      const now = contentRect.width < NARROW_CHAT;
      if (now === narrow.get(main)) return;
      narrow.set(main, now);
      around(main, () => main.classList.toggle("narrow", now));
    }).observe(main);
  }
  main.classList.toggle("narrow", narrow.get(main) === true);
}

/** Sets the mark of a chat just back on the page from its real width, before anything is placed by
 *  its layout: the observer saw it 0 wide as it left, and says otherwise only with the next frame. */
export function measureNarrowChat(main: HTMLElement): void {
  const { width } = main.getBoundingClientRect();
  if (!width) return;
  narrow.set(main, width < NARROW_CHAT);
  main.classList.toggle("narrow", width < NARROW_CHAT);
}
