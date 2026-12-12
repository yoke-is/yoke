// The prompt rail: a thin line at the thread's right edge, in place of its
// scrollbar, with a dot per prompt placed by where it sits in the thread.

import { h } from "../dom";

export interface RailPrompt {
  el: HTMLElement;
  text: string;
  at: number;
  who: string;
}

/** One dot on the rail: prompts `first`..`last` (one, or a cluster), at `y` px. */
export interface Dot {
  y: number;
  first: number;
  last: number;
}

/** Where a jumped-to prompt lands below the thread's top edge. */
const PAD = 16;

/**
 * Dots for prompts whose tops are at `tops` px into a thread `total` px tall, on
 * a rail `height` px tall. A dot nearer than `gap` px to the one above joins it.
 */
export function placeDots(tops: number[], total: number, height: number, gap = 6): Dot[] {
  const dots: Dot[] = [];
  tops.forEach((top, i) => {
    const y = total > 0 ? Math.min(height, Math.max(0, (top / total) * height)) : 0;
    const prev = dots[dots.length - 1];
    if (prev && y - prev.y < gap) prev.last = i;
    else dots.push({ y, first: i, last: i });
  });
  return dots;
}

/** The prompt being read: the last one above a third of the view (at the end, the last one shown). */
export function currentPrompt(tops: number[], scrollTop: number, view: number, total: number): number {
  const line = scrollTop + (scrollTop + view >= total - 2 ? view : view / 3);
  let cur = -1;
  tops.forEach((t, i) => t <= line && (cur = i));
  return cur;
}

/** The prompt Option+Up (-1) or Option+Down (+1) goes to, or -1 for none. */
export function stepTarget(tops: number[], scrollTop: number, view: number, total: number, dir: 1 | -1): number {
  const at = scrollTop + PAD;
  if (dir < 0) {
    if (scrollTop <= 0) return -1;
    let i = tops.length - 1;
    while (i >= 0 && tops[i] >= at - 1) i--;
    return i;
  }
  if (scrollTop + view >= total - 1) return -1;
  return tops.findIndex((t) => t > at + 1);
}

/** "just now", "5 min ago", "3 h ago", "2 d ago". */
export function ago(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 48 * 60) return `${Math.floor(m / 60)} h ago`;
  return `${Math.floor(m / 1440)} d ago`;
}

/** The rail of the thread on screen, for the keyboard. */
let active: { thread: HTMLElement; step: (dir: 1 | -1) => void } | null = null;
/** Each thread's current rail, told when it scrolls or resizes. */
const onChange = new WeakMap<HTMLElement, () => void>();

document.addEventListener("keydown", (e) => {
  if (!e.altKey || e.metaKey || e.ctrlKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
  if (!active?.thread.isConnected) return;
  // Multi-line text keeps Option+arrow for moving the caret.
  const t = e.target;
  if ((t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement) && t.value.includes("\n")) return;
  e.preventDefault();
  active.step(e.key === "ArrowUp" ? -1 : 1);
});

/** The rail for `thread`, which shows `prompts`; call `layout` once the thread is laid out. */
export function promptRail(thread: HTMLElement, prompts: RailPrompt[]): { el: HTMLElement; layout: () => void } {
  const line = h("div", { class: "rail-line" });
  const labels = h("div", { class: "rail-labels" });
  const card = h("div", { class: "rail-card" });
  card.hidden = true;
  const el = h("div", { class: "rail", "aria-label": "Prompts in this thread" }, labels, line, card);
  let dots: Dot[] = [];
  let tops: number[] = [];
  let drag: { y0: number; moved: boolean } | null = null;

  const layout = () => {
    tops = prompts.map((p) => p.el.offsetTop);
    const total = thread.scrollHeight;
    const view = thread.clientHeight;
    dots = placeDots(tops, total, view);
    const cur = currentPrompt(tops, thread.scrollTop, view, total);
    let labelled = -Infinity;
    const shown: HTMLElement[] = [];
    line.replaceChildren(
      ...dots.map((d) => {
        const many = d.last > d.first;
        const dot = h("i", { class: `${many ? "cluster" : ""}${cur >= d.first && cur <= d.last ? " cur" : ""}`.trim() });
        dot.style.top = `${d.y}px`;
        if (many) dot.title = `${d.last - d.first + 1} prompts`;
        // A short label where there's room for one.
        if (d.y - labelled >= 40) {
          labelled = d.y;
          const lab = h("span", {}, prompts[d.first].text.split("\n")[0].slice(0, 40));
          lab.style.top = `${d.y}px`;
          shown.push(lab);
        }
        return dot;
      }),
    );
    labels.replaceChildren(...shown);
  };

  const yOf = (e: PointerEvent) => Math.max(0, Math.min(thread.clientHeight, e.clientY - el.getBoundingClientRect().top));
  const nearest = (y: number) => dots.reduce<Dot | null>((a, d) => (!a || Math.abs(d.y - y) < Math.abs(a.y - y) ? d : a), null);
  const showCard = (d: Dot | null) => {
    card.hidden = !d;
    if (!d) return;
    const p = prompts[d.first];
    const more = d.last > d.first ? ` · +${d.last - d.first} more here` : "";
    card.replaceChildren(h("div", { class: "rail-text" }, p.text), h("div", { class: "rail-meta" }, `${p.who} · ${ago(Date.now() - p.at)}${more}`));
    card.style.top = `${Math.max(0, Math.min(d.y - 20, thread.clientHeight - 110))}px`;
  };
  const jump = (i: number) => {
    if (i < 0) return;
    thread.scrollTop = tops[i] - PAD;
    layout();
  };

  el.addEventListener("pointerdown", (e) => {
    drag = { y0: e.clientY, moved: false };
    el.classList.add("scrub");
    el.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });
  el.addEventListener("pointermove", (e) => {
    const y = yOf(e);
    showCard(nearest(y));
    if (!drag) return;
    drag.moved ||= Math.abs(e.clientY - drag.y0) > 3;
    if (!drag.moved) return;
    thread.scrollTop = (y / thread.clientHeight) * thread.scrollHeight - PAD;
    layout();
  });
  el.addEventListener("pointerup", (e) => {
    const click = drag && !drag.moved;
    drag = null;
    el.classList.remove("scrub");
    if (click) jump(nearest(yOf(e))?.first ?? -1);
  });
  const cancel = () => {
    drag = null;
    el.classList.remove("scrub");
    showCard(null);
  };
  el.addEventListener("pointercancel", cancel);
  el.addEventListener("lostpointercapture", () => drag && cancel());
  el.addEventListener("pointerleave", () => drag || showCard(null));

  if (!onChange.has(thread)) {
    thread.addEventListener("scroll", () => onChange.get(thread)?.());
    if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => onChange.get(thread)?.()).observe(thread);
  }
  onChange.set(thread, layout);
  active = { thread, step: (dir) => {
    layout();
    jump(stepTarget(tops, thread.scrollTop, thread.clientHeight, thread.scrollHeight, dir));
  } };
  return { el, layout };
}
