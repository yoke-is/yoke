// An agent row's live status: the working line on its terminal ("✻ Booping… (36m 3s ·
// ↓ 56.6k tokens)"), read with `kitchen peek` every few seconds, only while the row is on
// screen and the window is visible. The line is kept across renders, and a change repaints
// it in place; with no working line on screen the row shows its ticket instead.

import { call, render } from "../app";
import { SOON } from "../renderSoon";
import { h } from "../dom";
import { statusLine } from "../previewLogic";

export const PREVIEW_MS = 2500;

/** project + cook → the lines last shown. */
const shown = new Map<string, string[]>();
const peeking = new Set<string>();
/** project + cook → when its screen was last asked for, so the cap serves the oldest first. */
const askedAt = new Map<string, number>();
/** project + cook → peeks failed in a row. */
const failures = new Map<string, number>();
let timer = 0;

/** At most this many peeks at once: each is a process, or an ssh round trip for another Mac. */
export const MAX_PEEKS = 4;
/** Failed peeks in a row before the lines go: old lines must not look live. */
export const STALE_AFTER = 2;
const FAILING_MS = 30_000;

const keyOf = (project: string, cook: string) => `${project}\u0000${cook}`;

/** The lines last read for an agent; empty before the first read. */
export function previewOf(project: string, cook: string): string[] {
  return shown.get(keyOf(project, cook)) ?? [];
}

/** Its screen failed to read often enough that its lines were dropped. */
export function previewFailing(project: string, cook: string): boolean {
  return (failures.get(keyOf(project, cook)) ?? 0) >= STALE_AFTER;
}

/** The status line under an agent's name. Drawing one starts the poll. */
export function agentPreview(project: string, cook: string): HTMLElement {
  // Spans: the preview sits inside the row's live-view button.
  const el = h("span", { class: "preview", "data-project": project, "data-cook": cook, "aria-hidden": "true" });
  paint(el, previewOf(project, cook));
  if (!timer) timer = window.setInterval(() => void pollPreviews(), PREVIEW_MS);
  return el;
}

/** Stops the poll now, instead of at its next tick; the next row drawn starts it again. Code
 * that drops the page (a test's DOM teardown) calls this, since a tick after that finds no page. */
export function stopPreviews() {
  window.clearInterval(timer);
  timer = 0;
}

function paint(el: HTMLElement, lines: string[]) {
  el.replaceChildren(...lines.map((l) => h("span", { class: "line" }, l)));
  el.hidden = lines.length === 0;
}

/** Inside both the window and the panel's scroll box; a hidden panel's all-zero box is in neither. */
function onScreen(el: HTMLElement): boolean {
  const r = (el.closest(".agent") ?? el).getBoundingClientRect();
  const box = el.closest(".panel")?.getBoundingClientRect();
  const top = Math.max(0, box?.top ?? 0);
  const bottom = Math.min(window.innerHeight, box?.bottom ?? window.innerHeight);
  return r.bottom > top && r.top < bottom;
}

/** One round: read the previews on screen, oldest first; stop when no panel shows one. */
export async function pollPreviews() {
  const all = [...document.querySelectorAll<HTMLElement>(".preview[data-cook]")];
  if (!all.length) stopPreviews();
  // Forget agents no panel draws now (retired, or another project's).
  const drawn = new Set(all.map((el) => keyOf(el.dataset.project!, el.dataset.cook!)));
  for (const m of [shown, failures, askedAt]) for (const k of m.keys()) if (!drawn.has(k)) m.delete(k);
  if (!all.length || document.hidden) return;
  const now = Date.now();
  const due = new Map<string, { project: string; cook: string }>();
  for (const el of all.filter(onScreen)) {
    const a = { project: el.dataset.project!, cook: el.dataset.cook! };
    const k = keyOf(a.project, a.cook);
    // A screen that keeps failing is asked again only every FAILING_MS.
    const failing = (failures.get(k) ?? 0) >= STALE_AFTER && now - (askedAt.get(k) ?? 0) < FAILING_MS;
    if (!peeking.has(k) && !failing) due.set(k, a);
  }
  const next = [...due]
    .sort(([a], [b]) => (askedAt.get(a) ?? 0) - (askedAt.get(b) ?? 0))
    .slice(0, Math.max(0, MAX_PEEKS - peeking.size));
  await Promise.all(next.map(([, a]) => read(a.project, a.cook)));
}

async function read(project: string, cook: string) {
  const k = keyOf(project, cook);
  const wasFailing = previewFailing(project, cook);
  peeking.add(k);
  askedAt.set(k, Date.now());
  let lines: string[];
  try {
    const screen = await call<{ lines: string[] }>("agent_peek", { id: project, cook, full: false });
    const status = statusLine(screen.lines);
    lines = status ? [status] : [];
    failures.delete(k);
  } catch {
    // A failure or two keeps the lines (a slow ssh); more, and they go: the row's line comes back.
    const n = (failures.get(k) ?? 0) + 1;
    failures.set(k, n);
    if (n < STALE_AFTER) return;
    lines = [];
  } finally {
    peeking.delete(k);
  }
  const before = previewOf(project, cook);
  const els = [...document.querySelectorAll<HTMLElement>(".preview[data-cook]")].filter((el) => el.dataset.project === project && el.dataset.cook === cook);
  // Forgotten while the peek ran: nothing to keep it for.
  if (!els.length) return;
  const same = lines.join("\n") === before.join("\n");
  if (!same) shown.set(k, lines);
  // The row's ticket line gives way to a preview and comes back without one, and its hint
  // says whether the screen can be read.
  if (!before.length !== !lines.length || previewFailing(project, cook) !== wasFailing) return render(SOON);
  if (same) return;
  for (const el of els) paint(el, lines);
}
