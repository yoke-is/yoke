// Shared shell for task and memory details; each caller owns its data and actions.
import "./detailPanel.css";
import { h } from "../dom";

export function detailPanel(label: string, scope: string, head: HTMLElement, body: Node[], close: () => void): HTMLElement {
  const panel = h("aside", { class: "drawer detail-panel", "aria-label": label, "data-scroll-scope": scope }, head, ...body);
  panel.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { event.stopPropagation(); close(); }
  });
  return panel;
}
