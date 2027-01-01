// UI icons from Lucide (lucide 1.90.0, ISC; see LICENSES/ISC-lucide.txt), drawn as inline SVG.
import { createElement, type IconNode } from "lucide";
import canvasSvg from "../assets/canvas.svg?raw";
import chatSvg from "../assets/chat-bubble-left.svg?raw";
import exportSvg from "../assets/export.svg?raw";
import discussSvg from "../assets/light-bulb.svg?raw";
import memorySvg from "../assets/memory.svg?raw";
import facebookLogoSvg from "../assets/facebook-logo.svg?raw";
import linkedinLogoSvg from "../assets/linkedin-logo.svg?raw";
import xLogoSvg from "../assets/x-logo.svg?raw";
import shareBoxSvg from "../assets/share-box.svg?raw";
import screenRecordSvg from "../assets/screen-record.svg?raw";
import sketchPencilSvg from "../assets/sketch-pencil.svg?raw";
import sketchSvg from "../assets/sketching.svg?raw";
import { button } from "../dom";
import { trustedSvg } from "../trustedMarkup";

// Remix Icon glyphs. See NOTICE-remix-icon and LICENSES/Remix-Icon-1.0.txt.
export const MemoryIcon = memorySvg;
export const ShareBoxIcon = shareBoxSvg;
export const XLogo = xLogoSvg;
export const LinkedInLogo = linkedinLogoSvg;
export const FacebookLogo = facebookLogoSvg;
// Original Yoke artwork, MIT; see NOTICE-canvas-icon.
export const CanvasIcon = canvasSvg;
export const SketchPencilIcon = sketchPencilSvg;
/** Wider than the others: its red dot sits inside a screen's four corners. */
export const ScreenRecordIcon = screenRecordSvg;
// Phosphor Icons regular/export (PiExport), MIT. The asset carries its source and license.
export const ExportIcon = exportSvg;
// Heroicons, MIT; see NOTICE-heroicons.
export const DiscussIcon = discussSvg;
export const ChatIcon = chatSvg;
// Tabler Icons, MIT; see NOTICE-tabler-icons.
export const SketchIcon = sketchSvg;
export type Icon = IconNode | typeof MemoryIcon;

/** A round speech bubble with two lines of words, as Slack marks a thread. */
export const ThreadIcon: IconNode = [
  ["path", { d: "M12 3a9 9 0 1 0 0 18h7.6c.8 0 1.2-.9.7-1.5L18.9 18A9 9 0 0 0 12 3Z" }],
  ["path", { d: "M8.5 10h7" }],
  ["path", { d: "M8.5 14h5" }],
];

/** A Lucide icon as a CSS mask image: a button draws it with one pseudo-element instead of an
 *  SVG per message, which keeps a long thread's element count down. */
export function maskUrl(node: IconNode): string {
  const parts = node.map(([tag, attrs]) => `<${tag} ${Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(" ")}/>`).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${parts}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

export function icon(node: Icon, size = 16): SVGElement {
  const svg = typeof node === "string"
    ? trustedSvg(node)
    : createElement(node, { "stroke-width": 1.75 });
  const [, , w, h] = (svg.getAttribute("viewBox") ?? "0 0 1 1").split(/[\s,]+/).map(Number);
  svg.setAttribute("width", String(w > h ? (size * w) / h : size));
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
