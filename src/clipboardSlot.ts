/** A clipboard write for text that isn't known yet. The app's webview (WebKit) refuses a write
 *  that starts after an await, such as asking the host's app or the relay for a link, so the
 *  write starts now, in the click, and takes the text once it is known. `give` resolves true
 *  once the text is on the clipboard. */
export function clipboardSlot() {
  let fill: ((text: string) => void) | undefined;
  let drop: ((e: unknown) => void) | undefined;
  let written: Promise<void> | null = null;
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    const text = new Promise<string>((resolve, reject) => ((fill = resolve), (drop = reject)));
    try {
      written = navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })]);
    } catch (e) {
      written = Promise.reject(e);
    }
    written.catch(() => {});
    text.catch(() => {});
  }
  // A slot never filled doesn't hold the clipboard.
  const stale = setTimeout(() => drop?.(new Error("not copied")), 60_000);
  return {
    give(text: string): Promise<boolean> {
      clearTimeout(stale);
      const slot = written;
      written = null;
      if (slot && fill) {
        fill(text);
        return slot.then(() => true, () => false);
      }
      // No slot, or a retry after it was used: try a plain write.
      return Promise.resolve()
        .then(() => navigator.clipboard.writeText(text))
        .then(() => true, () => false);
    },
    fail(e: unknown) {
      clearTimeout(stale);
      drop?.(e);
      written = null;
    },
  };
}
