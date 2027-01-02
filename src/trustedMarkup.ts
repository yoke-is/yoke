import canvas from "./assets/canvas.svg?raw";
import chatBubble from "./assets/chat-bubble-left.svg?raw";
import exportIcon from "./assets/export.svg?raw";
import facebookLogo from "./assets/facebook-logo.svg?raw";
import helpSquare from "./assets/help-square.svg?raw";
import lightBulb from "./assets/light-bulb.svg?raw";
import linkedinLogo from "./assets/linkedin-logo.svg?raw";
import memory from "./assets/memory.svg?raw";
import screenRecord from "./assets/screen-record.svg?raw";
import shareBox from "./assets/share-box.svg?raw";
import sketching from "./assets/sketching.svg?raw";
import sketchPencil from "./assets/sketch-pencil.svg?raw";
import swarm from "./assets/swarm.svg?raw";
import xLogo from "./assets/x-logo.svg?raw";
import antigravity from "./assets/kinds/antigravity.svg?raw";
import claude from "./assets/kinds/claudecode.svg?raw";
import codex from "./assets/kinds/codex.svg?raw";
import gemini from "./assets/kinds/gemini.svg?raw";
import grok from "./assets/kinds/grok.svg?raw";
import muse from "./assets/kinds/muse.svg?raw";
import plow from "./assets/kinds/plow.svg?raw";

export const DemoPointer = `<svg viewBox="0 0 16 20"><path d="M1 1 L1 16 L5 12.5 L8 19 L10.5 18 L7.6 11.6 L13 11.6 Z" fill="#fff" stroke="#15140f" stroke-width="1.3" stroke-linejoin="round"/></svg>`;
export const DemoPen = `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M11 2.5l2.5 2.5L6 12.5 3 13l.5-3z"/></svg>`;
export const DemoDrawing = `<svg viewBox="0 0 120 70"><path d="M10 50 C24 14 40 12 48 38 S70 64 80 30 S104 12 110 26" fill="none" stroke="#15140f" stroke-width="3" stroke-linecap="round"/></svg>`;

const namespace = "http://www.w3.org/2000/svg";
const svgElement = (markup: string) => {
  if (!markup.startsWith("<svg")) return `<svg xmlns="${namespace}">${markup}</svg>`;
  return markup.includes('xmlns=') ? markup : markup.replace("<svg", `<svg xmlns="${namespace}"`);
};
const bundled = new Map(
  [
    // One per line, in alphabetical order: branches that add different icons then rarely conflict.
    antigravity,
    canvas,
    chatBubble,
    claude,
    codex,
    DemoDrawing,
    DemoPen,
    DemoPointer,
    exportIcon,
    facebookLogo,
    gemini,
    grok,
    helpSquare,
    lightBulb,
    linkedinLogo,
    memory,
    muse,
    plow,
    screenRecord,
    shareBox,
    sketching,
    sketchPencil,
    swarm,
    xLogo,
  ].map((markup) => [markup, svgElement(markup)]),
);
const safeSvg = new Set(bundled.values());

type TrustedTypes = {
  createPolicy(name: string, rules: { createHTML(markup: string): string }): { createHTML(markup: string): unknown };
};
const trustedTypes = (globalThis as typeof globalThis & { trustedTypes?: TrustedTypes }).trustedTypes;
const policy = trustedTypes?.createPolicy("yoke-markup", {
  createHTML(markup) {
    if (!safeSvg.has(markup)) throw new TypeError("Unrecognized bundled SVG");
    return markup;
  },
});

/** Parse the app's own icons and drawings. Markup from a room never goes through this policy. */
export function trustedSvg(markup: string): SVGSVGElement {
  const svg = bundled.get(markup);
  if (svg === undefined) throw new TypeError("Unrecognized bundled SVG");
  const trusted = policy ? policy.createHTML(svg) : svg;
  return new DOMParser().parseFromString(trusted as string, "image/svg+xml").documentElement as unknown as SVGSVGElement;
}
