// The right-hand pane's alternate contents: a titled panel with the agents panel's look, an X in
// its top-right corner and Escape to close. It takes the agents panel's column, so it shares
// that column's drag-to-resize edge and saved width (panes.ts).
import { render } from "../app";
import { h } from "../dom";
import type { Project } from "../logic";
import { closeX } from "./closeX";

type Renderer = (p: Project) => HTMLElement;
const renderers = new Map<string, Renderer>();
let open: { id: string; project: string } | null = null;

/** Name a panel that `openSidePanel(id, …)` can show; its renderer runs on every redraw. */
export function registerSidePanel(id: string, draw: Renderer): void {
  renderers.set(id, draw);
}

export function openSidePanel(id: string, project: string): void {
  open = { id, project };
  render();
}

/** Closes the open panel; false when none was open, so Escape can fall through. */
export function closeSidePanel(): boolean {
  if (!open) return false;
  open = null;
  render();
  return true;
}

export function sidePanelOpen(id: string, project: string): boolean {
  return open?.id === id && open.project === project;
}

/** The panel open for this project, drawn; null when none is open for it. */
export function sidePanelFor(p: Project): HTMLElement | null {
  if (!open || open.project !== p.id) return null;
  return renderers.get(open.id)?.(p) ?? null;
}

/** The frame every side panel shares: title, close X, body. */
export function sidePanel(title: string, ...body: (Node | null)[]): HTMLElement {
  const x = closeX(() => void closeSidePanel());
  x.classList.add("side-panel-x");
  return h("aside", { class: "panel side-panel", "aria-label": title },
    h("div", { class: "side-panel-head" }, h("h2", {}, title), x), ...body);
}
