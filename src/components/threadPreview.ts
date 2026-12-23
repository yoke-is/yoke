// Resting on the line under a message ("3 replies") shows the newest of its thread, to read only. It
// lies over the window, outside the chat, so the chat doesn't move for it, and looking at it doesn't
// mark the thread read.
import { h } from "../dom";
import { repliesLabel } from "../threadLogic";

export interface PreviewRow { who: string; when: string; text: string; /** Said on the way to an answer, so not a reply yet. */ progress: boolean }
export interface PreviewSource {
  /** The line's `data-focus-key`, which the one that replaces it in a redraw has too. */
  key: string;
  /** What the rows are read from: another object once it has changed. */
  version: () => unknown;
  /** The thread's replies, oldest first, and how many it has. */
  read: () => { rows: PreviewRow[]; count: number };
  open: () => void;
  /** The thread is on screen already. */
  shown: () => boolean;
}

/** How long the pointer or focus rests on a line before its preview opens. */
const REST_MS = 350;
/** How long the pointer may be off both the line and the preview, on its way between them. */
const AWAY_MS = 250;
/** The most replies drawn, to see how many fit. */
const MOST = 20;
const MAX_HEIGHT_PX = 420;
const GAP_PX = 4;
const EDGE_PX = 12;
export const PREVIEW_ID = "thread-preview";

interface Open { source: PreviewSource; line: HTMLElement; card: HTMLElement; by: "pointer" | "focus"; version: unknown; drawn: string; at: number; end: AbortController }
let open: Open | null = null;
let resting: ReturnType<typeof setTimeout> | undefined;
let leaving: ReturnType<typeof setTimeout> | undefined;
/** The line whose preview Escape closed, until what opened it, the pointer or focus, leaves the line. */
let dismissed: { key: string; by: Open["by"] } | null = null;
/** Whether focus is moving by the Tab key: put back on a line by the app, it opens nothing. */
let tabbing = false;
document.addEventListener("keydown", (e) => { tabbing = e.key === "Tab"; }, true);
document.addEventListener("pointerdown", () => { tabbing = false; }, true);

const covered = (line: HTMLElement) => !!line.closest("[inert]") || !!document.querySelector('[aria-modal="true"], dialog[open]:not([aria-modal="false"])');

/** Give `line` its preview. */
export function previewOn(line: HTMLElement, source: PreviewSource) {
  line.setAttribute("aria-describedby", PREVIEW_ID);
  const undismiss = (by: Open["by"]) => { if (dismissed?.key === source.key && dismissed.by === by) dismissed = null; };
  const rest = (by: Open["by"]) => {
    if (open?.source.key === source.key || (dismissed?.key === source.key && dismissed.by === by)) return;
    clearTimeout(resting);
    resting = setTimeout(() => { if (line.isConnected && !source.shown() && !covered(line)) show(line, source, by); }, REST_MS);
  };
  const pointed = (e: PointerEvent) => { if (e.pointerType !== "touch" && !e.buttons) rest("pointer"); };
  line.addEventListener("pointerenter", pointed);
  line.addEventListener("pointermove", pointed);
  line.addEventListener("pointerleave", () => {
    clearTimeout(resting);
    undismiss("pointer");
  });
  line.addEventListener("focus", () => { if (tabbing) rest("focus"); });
  // A redraw that replaces the line hands its focus to the new one, a moment later.
  line.addEventListener("blur", () => setTimeout(() => {
    const on = document.activeElement;
    if (on instanceof HTMLElement && on.dataset.focusKey === source.key) return;
    clearTimeout(resting);
    undismiss("focus");
    if (open?.source.key === source.key && open.by === "focus") close();
  }));
  // Before the press opens the thread.
  line.addEventListener("click", () => { clearTimeout(resting); close(); }, true);
}

function close() {
  clearTimeout(leaving);
  open?.end.abort();
  open?.card.remove();
  open = null;
}

function show(line: HTMLElement, source: PreviewSource, by: Open["by"]) {
  close();
  const end = new AbortController();
  const card = h("div", { class: "thread-preview", id: PREVIEW_ID, role: "tooltip" });
  const o: Open = (open = { source, line, card, by, version: undefined, drawn: "", at: 0, end });
  document.body.append(card);
  if (!draw(o)) return close();
  place(o);
  card.addEventListener("click", () => {
    close();
    source.open();
  });
  const on = { capture: true, signal: end.signal };
  const inside = (e: Event) => e.target instanceof Node && (card.contains(e.target) || o.line.contains(e.target));
  const left = () => {
    if (o.by === "pointer") leaving ??= setTimeout(() => { leaving = undefined; close(); }, AWAY_MS);
  };
  document.addEventListener("pointermove", (e) => {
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
    dismissed = { key: source.key, by };
    close();
  }, on);
  window.addEventListener("resize", close, { signal: end.signal });
  document.addEventListener("scroll", (e) => { if (e.target instanceof Node && e.target.contains(o.line)) moved(o); }, on);
  let due = false;
  const seen = new MutationObserver(() => {
    if (due) return;
    due = true;
    requestAnimationFrame(() => { due = false; if (open === o) update(o); });
  });
  seen.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["inert", "aria-modal"] });
  end.signal.addEventListener("abort", () => seen.disconnect());
}

/** The page changed: keep to the line, which may be a new one, and to what the thread holds. */
function update(o: Open) {
  if (!o.line.isConnected) {
    const now = [...document.querySelectorAll<HTMLElement>(".thread .thread-bar")].find((line) => line.dataset.focusKey === o.source.key);
    if (!now) return close();
    o.line = now;
  }
  // Taken off the page with its focus, a line may not say that it lost it.
  if (covered(o.line) || o.source.shown() || (o.by === "focus" && document.activeElement !== o.line)) return close();
  if (o.version !== o.source.version() && !draw(o)) return close();
  moved(o);
}

/** The line moved. The preview goes with it, unless the pointer is on the preview, or was on the
 *  line and so isn't any more. */
function moved(o: Open) {
  const { top } = o.line.getBoundingClientRect();
  if (Math.abs(top - o.at) < 1 || o.card.matches(":hover")) return;
  const view = o.line.closest(".thread")!.getBoundingClientRect();
  if (o.by === "pointer" || top < view.top || top > view.bottom) return close();
  place(o);
}

/** Draw the replies anew when they changed. False when there are none. */
function draw(o: Open): boolean {
  o.version = o.source.version();
  const { rows, count } = o.source.read();
  const now = JSON.stringify([rows, count]);
  if (now === o.drawn) return true;
  o.drawn = now;
  if (!rows.length) return false;
  const list = h("div", { class: "thread-preview-list" }, ...rows.slice(-MOST).map((r) =>
    h("div", { class: "thread-preview-row", ...(r.progress ? { "data-progress": "" } : {}) }, h("div", { class: "thread-preview-who" }, h("b", {}, r.who), h("span", {}, r.when)), h("p", {}, r.text))));
  o.card.replaceChildren(h("div", { class: "thread-preview-count" }), list);
  fit(o, count);
  return true;
}

/** Leave out the oldest that don't fit. The newest stays, cut short when it alone is too long. */
function fit(o: Open, count: number) {
  const list = o.card.querySelector<HTMLElement>(".thread-preview-list")!;
  // First, since it takes its height from the replies.
  const head = () => {
    const replies = list.querySelectorAll(".thread-preview-row:not([data-progress])").length;
    o.card.firstElementChild!.textContent = !count ? "Progress so far" : replies < count ? `Latest ${replies} of ${repliesLabel(count)}` : repliesLabel(count);
  };
  if (!o.card.style.maxHeight) side(o);
  head();
  while (list.children.length > 1 && list.scrollHeight > list.clientHeight) {
    list.firstElementChild!.remove();
    head();
  }
  list.classList.toggle("cut", list.scrollHeight > list.clientHeight);
}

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
  // Under a message of the reader's own, at the right of the chat, it ends where the line does.
  const width = o.card.offsetWidth;
  const left = at.left + width > (o.line.closest(".thread")?.getBoundingClientRect().right ?? 0) ? at.right - width : at.left;
  style.left = `${Math.max(EDGE_PX, Math.min(left, window.innerWidth - width - EDGE_PX))}px`;
}
