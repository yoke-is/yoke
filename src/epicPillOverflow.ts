/** Track a complete render after layout and resizing; recreate after replacing its children. */
export function watchEpicPillOverflow(root: HTMLElement): () => void {
  const columns = [...root.querySelectorAll<HTMLElement>(".epic-board.titled .status-col")];
  const update = () => {
    for (const column of columns) column.toggleAttribute("data-overflow", column.scrollWidth > column.clientWidth);
  };
  queueMicrotask(update);
  if (!columns.length || typeof ResizeObserver === "undefined") return () => {};
  const observer = new ResizeObserver(update);
  for (const column of columns) {
    observer.observe(column);
    for (const pill of column.querySelectorAll(".bead-pill")) observer.observe(pill);
  }
  return () => observer.disconnect();
}
