/** Track a complete render after layout and resizing; recreate after replacing its children. */
export function watchEpicPillOverflow(root: HTMLElement): () => void {
  const columns = [...root.querySelectorAll<HTMLElement>(".epic-board.titled .status-col")];
  const update = () => {
    for (const column of columns) column.toggleAttribute("data-overflow", column.scrollWidth > column.clientWidth);
  };
  queueMicrotask(update);
  if (!columns.length || typeof ResizeObserver === "undefined") return () => {};
  // On the next frame, not in the observer: in WebKit measuring there can correct a size just
  // reported, which it raises as a "ResizeObserver loop" error.
  let frame = 0;
  const observer = new ResizeObserver(() => { frame ||= requestAnimationFrame(() => { frame = 0; update(); }); });
  for (const column of columns) {
    observer.observe(column);
    for (const pill of column.querySelectorAll(".bead-pill")) observer.observe(pill);
  }
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
  };
}
