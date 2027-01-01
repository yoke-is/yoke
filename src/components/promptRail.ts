// The prompt rail: a thin line at the thread's right edge, in place of its
// scrollbar, with a short tick per message placed by where it sits in the thread,
// sized by how much it says and in the colour of who said it.

import { ago } from "../agoLogic";
import { button, focusKeyed, h } from "../dom";
import { previewWords, withoutStrikes } from "../markdown";

export { ago };

export interface RailPrompt {
  el: HTMLElement;
  text: string;
  at: number;
  who: string;
  /** The colour of who wrote it, as CSS writes it; gray without one. */
  colour?: string;
  /** An agent's answer: it has a tick, but Option+Up and Option+Down pass over it, and the dot
   *  for the prompt being read is never on it. */
  answer?: boolean;
}


export interface RailAnswer {
  /** Its message, or the end of the rail its message is past when it isn't drawn. */
  el: HTMLElement | "start" | "end";
  label: string;
  open: () => void;
  /** A message that @-mentions the viewer, drawn blue; otherwise one waiting on their answer, red. */
  mention?: boolean;
  /** The viewer's own message that got no answer despite Yoke's retries; red too. */
  unanswered?: boolean;
}

/** Where the reader was before a jump: a dot at `el`'s place, shown from `at` for `stay` ms, then
 *  fading out over `fade` ms. Pressing it calls `open`. */
export interface RailBack {
  el: HTMLElement;
  at: number;
  stay: number;
  fade: number;
  open: () => void;
}

/** One dot on the rail: messages `first`..`last` (one, or a cluster), at `y` px. */
export interface Dot {
  y: number;
  first: number;
  last: number;
}

/** The background of a tick for messages by people of these colours: one colour, or an equal length
 *  of each when messages by several are too near to have their own ticks. */
export function tickColour(colours: (string | undefined)[]): string {
  const all = [...new Set(colours.map((c) => c ?? "var(--faint)"))];
  if (all.length === 1) return all[0];
  const share = (n: number) => `${Math.round((n / all.length) * 1000) / 10}%`;
  return `linear-gradient(to right, ${all.map((c, i) => `${c} ${share(i)} ${share(i + 1)}`).join(", ")})`;
}

/** A tick's shortest and longest length in px, and the text length that earns the longest. */
const MIN_LEN = 4;
const MAX_LEN = 20;
const MAX_CHARS = 2000;

/**
 * How long a tick is for `chars` characters of text: on a log scale, so short
 * prompts still differ and one huge prompt doesn't flatten the rest.
 */
export function lineLength(chars: number): number {
  const share = Math.min(1, Math.log1p(Math.max(0, chars)) / Math.log1p(MAX_CHARS));
  return Math.round((MIN_LEN + (MAX_LEN - MIN_LEN) * share) * 10) / 10;
}

/** How far above the thread's end a mark can sit and still end the line: the length of the line's own
 *  fade (styles.css). Above that the line runs on past it, all the way down. */
const LINE_FADE = 72;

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

/** The document position represented by a scrollbar's progress, from its first to last view. */
function readingAt(scrollTop: number, view: number, total: number): number {
  return total <= view ? total : Math.max(0, Math.min(1, scrollTop / (total - view))) * total;
}

/** One rounded scroll pixel, expressed in the document coordinates used by the marks. */
function scrollPixel(view: number, total: number): number {
  return total > view ? total / (total - view) : 0;
}

/** The prompt at the thumb's reading place, allowing one rounded scroll pixel. */
export function currentPrompt(tops: number[], scrollTop: number, view: number, total: number): number {
  const line = readingAt(scrollTop, view, total) + scrollPixel(view, total);
  let cur = -1;
  tops.forEach((t, i) => t <= line && (cur = i));
  return cur;
}

/** The prompt Option+Up (-1) or Option+Down (+1) goes to, or -1 for none. */
export function stepTarget(tops: number[], scrollTop: number, view: number, total: number, dir: 1 | -1): number {
  const at = readingAt(scrollTop, view, total);
  const reached = scrollPixel(view, total);
  if (dir < 0) {
    if (scrollTop <= 0) return -1;
    let i = tops.length - 1;
    while (i >= 0 && tops[i] >= at - reached) i--;
    return i;
  }
  if (scrollTop + view >= total - 1) return -1;
  return tops.findIndex((t) => t > at + reached);
}

/** The rail of the thread on screen, for the keyboard. */
let active: { thread: HTMLElement; step: (dir: 1 | -1) => void } | null = null;
let preview: { el: HTMLElement; dismiss: () => void } | null = null;
/** Each thread's current rail, told when it scrolls or resizes. */
const onChange = new WeakMap<HTMLElement, { scroll: () => void; resize: () => void }>();

document.addEventListener("click", () => { preview?.dismiss(); });
window.addEventListener("blur", () => { preview?.dismiss(); });
document.addEventListener("pointerdown", (e) => {
  if (preview && !preview.el.contains(e.target as Node)) preview.dismiss();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") preview?.dismiss();
  if (!e.altKey || e.metaKey || e.ctrlKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
  if (!active?.thread.isConnected) return;
  // Text being typed keeps Option+arrow for moving the caret; an empty field has none to move.
  const t = e.target;
  // The chat box answers with `value` as a textarea does.
  const box = t instanceof HTMLElement && t.matches(".vc-text");
  if (e.isComposing || (t instanceof HTMLElement && t.isContentEditable && !box) || t instanceof HTMLSelectElement) return;
  if ((t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement || box) && (t as HTMLTextAreaElement).value) return;
  e.preventDefault();
  active.step(e.key === "ArrowUp" ? -1 : 1);
});

export interface Rail {
  el: HTMLElement;
  /** Measure the prompts and draw the dots; call once the thread is laid out. */
  layout: () => void;
  /** Show `next` instead, keeping any scrub in progress; then `layout`. */
  update: (next: RailPrompt[], answers?: RailAnswer[]) => void;
  /** Show `mark` as the place the reader came from, or none. It takes its place at the next `layout`,
   *  which each draw of the chat does once, when the thread is on the page. */
  back: (mark: RailBack | null) => void;
}

/** The rail for `thread`, which shows `prompts`. */
export function promptRail(thread: HTMLElement, prompts: RailPrompt[]): Rail {
  const line = h("div", { class: "rail-line" });
  const thumb = h("i", { class: "cur" });
  const reading = h("i", { class: "reading" });
  const answerMarks = h("div", { class: "rail-line rail-answers" });
  const card = h("div", { class: "rail-card" });
  card.hidden = true;
  const el = h("div", { class: "rail", "aria-label": "Prompts in this thread" }, line, answerMarks, card);
  let answers: RailAnswer[] = [];
  let answerEls: HTMLButtonElement[] = [];
  const opens = new WeakMap<HTMLButtonElement, () => void>();
  let backMark: RailBack | null = null;
  let backEl: HTMLButtonElement | null = null;
  let dots: Dot[] = [];
  let dotEls: HTMLElement[] = [];
  let hot: HTMLElement | null = null;
  let hoverY = 0;
  let tops: number[] = [];
  /** The messages that aren't answers, by their place in `prompts`. */
  let asks: number[] = [];
  // A press on an answer tick opens it unless it moves: then it scrubs like the rail.
  let drag: { y0: number; top: number; thumb: boolean; moved: boolean; tick: HTMLButtonElement | null } | null = null;
  // Marks share document coordinates; the thumb travels the whole rail as the view scrolls.
  const position = (top: number, view: number, total: number) => Math.max(0, Math.min(view, top / Math.max(1, total) * view));

  const layout = () => {
    // Everything is measured before anything is written: each measure after a write makes the
    // browser lay the page out again, which a long chat takes tens of milliseconds over.
    // Answers are drawn by time, among other people's messages, so what is given isn't in page order.
    const placed = prompts.map((p) => ({ p, top: p.el.offsetTop })).sort((a, b) => a.top - b.top);
    prompts = placed.map((x) => x.p);
    tops = placed.map((x) => x.top);
    asks = prompts.flatMap((p, i) => (p.answer ? [] : [i]));
    const total = thread.scrollHeight;
    const view = thread.clientHeight;
    const scrolled = thread.scrollTop;
    const answerTops = answers.map((a) => (a.el === "start" ? 0 : a.el === "end" ? total : a.el.offsetTop));
    const backTop = backMark?.el.offsetTop ?? 0;
    dots = placeDots(tops, total, view);
    hot = null;
    dotEls = dots.map((d) => {
      const many = d.last > d.first;
      const dot = h("i", many ? { class: "cluster" } : {});
      dot.style.top = `${d.y}px`;
      // A cluster's tick is as long as its longest prompt's.
      let chars = 0;
      for (let i = d.first; i <= d.last; i++) chars = Math.max(chars, prompts[i].text.length);
      dot.style.setProperty("--len", `${lineLength(chars)}px`);
      dot.style.setProperty("--tick", tickColour(prompts.slice(d.first, d.last + 1).map((p) => p.colour)));
      if (many) dot.title = `${d.last - d.first + 1} messages`;
      return dot;
    });
    // Give each answer its own target, even where ordinary prompt marks would cluster.
    const gap = Math.min(16, view / Math.max(1, answers.length));
    let y = -gap / 2;
    // The line fades out by the top of its lowest mark when that is near the end of the chat, so the
    // mark stands below it on its own. In a short chat the lowest mark can be far up: the line passes it.
    // Each mark that shows at rest, a prompt's or an answer's, is at most an 8 px dot tall. The back
    // mark fades away by itself, so the line doesn't stop short for it.
    let end = dots.length ? dots[dots.length - 1].y - 4 : -Infinity;
    for (let i = 0; i < answers.length; i++) {
      const pos = position(answerTops[i], view, total);
      y = Math.min(view - gap * (answers.length - i - 0.5), Math.max(y + gap, pos));
      answerEls[i].style.top = `${y}px`;
      answerEls[i].style.height = `${gap}px`;
      end = Math.max(end, y - 4);
    }
    if (backMark && backEl) backEl.style.top = `${position(backTop, view, total)}px`;
    if (end >= view - LINE_FADE) line.style.setProperty("--rail-end", `${Math.max(0, end)}px`);
    else line.style.removeProperty("--rail-end");
    mark(scrolled, view, total);
    line.replaceChildren(...dotEls, reading, thumb);
    // A redraw under the pointer keeps the card and its tick on the prompt nearest it.
    if (!card.hidden) showCard(nearest(hoverY));
  };
  // Scrolling moves the thumb and reading tick without measuring the prompts or rebuilding them.
  const mark = (scrolled = thread.scrollTop, view = thread.clientHeight, total = thread.scrollHeight) => {
    const cur = asks[currentPrompt(asks.map((i) => tops[i]), scrolled, view, total)] ?? -1;
    thumb.hidden = total <= view;
    thumb.style.top = `${position(readingAt(scrolled, view, total), view, total)}px`;
    reading.hidden = cur < 0;
    if (cur >= 0) {
      reading.style.top = `${position(tops[cur], view, total)}px`;
      reading.style.setProperty("--len", `${lineLength(prompts[cur].text.length)}px`);
      reading.style.setProperty("--tick", tickColour([prompts[cur].colour]));
    }
  };

  const yOf = (e: PointerEvent) => Math.max(0, Math.min(thread.clientHeight, e.clientY - el.getBoundingClientRect().top));
  const nearest = (y: number) => dots.reduce<Dot | null>((a, d) => (!a || Math.abs(d.y - y) < Math.abs(a.y - y) ? d : a), null);
  const showCard = (d: Dot | null) => {
    hot?.classList.remove("hot");
    hot = d ? dotEls[dots.indexOf(d)] : null;
    hot?.classList.add("hot");
    if (d) {
      if (preview?.el !== el) preview?.dismiss();
      preview = { el, dismiss: cancel };
    } else if (preview?.el === el) preview = null;
    card.hidden = !d;
    if (!d) return;
    const p = prompts[d.first];
    const more = d.last > d.first ? ` · +${d.last - d.first} more here` : "";
    card.replaceChildren(h("div", { class: "rail-text" }, previewWords(withoutStrikes(p.text))), h("div", { class: "rail-meta" }, `${p.who} · ${ago(Date.now() - p.at)}${more}`));
    card.style.top = `${Math.max(0, Math.min(d.y - 20, thread.clientHeight - 110))}px`;
  };
  const jump = (i: number) => {
    if (i < 0) return;
    thread.scrollTop = tops[i] / Math.max(1, thread.scrollHeight) * Math.max(0, thread.scrollHeight - thread.clientHeight);
    mark();
  };

  el.addEventListener("pointerdown", (e) => {
    const target = e.target as Element;
    if (target.closest(".rail-back")) return;
    // A right- or Control-click is for the context menu, never a scroll or a jump.
    if (e.button !== 0 || e.ctrlKey) return;
    const tick = target.closest<HTMLButtonElement>(".rail-answer");
    const box = thumb.getBoundingClientRect();
    // A colored mark can cover the thumb, but a drag there still keeps its grab offset.
    const onThumb = target === thumb || (!thumb.hidden && box.width > 0 && e.clientX >= box.left && e.clientX <= box.right && e.clientY >= box.top && e.clientY <= box.bottom);
    drag = { y0: e.clientY, top: thread.scrollTop, thumb: onThumb, moved: false, tick };
    // A tick takes the pointer only once it drags. Until then a release off the rail never reaches
    // the rail, so the window ends the press; the rail's own handler runs first for one on it.
    if (tick) {
      const end = () => {
        window.removeEventListener("pointerup", end);
        window.removeEventListener("pointercancel", end);
        if (drag?.tick) cancel();
      };
      window.addEventListener("pointerup", end);
      window.addEventListener("pointercancel", end);
      return;
    }
    el.classList.add("scrub");
    el.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });
  el.addEventListener("pointermove", (e) => {
    const y = yOf(e);
    hoverY = y;
    const still = drag?.tick && !drag.moved && Math.abs(e.clientY - drag.y0) <= 3;
    showCard(still || (!drag && (e.target as Element).closest(".rail-answer, .rail-back")) ? null : nearest(y));
    if (!drag) return;
    if (!drag.moved && Math.abs(e.clientY - drag.y0) > 3) {
      drag.moved = true;
      if (drag.tick) {
        el.classList.add("scrub");
        el.setPointerCapture?.(e.pointerId);
      }
    }
    if (!drag.moved) return;
    const range = Math.max(0, thread.scrollHeight - thread.clientHeight);
    thread.scrollTop = drag.thumb ? drag.top + (e.clientY - drag.y0) / thread.clientHeight * range : y / thread.clientHeight * range;
    mark();
  });
  el.addEventListener("pointerup", (e) => {
    const press = drag && !drag.moved ? drag : null;
    drag = null;
    el.classList.remove("scrub");
    // A tick opens here, not on its click: a render moves the rail into a new box, and a browser
    // drops the click of a press whose element left the page before its release.
    if (press?.tick) {
      if ((e.target as Element).closest(".rail-answer") === press.tick) opens.get(press.tick)?.();
    } else if (press && !press.thumb) jump(nearest(yOf(e))?.first ?? -1);
    showCard(null);
  });
  const cancel = () => {
    drag = null;
    el.classList.remove("scrub");
    showCard(null);
  };
  el.addEventListener("pointercancel", cancel);
  // A render moves the rail into a new box, which can drop the capture: take it back.
  el.addEventListener("lostpointercapture", (e) => {
    if (!drag) return;
    try {
      if (!el.isConnected) throw new Error("detached");
      el.setPointerCapture?.(e.pointerId);
    } catch {
      cancel();
    }
  });
  el.addEventListener("pointerleave", () => showCard(null));

  if (!onChange.has(thread)) {
    thread.addEventListener("scroll", () => onChange.get(thread)?.scroll());
    // On the next frame, not in the observer: placing the marks measures the page, and in WebKit that
    // can correct a size it has just reported, which it raises as a "ResizeObserver loop" error.
    let frame = 0;
    if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => {
      frame ||= requestAnimationFrame(() => { frame = 0; onChange.get(thread)?.resize(); });
    }).observe(thread);
  }
  // The thread's events and the keyboard go to this rail.
  const claim = () => {
    onChange.set(thread, { scroll: () => { if (!drag) showCard(null); mark(); }, resize: layout });
    active = { thread, step: (dir) => {
      layout();
      jump(asks[stepTarget(asks.map((i) => tops[i]), thread.scrollTop, thread.clientHeight, thread.scrollHeight, dir)] ?? -1);
    } };
  };
  claim();
  const answerTick = (key: string | undefined) => {
    const tick = focusKeyed(h("button", { type: "button", class: "rail-answer" }), `rail-answer:${key}`);
    // The pointer opens a tick from the rail's pointerup; a click with no pointer behind it (Enter
    // or Space) opens it here.
    tick.addEventListener("click", (e) => {
      if (e.detail === 0) opens.get(tick)?.();
    });
    return tick;
  };
  const update = (next: RailPrompt[], nextAnswers: RailAnswer[] = []) => {
    prompts = next;
    answers = nextAnswers;
    // The same question keeps its button through redraws: a click needs one element under both its
    // press and its release, so a button replaced in between would lose it.
    // Only a question with an id keeps its button: one known by its place could be another question.
    const kept = new Map(answerEls.filter((tick) => tick.dataset.key).map((tick) => [tick.dataset.key, tick]));
    answerEls = answers.map((a) => {
      const key = typeof a.el === "string" ? `past-${a.el}${a.unanswered ? "-unanswered" : ""}` : a.el.dataset.msg;
      const reused = key ? kept.get(key) : undefined;
      const tick = reused ?? answerTick(key);
      if (key) {
        kept.delete(key);
        tick.dataset.key = key;
      }
      opens.set(tick, a.open);
      tick.classList.toggle("mention", !!a.mention);
      tick.classList.toggle("unanswered", !!a.unanswered);
      tick.setAttribute("aria-label", a.label);
      tick.title = a.label;
      return tick;
    });
    const same = answerEls.length === answerMarks.children.length && answerEls.every((tick, i) => answerMarks.children[i] === tick);
    if (!same) answerMarks.replaceChildren(...answerEls);
    claim();
  };
  const back = (next: RailBack | null) => {
    // The same mark keeps its button, so its fade carries on through redraws.
    if (next?.at !== backMark?.at) {
      backEl?.remove();
      backEl = null;
      if (next) {
        const label = "Back to where you were reading";
        // A tab that held back the timer can leave the faded button in place: it no longer goes back.
        backEl = button(null, () => backMark && Date.now() < backMark.at + backMark.stay + backMark.fade && backMark.open(), "rail-back");
        backEl.setAttribute("aria-label", label);
        backEl.title = label;
        backEl.style.animationDuration = `${next.fade}ms`;
        backEl.style.animationDelay = `${next.at + next.stay - Date.now()}ms`;
        el.append(backEl);
      }
    }
    backMark = next;
  };
  return { el, layout, update, back };
}
