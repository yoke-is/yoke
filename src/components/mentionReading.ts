// A message that @-mentions the person counts as read once it has been on screen a moment, as
// Slack clears a mention when you read the channel, not only when you click its mark.

/** How long a mention's message stays on screen before it counts as read. */
export const READ_MS = 1000;
/** How much of the message (or of the chat, for a long one) must show: a line peeking in at the
 *  edge isn't reading it. */
export const READ_SHARE = 0.6;
/** How often to look whether Yoke is in front again while a mention on screen waits: coming back
 *  with focus still inside a page frame in the window sends this window no focus event. */
export const REFOCUS_MS = 500;

export interface Watched {
  /** The mention's key, which stays the same when the chat draws its message again. */
  key: string;
  el: Element;
  /** What it scrolls in, when that isn't the chat. */
  root?: Element;
  /** Marks it read. */
  open: () => void;
}

/** The mentions on screen now, and since when each has been read: by key, since the chat rebuilds
 *  every message on each draw while the person goes on reading. A clock runs only while Yoke is
 *  in front with the chat open, so none runs while they are away. */
const onScreen = new Set<string>();
const since = new Map<string, number>();
let observers: IntersectionObserver[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let look: ReturnType<typeof setTimeout> | null = null;
let current: readonly Watched[] = [];
let reading: () => boolean = () => false;
let listening = false;

/** Whether enough of the message shows to read: most of it, or, for one taller than the chat,
 *  most of the chat. */
function shown(e: IntersectionObserverEntry): boolean {
  if (e.intersectionRatio >= READ_SHARE) return true;
  const view = e.rootBounds?.height ?? 0;
  return view > 0 && e.intersectionRect.height >= READ_SHARE * view;
}

/** Start the clock of each mention on screen that hasn't one, when the person can read it. */
function wake() {
  if (!reading()) return lookForReturn();
  const now = Date.now();
  for (const k of onScreen) if (!since.has(k)) since.set(k, now);
  schedule();
}

function stop() {
  since.clear();
  if (timer) clearTimeout(timer);
  timer = null;
  if (look) clearTimeout(look);
  look = null;
  if (onScreen.size && !reading()) lookForReturn();
}

/** Wake again in a moment, while a mention on screen waits for the person to be back. */
function lookForReturn() {
  if (look || !onScreen.size) return;
  look = setTimeout(() => {
    look = null;
    wake();
  }, REFOCUS_MS);
}

function check() {
  timer = null;
  // Away, or the chat hidden: it counts again from when the person is back (`wake`).
  if (!reading()) return stop();
  const now = Date.now();
  // Opening one draws the chat again, which can call `watchMentionsRead` meanwhile.
  for (const w of [...current]) {
    const at = since.get(w.key);
    if (at === undefined || now - at < READ_MS) continue;
    since.delete(w.key);
    onScreen.delete(w.key);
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
  for (const o of observers) o.disconnect();
  observers = [];
  current = items;
  reading = isReading;
  const keys = new Set(items.map((w) => w.key));
  for (const k of [...onScreen]) if (!keys.has(k)) onScreen.delete(k);
  for (const k of [...since.keys()]) if (!keys.has(k)) since.delete(k);
  if (!items.length || typeof IntersectionObserver === "undefined") return stop();
  if (!listening && typeof window !== "undefined") {
    listening = true;
    window.addEventListener("focus", wake);
    // Time away, however short, isn't reading. Focus moving into a frame inside the window blurs it
    // too, with no focus to follow, so the clocks start again once the blur has settled.
    window.addEventListener("blur", () => {
      stop();
      setTimeout(wake, 0);
    });
    document.addEventListener("visibilitychange", wake);
  }
  const byEl = new Map(items.map((w) => [w.el, w.key]));
  const seen: IntersectionObserverCallback = (entries) => {
    for (const e of entries) {
      const key = byEl.get(e.target);
      if (key === undefined) continue;
      if (e.isIntersecting && shown(e)) onScreen.add(key);
      else {
        onScreen.delete(key);
        since.delete(key);
      }
    }
    wake();
  };
  for (const within of new Set(items.map((w) => w.root ?? root))) {
    const observer = new IntersectionObserver(seen, { root: within, threshold: [0, READ_SHARE, 1] });
    for (const w of items) if ((w.root ?? root) === within) observer.observe(w.el);
    observers.push(observer);
  }
}
