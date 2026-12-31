// A reply thread, laid over the right of the chat where a task's details go: the message it hangs
// from, what answers it, and the message box, which writes in the thread while it is open.
import { ArrowDown, Pin } from "lucide";
import { render, state } from "../app";
import { onReaderScroll, READER_MS, whenStill } from "../scrollStill";
import { button, h, mount } from "../dom";
import type { Project } from "../logic";
import { icon } from "./icons";
import { repliesLabel } from "../threadLogic";
import { closeThreadList, dropThread, markThreadRead, openThread, pinnedThreads, pinThread } from "../threadOpen";
import { channelName, currentChannel, hasChannels } from "./channelsPanel";
import { ThreadIcon } from "./icons";
import { SHOWN_MS, threadMessages, threadSecretLink, watchMentions } from "./chatView";
import { composer } from "./composer";
import { redrawListen } from "./listenButton";
import { sidePanel } from "./sidePanel";
import { drawFollow } from "./threadFollow";
import { threadName, type ThreadName } from "./threadName";

/** `known`: the messages of the last draw, by id; null before the first. `unseen`: those that came since below what the
 *  person has scrolled to, which `more` offers to go to. `callOff` drops a
 *  move to the end that waits for the person's scroll to be over. */
interface Drawn { callOff?: () => void; known: Set<string> | null; unseen: string[]; more: HTMLButtonElement; reading: (since?: number) => boolean; key: string; panel: HTMLElement; kicker: HTMLElement; name: ThreadName; list: HTMLElement; line: HTMLElement; box: HTMLElement; pin: HTMLElement; link: HTMLElement | null; beside: string }
let drawn: Drawn | null = null;
/** Within this of the end, the list follows what comes in. */
const NEAR_END_PX = 24;
/** A message counts as seen once this much of its top shows, or all of a shorter one. */
const SEEN_PX = 40;
/** Room left above a message the list is scrolled to. */
const ABOVE_PX = 8;

const idOf = (m: HTMLElement) => m.dataset.anchor ?? m.dataset.msg!;
const rows = (list: HTMLElement) => [...list.querySelectorAll<HTMLElement>("[data-msg]")];

/** Offer the new replies still below the view, and forget those seen, folded away or gone. */
function offerNew(d: Drawn) {
  if (d.unseen.length) {
    const end = d.list.getBoundingClientRect().bottom;
    const below = new Set(rows(d.list).filter((m) => {
      if (m.closest(".chat-fold:not([open])")) return false;
      const r = m.getBoundingClientRect();
      return r.top + Math.min(SEEN_PX, r.height) > end + 1;
    }).map(idOf));
    d.unseen = d.unseen.filter((id) => below.has(id));
  }
  const n = d.unseen.length;
  if (n) d.more.lastChild!.textContent = `${n} new ${n === 1 ? "reply" : "replies"}`;
  else if (document.activeElement === d.more) d.list.focus({ preventScroll: true });
  d.more.hidden = !n;
}

function goToNew(d: Drawn) {
  stay(d);
  const first = rows(d.list).find((m) => d.unseen.includes(idOf(m)));
  if (first) d.list.scrollBy({ top: first.getBoundingClientRect().top - d.list.getBoundingClientRect().top - ABOVE_PX, behavior: "instant" });
  offerNew(d);
}

function stay(d: Drawn) {
  d.callOff?.();
  d.callOff = undefined;
}

/** Go to the end once the list is still, for a person who is still about where it was (`end`). */
function follow(d: Drawn, end: number) {
  // One waiting already goes by where the end was before: this is the newer one.
  stay(d);
  d.callOff = whenStill(d.list, d.reading, () => {
    d.callOff = undefined;
    if (Math.abs(d.list.scrollTop - end) <= NEAR_END_PX) goTo(d);
    offerNew(d);
  });
}

/** Whether the person is scrolling `list` now, when a write to its position would stop their scroll,
 *  or has scrolled it after `since`. */
function scrollingOf(list: HTMLElement): (since?: number) => boolean {
  let inputAt = -Infinity;
  onReaderScroll(list, () => { inputAt = performance.now(); });
  return (since = performance.now() - READER_MS) => inputAt > since;
}

/** Keep a list at its end there as the message box under it grows and takes its room. */
function followBox(list: HTMLElement, reading: () => boolean) {
  if (typeof ResizeObserver === "undefined") return;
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
  // A list of only unread threads no longer has the one just read, and a message with no reply has no line.
  (line || root && document.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(`pin:${root}`)}"]`) || document.querySelector<HTMLElement>('.threads-picks [aria-pressed="true"]'))?.focus({ preventScroll: true });
}

function make(project: string, root: string, beside: string): Drawn {
  const line = h("div", { class: "thread-count" });
  const list = h("div", { class: "thread-list", role: "log", "aria-label": "Thread messages", tabindex: "0" });
  const reading = scrollingOf(list);
  followBox(list, reading);
  const box = h("div", { class: "thread-box-slot" });
  const more = button([icon(ArrowDown, 14), h("span", {})], () => goToNew(made), "thread-new-replies");
  more.hidden = true;
  const panel = sidePanel({ name: "thread", label: "Thread", kicker: " ", icon: ThreadIcon, title: "Thread", onClose: close }, list, h("div", { class: "thread-new-slot" }, more), box);
  panel.classList.add("thread-panel");
  const name = threadName(project, root);
  panel.querySelector(".side-panel-titles h3")!.replaceWith(name.el);
  const pin = button([icon(Pin, 14)], () => {
    pinThread(project, root, !pinnedThreads(project).includes(root));
    render();
  }, "thread-pin");
  // One name in both states, which `aria-pressed` tells apart.
  pin.setAttribute("aria-label", "Pin message");
  panel.querySelector(".side-panel-close")!.before(pin);
  // The box has had the key by now: an open @ menu or a recording took it for itself.
  panel.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || !(e.target as Element).closest(".composer-wrap .vc-text")) return;
    e.preventDefault();
    close();
  });
  const made: Drawn = { key: `${project}|${root}`, panel, name, kicker: panel.querySelector<HTMLElement>(".side-panel-kicker")!, list, line, box, pin, link: null, beside, known: null, unseen: [], more, reading };
  list.addEventListener("scroll", () => offerNew(made), { passive: true });
  return made;
}

/** The open thread of `p`, over its chat. `beside`: the side panel on screen, if any; another one
 *  opened since takes the thread's place. */
export function threadPanel(p: Project, beside: string): HTMLElement | null {
  const open = openThread(p.id);
  const messages = open && threadMessages(p, open.root);
  if (!open || !messages) {
    drawn = null;
    return null;
  }
  const key = `${p.id}|${open.root}`;
  if (drawn?.key !== key) drawn = make(p.id, open.root, beside);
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
  const { known } = d;
  const height = d.list.scrollHeight;
  const end = height - d.list.clientHeight;
  const atEnd = end - d.list.scrollTop <= NEAR_END_PX;
  d.kicker.textContent = channelName(p.id, currentChannel(p.id));
  d.name.show(p);
  d.line.textContent = sum?.count ? repliesLabel(sum.count) : "";
  d.line.hidden = !sum?.count;
  const pinned = pinnedThreads(p.id).includes(open.root);
  d.pin.setAttribute("aria-pressed", String(pinned));
  d.pin.title = pinned ? "Unpin message" : "Pin message, only for you";
  // Pinned messages are listed beside the channels.
  d.pin.hidden = !hasChannels(p.id);
  // Kept while it is there, so its "Link copied" and focus outlast a redraw.
  const link = threadSecretLink(p, open.root);
  if (!link || !d.link) {
    d.link?.remove();
    if (link) d.panel.querySelector(".side-panel-close")!.before(link);
    d.link = link;
  }
  drawFollow(d.panel, d.list, p, open.root);
  mount(d.list, [...top, d.line, ...rest]);
  // A progress note isn't counted as a reply, here or in the thread's own count.
  const now = rows(d.list).filter((m) => !m.classList.contains("progress"));
  if (known) d.unseen.push(...now.filter((m) => !known.has(idOf(m)) && !m.classList.contains("me")).map(idOf));
  d.known = new Set(now.map(idOf));
  mount(d.box, [composer(p, open.root)]);
  redrawListen(d.list);
  // Once the panel is on the page.
  queueMicrotask(() => watchMentions());
  if (sum && document.visibilityState === "visible") markThreadRead(p.id, open.root, sum.lastOther);
  const show = open.show;
  open.show = undefined;
  const focus = open.focus;
  open.focus = false;
  queueMicrotask(() => {
    // By height, not by rows: an answer takes the place of the line that waited for it. Short of the
    // end, a scroll may still be on its way there. One waiting for that keeps the end it was for.
    if (!show && known && (atEnd || !d.callOff) && d.list.scrollHeight > height) follow(d, end);
    if (show || !known) {
      stay(d);
      goTo(d, show);
    }
    if (!d.callOff || !atEnd) offerNew(d);
    if (focus) d.list.focus({ preventScroll: true });
  });
  return d.panel;
}

/** The person pressed Send in `project`'s open thread: it goes to its end, and follows it from there. */
export function threadToEnd(project: string) {
  const d = drawn;
  if (!d?.key.startsWith(`${project}|`)) return;
  goTo(d);
  const pressed = performance.now();
  // Words a refused send hands back are in the box again before `followBox` has seen it without them,
  // and Chromium moves a smooth scroll one last step on the next frame, after this has ended it.
  requestAnimationFrame(() => { if (!d.reading(pressed)) goTo(d); });
}

/** Scroll to the message `show`, or to the end. */
function goTo(d: Drawn, show?: string) {
  const el = show ? d.list.querySelector<HTMLElement>(`[data-msg="${CSS.escape(show)}"]`) : null;
  if (!el) {
    d.list.scrollTop = d.list.scrollHeight;
    return;
  }
  const fold = el.closest<HTMLDetailsElement>(".chat-fold");
  if (fold) fold.open = true;
  el.scrollIntoView({ block: "center" });
  el.classList.add("shown");
  setTimeout(() => el.classList.remove("shown"), SHOWN_MS);
}

/** Leaving the chat closes its thread and the list of threads; what was being written in it is kept. */
export function leaveThread() {
  if (state.mode.kind === "view") {
    dropThread();
    closeThreadList();
  }
  drawn = null;
}
