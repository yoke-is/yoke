// A reply thread, laid over the right of the chat where a task's details go: the message it hangs
// from, what answers it, and the message box, which writes in the thread while it is open.
import { render, state } from "../app";
import { onReaderScroll, READER_MS, whenStill } from "../scrollStill";
import { h, mount } from "../dom";
import type { Project } from "../logic";
import { repliesLabel } from "../threadLogic";
import { closeThreadListAlone, dropThread, markThreadRead, openThread, setThreadLeft, threadElsewhere } from "../threadOpen";
import { channelName, currentChannel } from "./channelsPanel";
import { ThreadIcon } from "./icons";
import { type Anchor, holdAnchor, SHOWN_MS, threadMessages, threadSecretLink, topVisible, watchMentions } from "./chatView";
import { composer } from "./composer";
import { redrawListen } from "./listenButton";
import { sidePanel } from "./sidePanel";

interface Drawn { key: string; panel: HTMLElement; kicker: HTMLElement; list: HTMLElement; line: HTMLElement; box: HTMLElement; link: HTMLElement | null; count: number; beside: string; left?: Left }
/** Where the list goes once it is on the page: its end, or where the reader was as another view took it
 *  off the page, which resets its scroll. Kept until it is there: the chat can be drawn and left again
 *  before that. */
interface Left { atEnd: boolean; top: number; anchor: Anchor | null }
let drawn: Drawn | null = null;
/** Within this of the end, the list follows what comes in. */
const NEAR_END_PX = 24;

const nearEnd = (list: HTMLElement) => list.scrollHeight - list.clientHeight - list.scrollTop <= NEAR_END_PX;

/** Keep a list at its end there as the message box under it grows and takes its room. */
function followBox(list: HTMLElement) {
  if (typeof ResizeObserver === "undefined") return;
  let inputAt = -Infinity;
  onReaderScroll(list, () => { inputAt = performance.now(); });
  const reading = () => performance.now() - inputAt < READER_MS;
  let was = 0;
  let waiting = false;
  const follow = () => {
    const now = list.clientHeight;
    const lost = was - now;
    // By a distance, as the chat moves (chatView.ts `holdAnchor`). Off the page, it has no height.
    if (now && lost > 0 && list.scrollHeight - list.scrollTop - was <= NEAR_END_PX) list.scrollBy({ top: lost, behavior: "instant" });
    was = now;
  };
  new ResizeObserver(() => {
    if (waiting) return;
    if (!reading()) return follow();
    // A write now would stop the reader's scroll.
    waiting = true;
    whenStill(list, reading, () => {
      waiting = false;
      follow();
    });
  }).observe(list);
}

function close() {
  const root = drawn?.key;
  dropThread();
  render();
  // Back to the line that opened it.
  const line = root && document.querySelector<HTMLElement>(`:is(.thread, .threads-list) [data-focus-key="${CSS.escape(`thread:${root}`)}"]`);
  // A list of only unread threads no longer has the one just read.
  (line || document.querySelector<HTMLElement>('.threads-picks [aria-pressed="true"]'))?.focus({ preventScroll: true });
}

function make(key: string, beside: string): Drawn {
  const line = h("div", { class: "thread-count" });
  const list = h("div", { class: "thread-list", role: "log", "aria-label": "Thread messages", tabindex: "0" });
  followBox(list);
  const box = h("div", { class: "thread-box-slot" });
  const panel = sidePanel({ name: "thread", label: "Thread", kicker: " ", icon: ThreadIcon, title: "Thread", onClose: close }, list, box);
  panel.classList.add("thread-panel");
  // The box has had the key by now: an open @ menu or a recording took it for itself.
  panel.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || !(e.target as Element).closest(".composer-wrap .vc-text")) return;
    e.preventDefault();
    close();
  });
  return { key, panel, kicker: panel.querySelector<HTMLElement>(".side-panel-kicker")!, list, line, box, link: null, count: -1, beside };
}

/** The open thread of `p`, over its chat. `beside`: the side panel on screen, if any; another one
 *  opened since takes the thread's place. */
export function threadPanel(p: Project, beside: string): HTMLElement | null {
  setThreadLeft(false);
  const open = openThread(p.id);
  const messages = open && threadMessages(p, open.root);
  if (!open || !messages) {
    // Another project's thread stays open while this chat is shown.
    if (!threadElsewhere(p.id)) drawn = null;
    return null;
  }
  const key = `${p.id}|${open.root}`;
  if (drawn?.key !== key) drawn = make(key, beside);
  const d = drawn;
  if (beside && beside !== d.beside) {
    drawn = null;
    dropThread();
    // The chat was drawn with its message box in the thread.
    queueMicrotask(render);
    return null;
  }
  d.beside = beside;
  const { top, replies, notes, sum } = messages;
  const rest = [...replies, ...notes];
  if (d.count < 0 || (rest.length > d.count && nearEnd(d.list))) d.left ??= { atEnd: true, top: 0, anchor: null };
  d.count = rest.length;
  d.kicker.textContent = channelName(p.id, currentChannel(p.id));
  d.line.textContent = sum?.count ? repliesLabel(sum.count) : "";
  d.line.hidden = !sum?.count;
  // Kept while it is there, so its "Link copied" and focus outlast a redraw.
  const link = threadSecretLink(p, open.root);
  if (!link || !d.link) {
    d.link?.remove();
    if (link) d.panel.querySelector(".side-panel-close")!.before(link);
    d.link = link;
  }
  mount(d.list, [...top, d.line, ...rest]);
  mount(d.box, [composer(p, open.root)]);
  redrawListen(d.list);
  // Once the panel is on the page.
  queueMicrotask(() => watchMentions());
  if (sum && document.visibilityState === "visible") markThreadRead(p.id, open.root, sum.lastOther);
  const show = open.show;
  open.show = undefined;
  if (show || d.left) queueMicrotask(() => {
    if (!d.list.isConnected) return;
    const left = d.left;
    d.left = undefined;
    const el = show ? d.list.querySelector<HTMLElement>(`[data-msg="${CSS.escape(show)}"]`) : null;
    if (!el) {
      if (left && !left.atEnd) {
        d.list.scrollTop = left.top;
        if (left.anchor) holdAnchor(d.list, left.anchor);
      } else if (left || show) d.list.scrollTop = d.list.scrollHeight;
      return;
    }
    const fold = el.closest<HTMLDetailsElement>(".chat-fold");
    if (fold) fold.open = true;
    el.scrollIntoView({ block: "center" });
    el.classList.add("shown");
    setTimeout(() => el.classList.remove("shown"), SHOWN_MS);
  });
  return d.panel;
}

/** The chat's thread stays open while another view is shown, and comes back where the reader left it.
 *  The list of threads stays behind it, and closes when no thread is open.
 *  Called before that view takes the thread off the page, and on each draw until it is back. */
export function leaveThread() {
  setThreadLeft(true);
  if (state.mode.kind === "view") closeThreadListAlone();
  noteThreadPlace();
}

/** Notes where the reader is in the thread, before a draw takes it off the page: for another project's
 *  chat before that is built, which takes the message box out of the thread and so changes its height. */
export function noteThreadPlace() {
  if (!drawn?.list.isConnected || drawn.left) return;
  const { list } = drawn;
  drawn.left = { atEnd: nearEnd(list), top: list.scrollTop, anchor: topVisible(list) };
}
