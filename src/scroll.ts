// Scroll containers rebuilt by the desktop render. Other scrolled descendants (including
// embedded editors) are restored by element identity when their DOM is retained.
const BOXES = [
  "main", ".side-lists", ".panel", ".lane-cards", ".drawer", ".task-meta", ".task-chat", ".task-people-options", ".rank-menu",
  ".mem-saved", ".mem-saved-notes", ".mem-timeline", ".settings-nav", ".whats-new",
  ".whats-new .notes", ".chat-picks", ".diagnostics", ".demo-zoom", ".term-tabs",
  "pre", "textarea", "input", ".vc-text",
];

const scopeOf = (el: HTMLElement) => el.closest<HTMLElement>("[data-scroll-scope]")?.dataset.scrollScope ?? "window";

/** Match rebuilt containers only within the same screen, project or dialog. Code blocks
 *  belong to their message, or their unchanged text outside chat, so a new reply
 *  never inherits another's scroll and streaming can extend the current one. */
function keys(root: HTMLElement): Map<HTMLElement, string> {
  const found = new Map<HTMLElement, string>();
  const counts = new Map<string, number>();
  const boxes = [...(root.matches(BOXES.join(",")) ? [root] : []), ...root.querySelectorAll<HTMLElement>(BOXES.join(","))];
  for (const el of boxes) {
    if (!(el instanceof HTMLElement)) continue;
    const kind = BOXES.find((selector) => el.matches(selector))!;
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
 *  with data-scroll-managed="true" on the scroller or an ancestor. No positions survive into a later render or screen. */
export function keepingScroll(root: HTMLElement, render: () => void) {
  const scrolled = shown(root).filter((el) => el.scrollTop !== 0 || el.scrollLeft !== 0);
  const before = scrolled.length ? keys(root) : new Map<HTMLElement, string>();
  const saved = scrolled.map((el) => ({ el, key: before.get(el), scope: scopeOf(el), top: el.scrollTop, left: el.scrollLeft }));
  render();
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
