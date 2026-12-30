// Drag to chat, the pure part: when a press becomes a drag, the rectangle it
// draws, which stamped elements it covers, and the context block that goes to
// the chief of staff ahead of the message.

import { redactSecrets } from "../secretRedaction";
import type { YokeContext } from "../context";

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** A press that moves farther than this is a drag; less is a click. */
export const DRAG_PX = 6;

export function isDrag(from: Point, to: Point, threshold = DRAG_PX): boolean {
  return Math.hypot(to.x - from.x, to.y - from.y) > threshold;
}

/**
 * Whether a press may become a drag to chat. ⌥ forces it, even on something
 * draggable or in the blank space beside text; ⌘ and ⌃ keep their clicks; only the primary button drags.
 */
export function mayStartDrag(e: { button: number; metaKey: boolean; ctrlKey: boolean }): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey;
}

/** Presses here are left alone: typing and selecting text, the popover itself, the prompt rail (a drag on it
 *  scrubs) and the canvas editor (a drag there draws or selects shapes; ⌥-drag duplicates them). */
const OWN_GESTURES = "input, textarea, select, [contenteditable=''], [contenteditable='true'], .vc, .yk-pop, .rail, .canvas-host";
/** Things a press drags itself; ⌥ starts drag-to-ask on them anyway. */
const DRAGGABLE = "[data-drag]";

/** Resize handles always own their drag, including Option-drag and presses on a child. */
export function isResizeHandle(target: Element): boolean {
  return Boolean(target.closest("[data-resize-handle], [role='separator'], .pane-handle, .term-grip"));
}

/** Controls show an arrow or a hand over their labels, never the I-beam. */
const CONTROLS = "button, a, label, [role='button'], .pane-handle, [data-drag]";

/**
 * Whether a press on `target` starts drag-to-ask rather than its own gesture:
 * dragging a draggable element, or selecting the text under the I-beam (`onText`).
 */
export function startsAsk(target: Element, altKey: boolean, onText = false): boolean {
  return !isResizeHandle(target) && !target.closest(OWN_GESTURES) && (altKey || (!target.closest(DRAGGABLE) && !onText));
}

type CaretDoc = Document & {
  caretPositionFromPoint?(x: number, y: number): { offsetNode: Node } | null;
  caretRangeFromPoint?(x: number, y: number): Range | null;
};

/** What a person reads and selects from as one piece, the blank space inside it included: a message,
 *  a document, and a task's description and comments. */
const TEXTS = ".msg, .doc-body, .drawer .desc, .drawer .text";

/** Whether `el` holds words of its own, as a paragraph does: in it, or in inline elements in it. */
function holdsWords(el: Element): boolean {
  return [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE ? !!n.textContent?.trim() :
    n instanceof Element && !n.matches(CONTROLS) && getComputedStyle(n).display === "inline" && holdsWords(n));
}

/** Whether a press on `target` is in an element with text to select, though maybe beside its words. */
function inText(target: Element): boolean {
  if (target.closest(TEXTS)?.textContent?.trim()) return true;
  let block: Element | null = target;
  while (block && getComputedStyle(block).display === "inline") block = block.parentElement;
  return !!block && holdsWords(block);
}

/**
 * Whether a press on `target` at (x, y) selects text: anywhere in an element that holds some, so a
 * drag can begin in the blank space past a line's end. With ⌥, only on a line of the text itself:
 * the space around it is then for drag-to-ask.
 */
export function pressOnText(target: Element, x: number, y: number, altKey = false): boolean {
  if (target.closest(CONTROLS)) return false;
  const s = getComputedStyle(target);
  // WebKit has only the prefixed property.
  if ((s.userSelect || s.webkitUserSelect) === "none" || (s.cursor !== "auto" && s.cursor !== "text" && s.cursor !== "")) return false;
  if (!altKey && inText(target)) return true;
  const d = document as CaretDoc;
  const node = d.caretPositionFromPoint?.(x, y)?.offsetNode ?? d.caretRangeFromPoint?.(x, y)?.startContainer ?? null;
  // The caret snaps to the nearest text even from empty space: the point must be on a line of it.
  if (!node || node.nodeType !== Node.TEXT_NODE || !target.contains(node) || !node.textContent?.trim()) return false;
  const r = document.createRange();
  r.selectNodeContents(node);
  return [...r.getClientRects()].some((b) => x >= b.left && x <= b.right && y >= b.top && y <= b.bottom);
}

export function rectOf(a: Point, b: Point): Rect {
  return { left: Math.min(a.x, b.x), top: Math.min(a.y, b.y), right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y) };
}

/** Touching edges count: a thin rectangle drawn along a card still selects it. */
export function intersects(a: Rect, b: Rect): boolean {
  return a.left <= b.right && b.left <= a.right && a.top <= b.bottom && b.top <= a.bottom;
}

/** Most selections cover a few elements; a sweep over the window stops here. */
export const MAX_ITEMS = 40;

/**
 * The contexts of the candidates (in document order) whose boxes meet the
 * selection. Empty boxes (hidden elements) and repeats are left out.
 */
export function pick(candidates: { rect: Rect; ctx: YokeContext }[], sel: Rect, max = MAX_ITEMS): YokeContext[] {
  const seen = new Set<string>();
  const out: YokeContext[] = [];
  for (const c of candidates) {
    const r = c.rect;
    if (r.right - r.left <= 0 || r.bottom - r.top <= 0 || !intersects(r, sel)) continue;
    const key = JSON.stringify(c.ctx);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c.ctx);
    if (out.length >= max) break;
  }
  return out;
}

/** The most visible text a box with nothing described under it sends. */
export const MAX_TEXT = 400;

/** The visible text of the runs (text nodes and their line boxes) under the selection, as one clipped line. */
export function textUnder(runs: { text: string; rects: Rect[] }[], sel: Rect, max = MAX_TEXT): string {
  const words = runs
    .filter((r) => r.rects.some((b) => b.right > b.left && b.bottom > b.top && intersects(b, sel)))
    .map((r) => r.text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" ");
  return clip(redactSecrets(words), max);
}

/**
 * What Chat can describe from a box: the elements under it, or the visible text if none are described.
 */
export function selectionFor(items: YokeContext[], text: string): YokeContext[] {
  if (items.length) return items;
  return text ? [{ kind: "region", text }] : [];
}

const OPEN = "[Selected in Yoke]";
/** Opens the block of a selection sent to an agent, which the chat shows like any message. */
const OPEN_SENT = "[Sent from a selection in Yoke]";
const CLOSE = "[End of selection]";

/** The block for a selection sent to an agent with its picture: as [`contextBlock`], but not a question. */
export function sentBlock(items: YokeContext[], where: string): string {
  return [
    OPEN_SENT,
    `${redactSecrets(where)}: the user dragged a box over part of the Yoke window and sent you what it covers. The picture of it is attached to the message.`,
    items.length ? "Each line below is one element under the box, as Yoke describes it:" : "Nothing under the box has a description: go by the picture.",
    ...items.map(line),
    CLOSE,
  ].join("\n");
}

/** One element as a line of JSON, with anything that looks like a secret hidden. */
const line = (c: YokeContext) => JSON.stringify(c, (_key, value) => typeof value === "string" ? redactSecrets(value) : value);

/**
 * The block sent ahead of the message: a line saying what it is, then one JSON
 * object per selected element, as the app describes it.
 */
export function contextBlock(items: YokeContext[], where: string, source: "selection" | "screenshot" = "selection"): string {
  return [
    OPEN,
    source === "screenshot"
      ? `${redactSecrets(where)}: the user is asking about a screenshot in chat.`
      : `${redactSecrets(where)}: the user dragged a box over part of the Yoke window and is asking about what it covers.`,
    source === "screenshot"
      ? "The line below identifies the original attachment:"
      : "Each line below is one element under the box, as Yoke describes it (no screenshot):",
    ...items.map(line),
    CLOSE,
  ].join("\n");
}

/** Whether a message's context is a selection block: asked about in the Ask window, not the main chat. */
export function isSelectionBlock(context: string | undefined | null): boolean {
  return !!context && context.split("\n", 1)[0] === OPEN;
}

/** The elements a context block lists; empty if it isn't one. */
export function parseContextBlock(block: string | undefined | null): YokeContext[] {
  if (!block) return [];
  const lines = block.split("\n");
  if (lines[0] !== OPEN && lines[0] !== OPEN_SENT) return [];
  const out: YokeContext[] = [];
  for (const l of lines) {
    if (!l.startsWith("{")) continue;
    try {
      out.push(JSON.parse(l) as YokeContext);
    } catch {
      /* a line that isn't one of ours */
    }
  }
  return out;
}

function clip(s: string, n = 48): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

/** A few words naming one element, for the tag on the message. */
export function describe(c: YokeContext): string {
  switch (c.kind) {
    case "bead":
      return `${c.id} ${clip(c.title)}`;
    case "epic":
      return `epic ${clip(c.title)}`;
    case "control":
      return clip(c.purpose);
    case "project":
      return `project ${c.name}`;
    case "agent":
      return `agent ${c.name}`;
    case "chat-message":
    case "region":
      return `“${clip(c.text, 36)}”`;
    case "status":
      return clip(c.problem);
    case "project-facts":
      return `${c.project} details`;
    case "view":
      return `${c.view} view`;
    default:
      return (c as { kind: string }).kind;
  }
}

// Most specific first: a card says more than the view it sits in.
const RANK: Record<string, number> = {
  bead: 0,
  epic: 1,
  "chat-message": 2,
  region: 2,
  control: 3,
  agent: 4,
  project: 5,
  status: 6,
  "project-facts": 7,
  view: 8,
};

/** "yoke-7k2.6 Scale the countdown… · epic Voice composer +3 more". */
export function selectionTag(items: YokeContext[], shown = 2): string {
  if (!items.length) return "nothing with a description";
  const sorted = [...items].sort((a, b) => (RANK[a.kind] ?? 9) - (RANK[b.kind] ?? 9));
  const head = sorted.slice(0, shown).map(describe).join(" · ");
  const rest = sorted.length - shown;
  return rest > 0 ? `${head} +${rest} more` : head;
}
