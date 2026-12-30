// Drag on empty space (the arrow cursor) to draw a dotted box. On release,
// the viewer shows the image of that region. Its Chat button opens the popover. A
// press that moves no more than DRAG_PX is an ordinary click. A press in an
// element that holds text selects text, also beside its words (⌥ draws the box
// there), and one on something draggable (a board card, a pane edge: the grab
// hand) drags it. Text selection copies locally and offers
// an explicit Ask action. Esc or a click outside cancels.
import "./drag.css";
import { call, selectedProject, state } from "../app";
import { openViewer } from "../components/attachmentViewer";
import { pngViewerActions } from "../components/pngViewerActions";
import { startSelectionVideo } from "../components/selectionVideo";
import { toast } from "../components/toast";
import { CONTEXT_ATTR, readContext, type YokeContext } from "../context";
import { topLayer } from "../components/modal";
import { h } from "../dom";
import { bugReport, conciergeUp } from "../help";
import { HOST_ONLY, repeatsHostOnly } from "../imessageLogic";
import type { Project } from "../logic";
import { chat } from "../chat";
import { openPopover, type Popover } from "./popover";
import { setAskAbout } from "./askAbout";
import { attachQuestionImage } from "./questionImage";
import { chatChannel, selectionSender } from "./sendToAgent";
import { GENERAL } from "../channelsLogic";
import { installTextSelection } from "./textSelection";
import { guestHere, isGuestIn, roleIn } from "../role";
import { contextBlock, intersects, isDrag, mayStartDrag, pick, pressOnText, rectOf, selectionFor, sentBlock, startsAsk, textUnder, type Point, type Rect } from "./selection";

/** Why neither a box nor selected words over something only the host sees can be asked about. */
const HOST_ONLY_REFUSED = "Only you see some of this, so it can't go in a message";

/** In a mixed window, only panes showing the joined project can supply its context. */
function inAskScope(el: Element | null, project: string | null): boolean {
  // A paste stays open when the window goes to another project: its words are still the first one's.
  const paste = el?.closest<HTMLElement>(".paste-dialog[data-ask-project]");
  if (paste && paste.dataset.askProject !== project) return false;
  return state.role !== "host" || !isGuestIn(project) || (state.mode.kind === "view" &&
    el?.closest<HTMLElement>("[data-ask-project]")?.dataset.askProject === project);
}

/** Whether `text` repeats a message only the host sees: many views draw a thread's words. */
const hostOnlyWords = (text: string): boolean => [...chat.threads.values()].some((events) => repeatsHostOnly(events, text));

/** A row of a thread, which `HOST_ONLY` marks when only the host sees it. */
const CHAT_ROW = ".msg[data-msg]";

/** Whether words selected in the window include some only the host sees. A chat row is marked when
 *  it is theirs alone, so words within one row that isn't are what anyone there can read. */
function selectsHostOnly(origin: Element | null, text: string): boolean {
  if (origin?.closest(`[${HOST_ONLY}]`)) return true;
  const selection = window.getSelection();
  if ([...(origin?.querySelectorAll(`[${HOST_ONLY}]`) ?? [])].some((el) => selection?.containsNode(el, true))) return true;
  return !origin?.closest(CHAT_ROW) && hostOnlyWords(text);
}

/** What the box covers, read from the stamped elements (clipped to what's scrolled into view). Under
 *  an open dialog the rest of the window is out of reach, so only what the dialog shows counts. */
export function collect(sel: Rect): YokeContext[] {
  const candidates: { rect: Rect; ctx: YokeContext }[] = [];
  for (const el of topLayer().querySelectorAll(`[${CONTEXT_ATTR}]`)) {
    if (el.closest(".yk-pop, .yk-copy") || !inAskScope(el, state.selected)) continue;
    const ctx = readContext(el);
    if (!ctx || (ctx.kind === "project" && ctx.id !== state.selected && guestHere())) continue;
    candidates.push({ rect: visibleRect(el), ctx });
  }
  return pick(candidates, sel);
}

/** Whether `el` is painted at all: not in a closed menu or fold. Where the browser can't say, it is. */
const painted = (el: Element) => getComputedStyle(el).visibility !== "hidden" && (el.checkVisibility?.({ opacityProperty: true }) ?? true);

/** Whether a dialog on top hides all of `el` (at `r`) that is in the box: what shows around it isn't. */
function coverIn(sel: Rect): (el: Element, r: Rect) => boolean {
  const front = [...document.querySelectorAll('[aria-modal="true"], dialog[open]')].at(-1);
  const over = front && visibleRect(front);
  return (el, r) => !!over && !front.contains(el) && Math.max(r.left, sel.left) >= over.left && Math.min(r.right, sel.right) <= over.right &&
    Math.max(r.top, sel.top) >= over.top && Math.min(r.bottom, sel.bottom) <= over.bottom;
}

/**
 * Visible text under the box, for a box that covers no described element. A text node
 * counts whole when any of its lines meets the box (the prompt is clipped to MAX_TEXT).
 * Given `within`, it reads all of that, also what a dialog on top hides.
 */
function visibleText(sel: Rect, max?: number, skip?: string, within?: Element): string {
  const runs: { text: string; rects: Rect[] }[] = [];
  const walk = document.createTreeWalker(within ?? topLayer(), NodeFilter.SHOW_TEXT);
  const covered = within ? () => false : coverIn(sel);
  // Each parent's visible box, or null when it is hidden, covered or nowhere near the selection.
  const clips = new Map<Element, Rect | null>();
  const clipOf = (parent: Element): Rect | null => {
    if (clips.has(parent)) return clips.get(parent)!;
    const hidden = parent.closest(".yk-pop, .yk-copy, .yk-box, .rail, [hidden]") || !painted(parent);
    const r = hidden ? null : visibleRect(parent);
    const c = r && intersects(r, sel) && !covered(parent, r) ? r : null;
    clips.set(parent, c);
    return c;
  };
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const parent = n.parentElement;
    if (!parent || !inAskScope(parent, state.selected) || !n.textContent?.trim() || (skip && parent.closest(skip))) continue;
    const c = clipOf(parent);
    if (!c) continue;
    const range = document.createRange();
    range.selectNodeContents(n);
    const rects = [...range.getClientRects()].map((b) => ({ left: Math.max(b.left, c.left), top: Math.max(b.top, c.top), right: Math.min(b.right, c.right), bottom: Math.min(b.bottom, c.bottom) }));
    // The whole address of a link that draws it in short.
    runs.push({ text: (parent.querySelector(":scope > .link-unseen") ? parent : n).textContent!, rects });
  }
  return textUnder(runs, sel, max);
}

/** What draws only Yoke's own words, or a task's as everyone in the project reads it: no message, and no
 *  channel's name. A card's `.why` can quote a comment, which only the host sees. */
const PLAIN = "nav.side, .app-bar, .build-bar, .board .card > :not(.why), .inbox-section > h2";
/** Same, of what a described element says of itself in the block sent. */
const PLAIN_KINDS = new Set(["bead", "epic", "project", "project-facts", "view"]);
/** What can show words that aren't in a text node. */
const PICTURED = "img, canvas, video, iframe, object, embed, input, textarea, select, .canvas-host";

/** What the picture of `sel` and its description say, each as `showsMessage` marks it: "#" and the
 *  channel on screen for a message on its way there, "" for anything not known to be plain or to be one
 *  message, so that a view nobody thought of is refused. Empty when it is all plain. */
export function saidUnder(sel: Rect, project: string): string[] {
  const covered = coverIn(sel);
  const said = new Set<string>();
  const add = (el: Element) => {
    const marked = el.closest<HTMLElement>("[data-said-channel]");
    if (marked) return said.add(marked.dataset.saidChannel!);
    const { msg, for: under, thread } = el.closest<HTMLElement>("[data-msg], .working[data-for], .thread-bar[data-thread]")?.dataset ?? {};
    const key = msg ?? under ?? thread;
    if (key) said.add(`${project} ${key}`);
    else if (el.closest(".msg.pending")) said.add(`#${chatChannel(project) || GENERAL}`);
    else if (!el.closest(PLAIN)) said.add("");
  };
  const shows = (r: Rect) => r.right > r.left && r.bottom > r.top && intersects(r, sel);
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const el = n instanceof Element ? n : n.parentElement!;
    if (n === el) {
      const kind = readContext(el)?.kind;
      // It is described in the block even where a dialog covers it.
      if (kind && !PLAIN_KINDS.has(kind) && shows(visibleRect(el))) add(el);
      if (el.matches(PICTURED) && shows(visibleRect(el)) && !covered(el, visibleRect(el)) && painted(el)) add(el);
    } else if (n.textContent?.trim()) {
      range.selectNodeContents(n);
      if ([...range.getClientRects()].some((r) => shows(r) && shows(clipped(r, el))) && !covered(el, visibleRect(el)) && painted(el)) add(el);
    }
  }
  return [...said];
}

/** Whether the box covers something only the host sees: its words or its picture would go in a
 *  message without what says they're private. The picture shows what is behind an open dialog too. */
function coversHostOnly(sel: Rect): boolean {
  const rows = [...document.querySelectorAll(`[${HOST_ONLY}]`)].map(visibleRect);
  return rows.some((r) => r.right > r.left && r.bottom > r.top && intersects(r, sel)) || hostOnlyWords(visibleText(sel, Infinity, CHAT_ROW, document.body));
}

const HOST_ONLY_REFUSED = "Only you see some of this, so it can't go in a message";

/** Say why nothing came of the box, where the person drew it, then clear it. */
function captureFailed(box: HTMLElement, why = "Couldn't capture the selection") {
  box.classList.add("capture-failed");
  box.removeAttribute("aria-hidden");
  const note = h("span", { class: "yk-box-note", role: "status" });
  box.append(note);
  topLayer().append(box);
  // A live region is read out when its text changes, not when it arrives with it.
  setTimeout(() => (note.textContent = why), 0);
  setTimeout(() => box.remove(), 1600);
}

function visibleRect(el: Element): Rect {
  return clipped(el.getBoundingClientRect(), el.parentElement);
}

/** The part of `b` that `inside` and what holds it scroll into view. */
function clipped(b: Rect, inside: Element | null): Rect {
  const r: Rect = { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
  for (let a = inside; a && a !== document.body; a = a.parentElement) {
    const s = getComputedStyle(a);
    if (s.overflowX === "visible" && s.overflowY === "visible") continue;
    const c = a.getBoundingClientRect();
    r.left = Math.max(r.left, c.left);
    r.top = Math.max(r.top, c.top);
    r.right = Math.min(r.right, c.right);
    r.bottom = Math.min(r.bottom, c.bottom);
  }
  return r;
}

function where(): string {
  const p = selectedProject();
  const screen = state.mode.kind === "settings" ? "Settings" : state.mode.kind === "add" ? "the Add project form" : `${state.view} view`;
  return p ? `Project “${p.name}”, ${screen}` : screen;
}

/** How long the help icon's box takes to draw around its control before the Ask window opens. */
export const HELP_BOX_MS = 500;
/** Room left around the control, as a person drawing the box by hand would leave. */
const HELP_PAD = 6;

export function installDragToChat(): void {
  let start: (Point & { project: string }) | null = null;
  let box: HTMLElement | null = null;
  let popover: Popover | null = null;
  let capture: Rect | null = null;
  /** Esc or a right-click ended a drag with the button still down: its release mustn't click. */
  let cancelled = false;
  /** The help icon's box while it draws: a press elsewhere or Esc takes it away and asks nothing. */
  let drawing: HTMLElement | null = null;

  installTextSelection((text, rect, origin) => {
    const project = selectedProject();
    if (!project) return "Open a project to ask about this";
    if (!inAskScope(origin, project.id)) return "Yoke can't tell if this is from the project, so it can't go in a message";
    if (selectsHostOnly(origin, text)) return HOST_ONLY_REFUSED;
    const block = contextBlock([{ kind: "region", text }], where());
    return () => {
      if (selectedProject()?.id !== project.id || !inAskScope(origin, project.id)) return;
      dismiss();
      const pop = openPopover(project, rect, block, () => {
        if (popover === pop) popover = null;
      });
      popover = pop;
    };
  }, (text, origin) => {
    const project = selectedProject();
    // Words from one message of the project's thread, not from the composer or a board.
    const message = origin?.closest<HTMLElement>(".msg[data-msg]")?.dataset.msg;
    if (!project || state.view !== "chat" || !message || selectsHostOnly(origin, text)) return null;
    // Loaded when used: the composer brings the whole chat with it.
    return () => {
      void import("../components/composer").then(({ replyQuoting }) => {
        if (selectedProject()?.id === project.id && state.view === "chat") replyQuoting(project, text, message);
      }, (e) => console.warn("quote reply: the composer didn't load", e));
    };
  });

  setAskAbout((control) => {
    const project = selectedProject();
    if (!project || !control.isConnected || !inAskScope(control, project.id)) return false;
    // Pressed again (Enter, Space) while its box draws: the one Ask window is already on its way.
    if (drawing) return true;
    dismiss();
    const b = visibleRect(control);
    const sel: Rect = {
      left: Math.max(0, b.left - HELP_PAD),
      top: Math.max(0, b.top - HELP_PAD),
      right: Math.min(window.innerWidth, b.right + HELP_PAD),
      bottom: Math.min(window.innerHeight, b.bottom + HELP_PAD),
    };
    if (sel.right <= sel.left || sel.bottom <= sel.top) return false;
    // Read now: what the control says when the person pressed, not after the box is drawn.
    const hidden = coversHostOnly(sel);
    const items = hidden ? [] : collect(sel);
    const picked = selectionFor(items, hidden || items.length ? "" : visibleText(sel));
    const block = contextBlock(picked.length ? picked : [{ kind: "region", text: (hidden && (control.closest(`[${HOST_ONLY}]`) || hostOnlyWords(control.textContent ?? "")) ? "" : control.textContent?.replace(/\s+/g, " ").trim()) || "A control in the Yoke window" }], where());
    const { view, mode } = state;
    const outline = h("div", { class: "yk-box yk-box-help", "aria-hidden": "true" });
    outline.style.left = `${sel.left}px`;
    outline.style.top = `${sel.top}px`;
    outline.style.width = `${sel.right - sel.left}px`;
    outline.style.height = `${sel.bottom - sel.top}px`;
    outline.style.setProperty("--yk-help-ms", `${HELP_BOX_MS}ms`);
    topLayer().append(outline);
    drawing = outline;
    window.setTimeout(() => {
      if (drawing === outline) drawing = null;
      // Moved on while the box drew: ask nothing.
      if (selectedProject()?.id !== project.id || state.view !== view || state.mode.kind !== mode.kind || !outline.isConnected) {
        outline.remove();
        return;
      }
      const pop = openPopover(project, sel, block, () => {
        outline.remove();
        if (popover === pop) popover = null;
      });
      popover = pop;
    }, HELP_BOX_MS);
    return true;
  });

  const drawn = (r: Rect) => {
    box!.style.left = `${r.left}px`;
    box!.style.top = `${r.top}px`;
    box!.style.width = `${r.right - r.left}px`;
    box!.style.height = `${r.bottom - r.top}px`;
  };

  function endDrag() {
    start = null;
    document.documentElement.classList.remove("yk-dragging");
    box?.remove();
    box = null;
  }

  function dismiss() {
    void popover?.close();
  }

  async function showSelection(p: Project, sel: Rect, outline: HTMLElement) {
    if (coversHostOnly(sel)) return captureFailed(outline, HOST_ONLY_REFUSED);
    const items = collect(sel);
    const picked = selectionFor(items, items.length ? "" : visibleText(sel));
    const location = where();
    const block = picked.length ? contextBlock(picked, location) : null;
    // Now: the chat can show another channel by the time the picture is taken.
    const here = chatChannel(p.id);
    const said = saidUnder(sel, p.id);
    const { view, mode } = state;
    const guest = isGuestIn(p.id);
    const stillHere = () => state.selected === p.id && state.view === view && state.mode.kind === mode.kind && isGuestIn(p.id) === guest;
    const active = document.activeElement;
    const opener = active instanceof HTMLElement ? active : null;
    const rect = {
      left: Math.max(0, Math.floor(sel.left)),
      top: Math.max(0, Math.floor(sel.top)),
      right: Math.min(window.innerWidth, Math.ceil(sel.right)),
      bottom: Math.min(window.innerHeight, Math.ceil(sel.bottom)),
    };
    if (rect.right <= rect.left || rect.bottom <= rect.top) return;
    capture = rect;
    try {
      const picture = await call<string>("selection_capture", { rect });
      if (capture !== rect || !stillHere()) return;
      // Read again: what came in while the picture was taken may be in it.
      if (coversHostOnly(sel)) return captureFailed(outline, HOST_ONLY_REFUSED);
      const send = await selectionSender(p, "Yoke selection.png", sentBlock(picked, location), [...said, ...saidUnder(sel, p.id)], here);
      if (capture !== rect || !stillHere()) return;
      const name = "Yoke selection.png";
      const imageOnly = () => contextBlock([{ kind: "region", text: "Sketch on the selected image" }], location);
      const ask = (shown: string, asks: "concierge" | "help") => {
        const current = selectedProject();
        if (!current || !stillHere()) return;
        const attachment = shown === picture ? undefined : (text: string) => attachQuestionImage(current, text, name, shown);
        if (block === null && !attachment) return;
        if (rect.left < window.innerWidth && rect.top < window.innerHeight) topLayer().append(outline);
        const context = block ?? imageOnly();
        const pop = openPopover(current, rect, context, () => {
          outline.remove();
          if (popover === pop) popover = null;
        }, attachment, "selection", asks);
        popover = pop;
      };
      const report = bugReport();
      openViewer({ name: "Selection", picture }, opener, {
        ...pngViewerActions(name, (shown) => ask(shown, "concierge"), block === null, () => void startSelectionVideo(call, rect, (text) => toast(text))),
        // Help is the Concierge's to answer: with none running, there is no one to ask.
        ...(conciergeUp(p, roleIn(p.id), state.status.get(p.id)) && { help: (shown: string) => ask(shown, "help") }),
        ...(report && { bug: (shown: string) => {
          if (stillHere()) report(p, { context: block ?? contextBlock([{ kind: "region", text: "A part of the window with no text" }], location), picture: shown });
        } }),
        send,
      });
    } catch {
      if (capture === rect && stillHere()) captureFailed(outline);
    } finally {
      if (capture === rect) capture = null;
    }
  }

  // The click a drag ends in would land on whatever is under the pointer: swallow it.
  function swallowClick() {
    const stop = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("click", stop, { capture: true, once: true });
    setTimeout(() => window.removeEventListener("click", stop, true), 0);
  }

  window.addEventListener(
    "pointerdown",
    (e) => {
      const target = e.target instanceof Element ? e.target : null;
      // A new press: a cancelled drag's release, if it never came here, is gone.
      cancelled = false;
      capture = null;
      drawing?.remove();
      drawing = null;
      if (target?.closest(".image-scrim")) return;
      if (popover && !target?.closest(".yk-pop")) dismiss();
      const project = selectedProject();
      if (!mayStartDrag(e) || !target || !project || !inAskScope(target, project.id)) return;
      // xterm selects on its own surface, including cells with no DOM text node.
      if (target.closest(".term-host, .yk-copy") || pressOnText(target, e.clientX, e.clientY, e.altKey)) return;
      if (!startsAsk(target, e.altKey)) return;
      start = { x: e.clientX, y: e.clientY, project: project.id };
    },
    true,
  );

  window.addEventListener(
    "pointermove",
    (e) => {
      if (!start) return;
      const at = { x: e.clientX, y: e.clientY };
      if (!box) {
        if (!isDrag(start, at)) return;
        box = h("div", { class: "yk-box", "aria-hidden": "true" });
        topLayer().append(box);
        document.documentElement.classList.add("yk-dragging");
      }
      window.getSelection()?.removeAllRanges();
      drawn(rectOf(start, at));
    },
    true,
  );

  window.addEventListener(
    "pointerup",
    (e) => {
      if (cancelled) {
        cancelled = false;
        swallowClick();
        return;
      }
      if (!start) return;
      if (!box) {
        start = null;
        return;
      }
      const sel = rectOf(start, { x: e.clientX, y: e.clientY });
      const project = start.project;
      const kept = box;
      drawn(sel);
      endDrag();
      swallowClick();
      const p = selectedProject();
      if (p?.id === project) void showSelection(p, sel, kept);
    },
    true,
  );

  // A right-click during the drag. WebKit's context menu takes the release, so no pointerup ends it; a
  // release that does come does nothing, as after Esc.
  window.addEventListener(
    "contextmenu",
    () => {
      if (!start) return;
      endDrag();
      cancelled = true;
    },
    true,
  );

  window.addEventListener(
    "pointercancel",
    () => {
      cancelled = false;
      endDrag();
    },
    true,
  );
  // A pressed image or link would start the browser's own drag instead.
  window.addEventListener("dragstart", (e) => {
    if (start) e.preventDefault();
  }, true);
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape") return;
      if (drawing) {
        e.preventDefault();
        drawing.remove();
        drawing = null;
        return;
      }
      // From the press on, before a box shows as well as after: the release then does nothing.
      if (start) {
        e.preventDefault();
        endDrag();
        cancelled = true;
      } else if (capture) {
        e.preventDefault();
        capture = null;
      } else if (popover) {
        e.preventDefault();
        dismiss();
      }
    },
    true,
  );
}
