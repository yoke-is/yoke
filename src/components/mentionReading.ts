// A message that @-mentions the person counts as read once it has been on screen a moment, as
// Slack clears a mention when you read the channel, not only when you click its mark.

/** How long a mention's message stays on screen before it counts as read. */
export const READ_MS = 1000;
/** How much of the message (or of the chat, for a long one) must show: a line peeking in at the
 *  edge isn't reading it. */
export const READ_SHARE = 0.6;

export interface Watched {
  /** The mention's key, which stays the same when the chat draws its message again. */
  key: string;
  el: Element;
  /** Marks it read. */
  open: () => void;
}

/** When each mention on screen came into view, kept by key: the chat rebuilds every message on
 *  each draw, so the elements change while the person goes on reading. */
const since = new Map<string, number>();
let observer: IntersectionObserver | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let current: readonly Watched[] = [];
let reading: () => boolean = () => false;

/** Whether enough of the message shows to read: most of it, or, for one taller than the chat,
 *  most of the chat. */
function shown(e: IntersectionObserverEntry): boolean {
  if (e.intersectionRatio >= READ_SHARE) return true;
  const view = e.rootBounds?.height ?? 0;
  return view > 0 && e.intersectionRect.height >= READ_SHARE * view;
}

function check() {
  timer = null;
  const now = Date.now();
  if (!reading()) {
    // Yoke is in the back or the chat is hidden: it counts from when the person is back.
    for (const k of since.keys()) since.set(k, now);
    schedule();
    return;
  }
  for (const w of current) {
    const at = since.get(w.key);
    if (at === undefined || now - at < READ_MS) continue;
    since.delete(w.key);
    w.open();
  }
  schedule();
}

function schedule() {
  if (timer || !since.size) return;
  const first = Math.min(...since.values());
  timer = setTimeout(check, Math.max(0, first + READ_MS - Date.now()));
}

/** Watch `items`, the unopened mentions the chat just drew in `root` (its scroller), and open each
 *  one that stays on screen `READ_MS` while `isReading()` (Yoke in front with this chat open).
 *  Each draw calls this again with what it drew; an empty list stops watching. */
export function watchMentionsRead(root: Element | null, items: readonly Watched[], isReading: () => boolean) {
  observer?.disconnect();
  observer = null;
  current = items;
  reading = isReading;
  const keys = new Set(items.map((w) => w.key));
  for (const k of [...since.keys()]) if (!keys.has(k)) since.delete(k);
  if (!items.length || typeof IntersectionObserver === "undefined") {
    if (timer) clearTimeout(timer);
    timer = null;
    return;
  }
  const byEl = new Map(items.map((w) => [w.el, w.key]));
  observer = new IntersectionObserver((entries) => {
    const now = Date.now();
    for (const e of entries) {
      const key = byEl.get(e.target);
      if (key === undefined) continue;
      if (e.isIntersecting && shown(e)) {
        if (!since.has(key)) since.set(key, now);
      } else since.delete(key);
    }
    schedule();
  }, { root, threshold: [0, READ_SHARE, 1] });
  for (const w of items) observer.observe(w.el);
}
