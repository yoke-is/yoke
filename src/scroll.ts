// Scroll containers rebuilt by the desktop render. Other scrolled descendants (including
// embedded editors) are restored by element identity when their DOM is retained.
const BOXES = [
  "main", ".side-lists", ".panel", ".lane-cards", ".drawer", ".task-scroll", ".task-people-options", ".rank-menu",
  ".mem-saved", ".mem-saved-notes", ".mem-timeline", ".settings-nav", ".whats-new",
  ".whats-new .notes", ".chat-picks", ".diagnostics", ".demo-zoom", ".term-tabs",
  "pre", "textarea", "input", ".vc-text",
  ".channels", ".pin-list ul",
];

const scopeOf = (el: HTMLElement) => el.closest<HTMLElement>("[data-scroll-scope]")?.dataset.scrollScope ?? "window";

/** Match rebuilt containers only within the same screen, project or dialog. Code blocks
 *  belong to their message, or their unchanged text outside chat, so a new reply
 *  never inherits another's scroll and streaming can extend the current one. */
function keys(root: HTMLElement, kinds = BOXES): Map<HTMLElement, string> {
  const found = new Map<HTMLElement, string>();
  const counts = new Map<string, number>();
  const boxes = [...(root.matches(kinds.join(",")) ? [root] : []), ...root.querySelectorAll<HTMLElement>(kinds.join(","))];
  for (const el of boxes) {
    if (!(el instanceof HTMLElement)) continue;
    const kind = kinds.find((selector) => el.matches(selector))!;
    const scope = scopeOf(el);
    const owner = el.closest("[data-msg], [data-column]");
    const field = el.getAttribute("name") ?? el.getAttribute("aria-label") ?? el.id;
    const base = JSON.stringify([scope, kind, owner?.getAttribute("data-msg") ?? owner?.getAttribute("data-column"), field, kind === "pre" && !owner?.hasAttribute("data-msg") ? el.textContent : null]);
    const occurrence = counts.get(base) ?? 0;
    counts.set(base, occurrence + 1);
    found.set(el, `${base}:${occurrence}`);
  }
  return found;
}

/** The root and its elements, leaving out what a closed <details> hides. Nothing there can be
 *  scrolled, and reading the scroll of an element there makes Chrome lay out its hidden subtree,
 *  one per element: every chat message has a closed menu, so a long chat spent most of a redraw
 *  on those reads. (A scroller left scrolled inside a <details> that was then closed keeps its
 *  offset only while its element is kept.) */
function shown(root: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = [root];
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, (n) =>
    n.parentElement instanceof HTMLDetailsElement && !n.parentElement.open && n.nodeName !== "SUMMARY"
      ? NodeFilter.FILTER_REJECT
      : NodeFilter.FILTER_ACCEPT,
  );
  for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n instanceof HTMLElement) out.push(n);
  return out;
}

/** Read scroll before building anything (building can detach retained nodes), then restore
 *  after attachment. Synchronous restoration leaves chat/live follow and explicit jumps to
 *  their own queued post-render logic. Owner-managed synchronous scrolling opts out
 *  with data-scroll-managed="true" on the scroller or an ancestor. The boxes a view is made of are
 *  also remembered when it leaves the page, and put back there when it returns. */
export function keepingScroll(root: HTMLElement, render: () => void) {
  const leaving = root.isConnected ? viewBoxes(root) : new Map<string, HTMLElement>();
  for (const [key, el] of leaving) if (!returning.has(key)) left.set(key, { top: el.scrollTop, left: el.scrollLeft });
  const were = scopesShown();
  draws++;
  try {
    keepOver(root, render);
  } finally {
    draws--;
  }
  if (!root.isConnected) return;
  const now = scopesShown();
  for (const [key, place] of left) {
    const scope = scopeIn(key);
    if (!now.has(scope)) returning.delete(key);
    else if (!were.has(scope) && (place.top || place.left)) returning.set(key, { ...place, wrote: 0, until: Date.now() + RETURN_MS });
  }
  putBack();
}

let draws = 0;
/** Whether a redraw is under way: a box can be at its top until its scroll is put back. */
export const redrawing = () => draws > 0;

/** The scrolled boxes of a view, remembered between visits. What is scrolled inside one message or
 *  field, or in a dialog, starts again each time it is opened. */
const VIEW_BOXES = ["main", ".lane-cards", ".mem-saved", ".mem-timeline", ".mem-plex-viewport"];
/** How long a returning view has to load what it was scrolled over. */
const RETURN_MS = 10_000;
/** Where each view's boxes were when last on the page, for this session. */
const left = new Map<string, { top: number; left: number }>();
/** The ones on their way back: what they wait for may still be loading. `wrote`: the scroll last
 *  written, so a box that something else has moved since is left alone. */
const returning = new Map<string, { top: number; left: number; wrote: number; until: number }>();
let frame = 0;

const scopeIn = (key: string): string => JSON.parse(key.slice(0, key.lastIndexOf(":")))[0];

/** The views on the page, whichever part of it is being drawn. */
const scopesShown = () => new Set([...document.querySelectorAll<HTMLElement>("[data-scroll-scope]")].map((el) => el.dataset.scrollScope!));

function viewBoxes(root: HTMLElement): Map<string, HTMLElement> {
  const found = new Map<string, HTMLElement>();
  for (const [el, key] of keys(root, VIEW_BOXES)) {
    const scope = scopeOf(el);
    if (scope !== "window" && !scope.startsWith("dialog:") && !el.closest('[data-scroll-managed="true"]')) found.set(key, el);
  }
  return found;
}

/** The reader is scrolling or typing: what hasn't come back by now stays where they have it. */
const letGo = () => returning.clear();
if (typeof window !== "undefined") for (const input of ["wheel", "touchstart", "pointerdown", "keydown"]) window.addEventListener(input, letGo, { capture: true, passive: true });

/** Scroll what is returning towards its place, each frame until it is there. */
function putBack() {
  cancelAnimationFrame(frame);
  if (!returning.size || typeof document === "undefined") return;
  const boxes = viewBoxes(document.body);
  for (const [key, to] of returning) {
    const el = boxes.get(key);
    if (Date.now() > to.until || (el && el.scrollTop !== 0 && Math.abs(el.scrollTop - to.wrote) > 1)) {
      returning.delete(key);
      continue;
    }
    if (!el) continue;
    if (el.scrollTop !== to.top) el.scrollTop = to.top;
    if (el.scrollLeft !== to.left) el.scrollLeft = to.left;
    to.wrote = el.scrollTop;
    if (Math.abs(el.scrollTop - to.top) <= 1 && Math.abs(el.scrollLeft - to.left) <= 1) returning.delete(key);
  }
  if (returning.size) frame = requestAnimationFrame(putBack);
}

/** Where a draft was scrolled when its message box left the page. The box is kept, but a browser
 *  scrolls it to its top; it returns to its place if the words are still the same. */
const drafts = new WeakMap<HTMLElement, { top: number; words: string | null }>();

function keepOver(root: HTMLElement, render: () => void) {
  const scrolled = shown(root).filter((el) => el.scrollTop !== 0 || el.scrollLeft !== 0);
  const before = scrolled.length ? keys(root) : new Map<HTMLElement, string>();
  const saved = scrolled.map((el) => ({ el, key: before.get(el), scope: scopeOf(el), top: el.scrollTop, left: el.scrollLeft }));
  render();
  for (const { el, top } of saved) if (!root.contains(el) && el.matches(".vc-text")) drafts.set(el, { top, words: el.textContent });
  for (const el of root.querySelectorAll<HTMLElement>(".vc-text")) {
    const was = drafts.get(el);
    if (was?.words === el.textContent) el.scrollTop = was.top;
    drafts.delete(el);
  }
  if (!saved.length) return;
  const after = new Map([...keys(root)].map(([el, key]) => [key, el]));
  for (const s of saved) {
    const el = root.contains(s.el) && scopeOf(s.el) === s.scope ? s.el : s.key ? after.get(s.key) : undefined;
    if (!el || el.closest('[data-scroll-managed="true"]')) continue;
    // A box the redraw kept mounted is still where it was; writing its scroll would stop one under way.
    if (el.scrollTop !== s.top) el.scrollTop = s.top;
    if (el.scrollLeft !== s.left) el.scrollLeft = s.left;
  }
}
