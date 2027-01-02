import { appModals } from "./modal";
// Resting on the line under a message ("3 replies") shows the newest of its thread, which scroll where
// they don't all fit. It lies over the window, outside the chat, so the chat doesn't move for it, and
// looking at it doesn't mark the thread read.
// The same line on a thread in the Threads list does the same.
import { h, type Child } from "../dom";
import { pointer } from "../pointerMoved";
import { pressInProgress } from "../pressHold";
import { repliesLabel } from "../threadLogic";
import "./threadPreview.css";

export interface PreviewRow { /** The reply's own, the same in every read. */ key: string; who: string; when: string; text: string; /** Said on the way to an answer, so not a reply yet. */ progress: boolean; /** Its message's `hostOnlyMark`. */ only?: Record<string, string> }
export interface PreviewSource {
  /** The `data-focus-key` of the line's `button`, which the one that replaces it in a redraw has too. */
  key: string;
  /** What the rows are read from: another object once it has changed. */
  version: () => unknown;
  /** The newest `MOST` of the thread's replies, oldest first, and how many it has. */
  read: () => { rows: PreviewRow[]; count: number };
  /** A reply's words, with the ids in them as pills. */
  words: (text: string) => Child[];
  open: () => void;
  /** The thread is on screen already. */
  shown: () => boolean;
}

/** How long the pointer or focus rests on a line before its preview opens. */
const REST_MS = 350;
/** How long the pointer may be off both the line and the preview, on its way between them. */
const AWAY_MS = 250;
/** The most replies drawn: the thread itself has the rest. */
export const MOST = 20;
const MAX_HEIGHT_PX = 420;
/** The most the fade covers of what is scrolled out above. */
const FADE_PX = 20;
const GAP_PX = 4;
const EDGE_PX = 12;
export const PREVIEW_ID = "thread-preview";

/** `onLine`: the pointer that opened it is still on the line. `at`: where the line was when it was last laid out.
 *  `from`: how far down its replies it was put, which says whether the person has scrolled them. */
interface Open { source: PreviewSource; line: HTMLElement; card: HTMLElement; by: "pointer" | "focus"; onLine: boolean; version: unknown; replies: ReturnType<PreviewSource["read"]>; at: number; from: number; end: AbortController }
let open: Open | null = null;
const LINES = ".thread .thread-bar, .threads-list .threads-count";
const VIEWS = ".thread, .threads-list";
/** What has `line`'s focus and presses: itself in a channel, its whole row in the Threads list. */
const button = (line: HTMLElement) => line.closest("button")!;
let resting: ReturnType<typeof setTimeout> | undefined;
let leaving: ReturnType<typeof setTimeout> | undefined;
/** The line whose preview Escape closed, until what opened it, the pointer or focus, leaves the line. */
let dismissed: { key: string; by: Open["by"] } | null = null;
/** Whether focus is moving by the Tab key: put back on a line by the app, it opens nothing. */
let tabbing = false;
document.addEventListener("keydown", (e) => { tabbing = e.key === "Tab"; }, true);
document.addEventListener("pointerdown", () => {
  tabbing = false;
  clearTimeout(resting);
}, true);
for (const type of ["pointermove", "pointerover"] as const) document.addEventListener(type, (e) => {
  // Not by the line's own pointerleave: one that a redraw put under the pointer may not get it.
  const on = e.target instanceof Element ? e.target.closest<HTMLElement>(LINES) : null;
  if (dismissed?.by === "pointer" && (on && button(on).dataset.focusKey) !== dismissed.key) dismissed = null;
}, { capture: true, passive: true });

const covered = (line: HTMLElement) => !!line.closest("[inert]") || !!appModals('[aria-modal="true"], dialog[open]:not([aria-modal="false"])').length;

/** The line on the page now for `key`. */
const lineFor = (key: string) => [...document.querySelectorAll<HTMLElement>(LINES)].find((line) => button(line).dataset.focusKey === key);

/** Whether any of `line` is in view, not scrolled out of the chat or the list. */
function inView(line: HTMLElement): boolean {
  const at = line.getBoundingClientRect();
  const view = line.closest(VIEWS)?.getBoundingClientRect();
  return !!view && at.bottom >= view.top && at.top <= view.bottom;
}

/** Whether the pointer or focus is on `line`. A browser may not say that the pointer is on a line that
 *  a redraw put under it. */
function restsOn(line: HTMLElement, by: Open["by"]): boolean {
  if (by === "focus") return document.activeElement === button(line);
  const r = line.getBoundingClientRect();
  return pointer.x >= r.left && pointer.x <= r.right && pointer.y >= r.top && pointer.y <= r.bottom;
}

/** Give `line`, which is in its `button` already, its preview. */
export function previewOn(line: HTMLElement, source: PreviewSource) {
  const pressed = button(line);
  pressed.setAttribute("aria-describedby", PREVIEW_ID);
  const rest = (by: Open["by"]) => {
    if (open?.source.key === source.key || (dismissed?.key === source.key && dismissed.by === by)) return;
    clearTimeout(resting);
    resting = setTimeout(() => {
      // A redraw may have put a new line in its place meanwhile.
      const now = line.isConnected ? line : lineFor(source.key);
      if (now && restsOn(now, by) && inView(now) && !source.shown() && !covered(now)) show(now, source, by);
    }, REST_MS);
  };
  const pointed = (e: PointerEvent) => { if (e.pointerType !== "touch" && !e.buttons && pointer.moved) rest("pointer"); };
  line.addEventListener("pointerenter", pointed);
  line.addEventListener("pointermove", pointed);
  line.addEventListener("pointerleave", () => {
    clearTimeout(resting);
    // Straight out of the window, it is seen nowhere else. One taken off the page wasn't left.
    if (line.isConnected && dismissed?.key === source.key && dismissed.by === "pointer") dismissed = null;
  });
  pressed.addEventListener("focus", () => { if (tabbing) rest("focus"); });
  // A redraw that replaces the line hands its focus to the new one, a moment later.
  pressed.addEventListener("blur", () => setTimeout(() => {
    const on = document.activeElement;
    if (on instanceof HTMLElement && on.dataset.focusKey === source.key) return;
    if (dismissed?.key === source.key && dismissed.by === "focus") dismissed = null;
    if (open?.source.key === source.key && open.by === "focus") close();
  }));
  // Before the press opens the thread.
  pressed.addEventListener("click", () => { clearTimeout(resting); close(); }, true);
}

function close() {
  clearTimeout(leaving);
  leaving = undefined;
  open?.end.abort();
  open?.card.remove();
  open = null;
}

function show(line: HTMLElement, source: PreviewSource, by: Open["by"]) {
  close();
  const end = new AbortController();
  const card = h("div", { class: "thread-preview", id: PREVIEW_ID, role: "tooltip" });
  const o: Open = (open = { source, line, card, by, onLine: true, version: undefined, replies: { rows: [], count: 0 }, at: 0, from: 0, end });
  document.body.append(card);
  read(o);
  if (!o.replies.rows.length) return close();
  lay(o);
  // The line keeps its focus through a press here: losing it would close this before the click.
  card.addEventListener("mousedown", (e) => e.preventDefault());
  card.addEventListener("click", (e) => {
    close();
    // A pill in the words has opened what it names.
    if (!(e.target instanceof Element && e.target.closest("button, .chip"))) source.open();
  });
  const on = { capture: true, signal: end.signal };
  const inside = (e: Event) => e.target instanceof Node && (card.contains(e.target) || o.line.contains(e.target));
  const left = () => {
    if (o.by === "pointer") leaving ??= setTimeout(() => { leaving = undefined; close(); }, AWAY_MS);
  };
  document.addEventListener("pointermove", (e) => {
    o.onLine = e.target instanceof Node && o.line.contains(e.target);
    if (!inside(e)) return left();
    clearTimeout(leaving);
    leaving = undefined;
  }, on);
  document.documentElement.addEventListener("pointerleave", (e) => { if (e.target === document.documentElement) left(); }, on);
  document.addEventListener("pointerdown", (e) => { if (!inside(e)) close(); }, on);
  // On the window, ahead of what else Escape closes.
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.isComposing) return;
    // A dialog that has just opened over it has the key.
    if (covered(o.line)) return close();
    e.preventDefault();
    e.stopImmediatePropagation();
    if (by === "focus" || o.onLine) dismissed = { key: source.key, by };
    close();
  }, on);
  window.addEventListener("resize", close, { signal: end.signal });
  document.addEventListener("scroll", (e) => { if (e.target instanceof Node && e.target.contains(o.line)) follow(o); }, on);
  let due = false;
  const soon = () => {
    if (due) return;
    due = true;
    requestAnimationFrame(() => {
      due = false;
      if (open !== o) return;
      // Replacing what is being pressed would lose the click.
      if (pressInProgress()) soon();
      else update(o);
    });
  };
  const seen = new MutationObserver(soon);
  seen.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["inert", "aria-modal"] });
  end.signal.addEventListener("abort", () => seen.disconnect());
}

/** The page changed: keep to the line, which may be a new one, and to what the thread holds. */
function update(o: Open) {
  if (!o.line.isConnected) {
    const now = lineFor(o.source.key);
    if (!now) return close();
    o.line = now;
  }
  // Taken off the page with its focus, a line may not say that it lost it.
  if (covered(o.line) || o.source.shown() || (o.by === "focus" && document.activeElement !== button(o.line))) return close();
  const changed = o.version !== o.source.version() && read(o);
  if (!o.replies.rows.length) return close();
  follow(o, changed);
}

/** Go with the line when it moved, and draw the replies that `changed`. It closes when the line left the
 *  pointer or the chat's view; with the pointer on the preview, it stays where it is. */
function follow(o: Open, changed = false) {
  if (o.card.matches(":hover")) {
    if (changed) draw(o);
    return;
  }
  const moved = Math.abs(o.line.getBoundingClientRect().top - o.at) >= 1;
  if (moved && ((o.by === "pointer" && !restsOn(o.line, "pointer")) || !inView(o.line))) return close();
  if (moved || changed) lay(o);
}

/** Read the replies. True when they changed. */
function read(o: Open): boolean {
  const was = JSON.stringify(o.replies);
  o.version = o.source.version();
  o.replies = o.source.read();
  return JSON.stringify(o.replies) !== was;
}

/** Put it beside its line, on the side with more room, with the replies in it. */
function lay(o: Open) {
  side(o);
  draw(o);
  place(o);
}

/** Draw the newest replies, scrolled to the newest, or to its start when it alone is too long. Once the
 *  person has scrolled them, what they are reading stays where it is. */
function draw(o: Open) {
  const { rows, count } = o.replies;
  const was = o.card.querySelector<HTMLElement>(".thread-preview-list");
  const top = was && Math.abs(was.scrollTop - o.from) > 1 ? was.scrollTop : null;
  const reading = top === null ? null : rowsOf(was!).find((row) => row.offsetTop - was!.offsetTop + row.offsetHeight > top) ?? null;
  const into = reading ? top! - (reading.offsetTop - was!.offsetTop) : 0;
  const list = h("div", { class: "thread-preview-list" }, ...rows.map((r) =>
    h("div", { class: "thread-preview-row", "data-row": r.key, ...r.only }, h("div", { class: "thread-preview-who" }, h("b", {}, r.who), h("span", {}, r.when)), h("p", {}, ...o.source.words(r.text)))));
  // Tab goes on from the line, not into what lies over it: the thread has the same pills.
  for (const pill of list.querySelectorAll("button")) pill.tabIndex = -1;
  const replies = rows.filter((r) => !r.progress).length;
  const said = !replies ? `Progress so far${count ? `, after ${repliesLabel(count)}` : ""}` : replies < count ? `Latest ${replies} of ${repliesLabel(count)}` : repliesLabel(count);
  o.card.replaceChildren(h("div", { class: "thread-preview-count" }, said), list);
  const drawn = rowsOf(list);
  const newest = drawn.at(-1);
  if (!newest) return;
  const kept = reading && drawn.find((row) => row.dataset.row === reading.dataset.row);
  const start = newest.offsetTop - list.offsetTop;
  // To the end when the newest fits, and otherwise to its start, with the fade on the reply before it.
  list.scrollTop = newest.offsetHeight <= list.clientHeight ? list.scrollHeight : start - FADE_PX;
  o.from = list.scrollTop;
  if (top !== null) list.scrollTop = kept ? kept.offsetTop - list.offsetTop + into : top;
  const fade = () => {
    list.classList.toggle("more-above", list.scrollTop > 1);
    // Never over who wrote the newest, just below the edge.
    const room = start - list.scrollTop;
    list.style.setProperty("--fade", `${room >= 0 ? Math.min(FADE_PX, room) : FADE_PX}px`);
    list.classList.toggle("more-below", list.scrollHeight - list.clientHeight - list.scrollTop > 1);
  };
  fade();
  list.addEventListener("scroll", fade, { passive: true });
}

const rowsOf = (list: HTMLElement) => [...list.children] as HTMLElement[];

/** Above or below the line, wherever there is more room. */
function side(o: Open) {
  const at = o.line.getBoundingClientRect();
  const above = at.top - GAP_PX - EDGE_PX;
  const below = window.innerHeight - at.bottom - GAP_PX - EDGE_PX;
  o.card.dataset.side = above > below ? "above" : "below";
  o.card.style.maxHeight = `${Math.max(0, Math.min(MAX_HEIGHT_PX, Math.max(above, below)))}px`;
}

function place(o: Open) {
  const at = o.line.getBoundingClientRect();
  o.at = at.top;
  const { style } = o.card;
  const above = o.card.dataset.side === "above";
  style.top = above ? "" : `${at.bottom + GAP_PX}px`;
  style.bottom = above ? `${window.innerHeight - at.top + GAP_PX}px` : "";
  // Where the chat or the list is too narrow for it, it ends at the right edge of that.
  const width = o.card.offsetWidth;
  const left = Math.min(at.left, (o.line.closest(VIEWS)?.getBoundingClientRect().right ?? 0) - width);
  style.left = `${Math.max(EDGE_PX, Math.min(left, window.innerWidth - width - EDGE_PX))}px`;
}
