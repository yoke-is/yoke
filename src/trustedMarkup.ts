import canvas from "./assets/canvas.svg?raw";
import chatBubble from "./assets/chat-bubble-left.svg?raw";
import exportIcon from "./assets/export.svg?raw";
import lightBulb from "./assets/light-bulb.svg?raw";
import memory from "./assets/memory.svg?raw";
import shareBox from "./assets/share-box.svg?raw";
import screenRecord from "./assets/screen-record.svg?raw";
import sketchPencil from "./assets/sketch-pencil.svg?raw";
import sketching from "./assets/sketching.svg?raw";
import swarm from "./assets/swarm.svg?raw";
import helpSquare from "./assets/help-square.svg?raw";
import antigravity from "./assets/kinds/antigravity.svg?raw";
import claude from "./assets/kinds/claudecode.svg?raw";
import codex from "./assets/kinds/codex.svg?raw";
import gemini from "./assets/kinds/gemini.svg?raw";
import grok from "./assets/kinds/grok.svg?raw";
import muse from "./assets/kinds/muse.svg?raw";
import plow from "./assets/kinds/plow.svg?raw";

export const GRAPHITE = "#3d3b36";
export const DemoPointer = `<svg viewBox="0 0 16 20"><path d="M1 1 L1 16 L5 12.5 L8 19 L10.5 18 L7.6 11.6 L13 11.6 Z" fill="#fff" stroke="#15140f" stroke-width="1.3" stroke-linejoin="round"/></svg>`;
export const DemoPen = `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M11 2.5l2.5 2.5L6 12.5 3 13l.5-3z"/></svg>`;
export const DemoDrawing = `<svg viewBox="0 0 120 70"><path d="M10 50 C24 14 40 12 48 38 S70 64 80 30 S104 12 110 26" fill="none" stroke="#15140f" stroke-width="3" stroke-linecap="round"/></svg>`;

// A team sketches a mobile screen at a shared table. Fixed paths use the same seeded pencil.
const phoneSketch = (x: number, y: number, scale = 1) => {
  const n = (a: number) => a * scale;
  return `<path d="M${x + n(6)} ${y} h${n(24)} q${n(6)} 0 ${n(6)} ${n(6)} v${n(56)} q0 ${n(6)} -${n(6)} ${n(6)} h-${n(24)} q-${n(6)} 0 -${n(6)} -${n(6)} v-${n(56)} q0 -${n(6)} ${n(6)} -${n(6)} Z M${x + n(13)} ${y + n(5)} h${n(10)} M${x + n(5)} ${y + n(18)} h${n(26)} M${x + n(7)} ${y + n(26)} h${n(20)} M${x + n(7)} ${y + n(34)} h${n(16)} M${x + n(7)} ${y + n(44)} h${n(22)} v${n(10)} h-${n(22)} Z M${x + n(15)} ${y + n(62)} h${n(6)}"/>`;
};
const teammateSketch = (x: number, y: number, reaches: number) => `<circle cx="${x}" cy="${y}" r="9"/><path d="M${x - 9} ${y - 2} q4 -15 16 -5 M${x - 14} ${y + 43} q-2 -27 12 -29 q17 -2 18 28 M${x - 4} ${y + 18} l${reaches} 15 l${reaches > 0 ? 13 : -13} -3 M${x - 9} ${y + 43} l-3 9 M${x + 10} ${y + 43} l4 9"/>`;

// Pencil sketches for what the window can't show. Fixed drawings from this file.
export const SKETCHES: Record<string, { label: string; svg: string }> = {
  "agent-terminal": {
    label: "Sketch: the live view's terminal button opens the agent's terminal in a tab of the drawer",
    svg: `<rect x="40" y="30" width="240" height="124"/><path d="M40 52 H280"/><rect x="52" y="37" width="44" height="10"/><rect x="102" y="37" width="44" height="10"/><path d="M58 74 l8 6 -8 6 M74 86 H130"/><path d="M58 104 H200 M58 120 H160"/><path d="M58 136 H66"/>`,
  },
  "task-canvases": {
    label: "Sketch: a task holds several canvases, shown as thumbnails above its comments",
    svg: `<rect x="60" y="20" width="200" height="140"/><path d="M76 38 H180"/><rect x="76" y="52" width="50" height="34"/><rect x="134" y="52" width="50" height="34"/><rect x="192" y="52" width="50" height="34"/><path d="M84 76 q8 -14 16 -2 t16 -4 M142 78 l12 -14 12 14 M200 70 h34 M200 78 h22"/><path d="M76 104 H244 M76 120 H220 M76 136 H200"/>`,
  },
  "env-backup": {
    label: "Sketch: a project's .env files back up to a 1Password vault, and restore with Undo",
    svg: `<path d="M50 50 h50 l14 14 v66 h-64 z M100 50 v14 h14"/><path d="M60 82 h40 M60 96 h30 M60 110 h36"/><path d="M128 92 H178 M170 84 l8 8 -8 8"/><rect x="190" y="40" width="96" height="104"/><circle cx="238" cy="92" r="26"/><circle cx="238" cy="92" r="6"/><path d="M238 66 v12 M238 106 v12 M212 92 h12 M252 92 h12"/>`,
  },
  "shared-canvas": {
    label: "Sketch: teammates design a mobile app on a task's shared canvas live, each with their own pointer and name",
    svg: `${teammateSketch(54, 58, 32)}${teammateSketch(266, 58, -32)}<path d="M27 118 H293 M39 118 L34 157 M281 118 L287 157"/>${phoneSketch(112, 39)}${phoneSketch(171, 48, .85)}<path d="M84 104 L107 94 M211 100 L234 107 M88 45 V61 L93 57 L96 65 L100 63 L97 55 H104 Z M72 70 H104 Q108 70 108 74 V80 Q108 84 104 84 H72 Q68 84 68 80 V74 Q68 70 72 70 Z M224 72 V88 L229 84 L232 92 L236 90 L233 82 H240 Z M209 88 H235 Q239 88 239 92 V98 Q239 102 235 102 H209 Q205 102 205 98 V92 Q205 88 209 88 Z M80 26 Q153 6 239 26 M230 19 L239 26 L228 29"/>`,
  },
};

const agentSketch = (x: number, y: number) => `<rect x="${x}" y="${y}" width="24" height="22"/><circle cx="${x + 8}" cy="${y + 9}" r="1.6" fill="${GRAPHITE}"/><circle cx="${x + 16}" cy="${y + 9}" r="1.6" fill="${GRAPHITE}"/><path d="M${x + 8} ${y + 16} h8 M${x + 12} ${y} v-6"/>`;

export const BANNERS: Record<string, string> = {
  "agents-and-chat": `${teammateSketch(73, 19, 24)}${teammateSketch(229, 19, -24)}<path d="M41 65 H261 M49 65 L46 77 M253 65 L257 77"/>${phoneSketch(123, 12, .65)}${phoneSketch(167, 18, .65)}<path d="M280 40 Q307 19 333 39 M325 31 L333 39 L323 42"/>${agentSketch(356, 28)}${agentSketch(410, 28)}${phoneSketch(471, 9, .8)}<path d="M446 40 H463 M457 35 L463 40 L457 45"/>`,
  "tasks-and-the-board": `<rect x="65" y="14" width="112" height="52"/><rect x="199" y="14" width="112" height="52"/><rect x="333" y="14" width="112" height="52"/><path d="M78 25 H146 M212 25 H272 M346 25 H413"/><rect x="79" y="35" width="62" height="20"/><rect x="213" y="35" width="62" height="20"/><rect x="347" y="35" width="62" height="20"/><path d="M146 45 Q178 65 205 45 M196 42 L205 45 L199 53 M465 42 L480 56 L511 24"/>`,
  "stop-everything": `${agentSketch(83, 27)}${agentSketch(142, 27)}${agentSketch(201, 27)}<path d="M112 61 H251 Q270 61 280 44"/><rect x="288" y="21" width="154" height="38"/><path d="M308 31 V49 M317 31 V49 M335 40 H418"/><path d="M467 20 H493 L511 38 V48 L493 66 H467 L449 48 V38 Z M472 32 V52 M486 32 V52"/>`,
  "1password": `<path d="M106 13 H143 L158 28 V67 H106 Z M143 13 V28 H158 M116 39 H147 M116 49 H140 M116 59 H144 M184 40 H263 M253 31 L263 40 L253 49"/><rect x="298" y="10" width="78" height="60"/><circle cx="337" cy="40" r="19"/><circle cx="337" cy="40" r="4"/><path d="M337 21 V29 M337 51 V59 M318 40 H326 M348 40 H356 M407 26 Q445 6 472 28 M463 19 L472 28 L461 30 M472 52 Q440 75 407 54 M417 52 L407 54 L414 63"/>`,
  "shared-canvases": `${teammateSketch(92, 17, 24)}${teammateSketch(246, 17, -24)}<path d="M58 63 H278 M68 63 L63 77 M267 63 L272 77"/>${phoneSketch(145, 8, .72)}<path d="M197 30 L215 18 L215 39 Z M186 51 H207 M302 36 Q327 17 350 35 M342 28 L350 35 L339 39"/>${phoneSketch(376, 8, .85)}${phoneSketch(445, 13, .75)}<path d="M411 40 H437 M429 33 L437 40 L429 47"/>`,
  more: `<path d="M112 58 L155 15 L166 26 L123 69 Z M148 22 L159 33 M112 58 L123 69"/><rect x="211" y="27" width="106" height="42"/><path d="M239 27 V13 H289 V27 M211 42 H317 M259 38 V49 H271 V38"/><circle cx="392" cy="40" r="21"/><circle cx="392" cy="40" r="7"/><path d="M392 10 V19 M392 61 V70 M362 40 H371 M413 40 H422 M371 19 L378 26 M407 55 L414 62 M453 29 H503 M453 42 H489 M453 55 H500"/>`,
  fixes: `<path d="M129 24 L114 40 L129 56 M151 24 L166 40 L151 56 M190 59 L218 20"/><rect x="262" y="12" width="87" height="58"/><path d="M276 40 L286 50 L307 27 M276 60 H333 M365 41 H405"/><rect x="422" y="25" width="83" height="29"/><path d="M441 25 V54 M486 25 V54 M453 35 H474 M453 44 H474"/>`,
};

const namespace = "http://www.w3.org/2000/svg";
const svgElement = (markup: string) => {
  if (!markup.startsWith("<svg")) return `<svg xmlns="${namespace}">${markup}</svg>`;
  return markup.includes('xmlns=') ? markup : markup.replace("<svg", `<svg xmlns="${namespace}"`);
};
const bundled = new Map(
  [
    canvas, chatBubble, exportIcon, lightBulb, memory, screenRecord, sketchPencil, sketching, shareBox, swarm, helpSquare, antigravity, claude, codex, gemini, grok, muse, plow,
    DemoPointer, DemoPen, DemoDrawing, ...Object.values(BANNERS), ...Object.values(SKETCHES).map((s) => s.svg),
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
