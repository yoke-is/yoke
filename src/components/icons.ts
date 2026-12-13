// UI icons from Lucide (lucide 1.90.0, ISC; see LICENSES/ISC-lucide.txt), drawn as inline SVG.
import { createElement, type IconNode } from "lucide";
import canvasSvg from "../assets/canvas.svg?raw";
import memorySvg from "../assets/memory.svg?raw";
import { button } from "../dom";

// Remix Icon brain-4-line; see NOTICE-remix-icon and LICENSES/Remix-Icon-1.0.txt.
export const MemoryIcon = memorySvg;
// Original Yoke artwork, MIT; see NOTICE-canvas-icon.
export const CanvasIcon = canvasSvg;
export type Icon = IconNode | typeof MemoryIcon;

export function icon(node: Icon, size = 16): SVGElement {
  const svg = typeof node === "string"
    ? new DOMParser().parseFromString(node, "image/svg+xml").documentElement as unknown as SVGElement
    : createElement(node, { "stroke-width": 1.75 });
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("icon");
  return svg;
}

/** A button showing only an icon, named for screen readers and in its tooltip. */
export function iconButton(node: Icon, label: string, onClick: () => void, cls: string): HTMLButtonElement {
  const b = button(icon(node), onClick, cls);
  b.setAttribute("aria-label", label);
  b.setAttribute("title", label);
  return b;
}
