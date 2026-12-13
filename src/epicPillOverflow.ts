/** Track overflow after layout and resizing; disconnect before replacing the board. */
export function watchEpicPillOverflow(root: HTMLElement): () => void {
  const columns = [...root.querySelectorAll<HTMLElement>(".epic-board.titled .status-col")];
  const update = () => {
    for (const column of columns) column.toggleAttribute("data-overflow", column.scrollWidth > column.clientWidth);
  };
  const observer = new ResizeObserver(update);
  for (const column of columns) {
    observer.observe(column);
    for (const pill of column.querySelectorAll(".bead-pill")) observer.observe(pill);
  }
  queueMicrotask(update);
  return () => observer.disconnect();
}
