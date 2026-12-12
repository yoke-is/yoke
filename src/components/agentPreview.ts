// An agent row's live preview: the last few lines of its terminal, read with
// `kitchen peek` every few seconds, only while the row is on screen and the
// window is visible. Lines are kept across renders, and a change repaints the
// preview in place.

import { call, render } from "../app";
import { h } from "../dom";
import { previewLines } from "../previewLogic";

export const PREVIEW_MS = 2500;

/** project + cook → the lines last shown. */
const shown = new Map<string, string[]>();
const peeking = new Set<string>();
let timer = 0;

const keyOf = (project: string, cook: string) => `${project}\u0000${cook}`;

/** The lines last read for an agent; empty before the first read. */
export function previewOf(project: string, cook: string): string[] {
  return shown.get(keyOf(project, cook)) ?? [];
}

/** The preview under an agent's name. Drawing one starts the poll. */
export function agentPreview(project: string, cook: string): HTMLElement {
  const el = h("div", { class: "preview", "data-project": project, "data-cook": cook, "aria-hidden": "true" });
  paint(el, previewOf(project, cook));
  if (!timer) timer = window.setInterval(() => void pollPreviews(), PREVIEW_MS);
  return el;
}

function paint(el: HTMLElement, lines: string[]) {
  el.replaceChildren(...lines.map((l) => h("div", { class: "line" }, l)));
  el.hidden = lines.length === 0;
}

/** Inside the window, or not laid out (a test's DOM): its row may be seen. */
function onScreen(el: HTMLElement): boolean {
  const r = (el.closest(".agent") ?? el).getBoundingClientRect();
  return r.bottom >= 0 && r.top <= window.innerHeight;
}

/** One round: read every preview on screen; stop when no panel shows one. */
export async function pollPreviews() {
  const all = [...document.querySelectorAll<HTMLElement>(".preview[data-cook]")];
  if (!all.length) {
    window.clearInterval(timer);
    timer = 0;
    return;
  }
  if (document.hidden) return;
  await Promise.all(all.filter(onScreen).map((el) => read(el.dataset.project!, el.dataset.cook!)));
}

async function read(project: string, cook: string) {
  const k = keyOf(project, cook);
  if (peeking.has(k)) return;
  peeking.add(k);
  try {
    const screen = await call<{ lines: string[] }>("agent_peek", { id: project, cook, full: false });
    const lines = previewLines(screen.lines);
    const before = previewOf(project, cook);
    if (lines.join("\n") === before.join("\n")) return;
    shown.set(k, lines);
    // The row's ticket line gives way to a preview, and comes back without one.
    if (!before.length !== !lines.length) return render();
    for (const el of document.querySelectorAll<HTMLElement>(".preview[data-cook]")) {
      if (el.dataset.project === project && el.dataset.cook === cook) paint(el, lines);
    }
  } catch {
    /* the last lines stay; the live view says what's wrong */
  } finally {
    peeking.delete(k);
  }
}
