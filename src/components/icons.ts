// UI icons from Lucide (lucide 1.90.0, ISC; see LICENSES/ISC-lucide.txt), drawn as inline SVG.
import { createElement, type IconNode } from "lucide";
import { button } from "../dom";

export function icon(node: IconNode, size = 16): SVGElement {
  const svg = createElement(node, { width: size, height: size, "stroke-width": 1.75, "aria-hidden": "true" });
  svg.classList.add("icon");
  return svg;
}

/** A button showing only an icon, named for screen readers and in its tooltip. */
export function iconButton(node: IconNode, label: string, onClick: () => void, cls: string): HTMLButtonElement {
  const b = button(icon(node), onClick, cls);
  b.setAttribute("aria-label", label);
  b.setAttribute("title", label);
  return b;
}
