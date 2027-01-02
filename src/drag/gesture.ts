// Drag on empty space (the arrow cursor) to draw a dotted box. On release,
// the viewer shows the image of that region. Its Chat button opens the popover. A
// press that moves no more than DRAG_PX is an ordinary click. A press in an
// element that holds text selects text, also beside its words (⌥ draws the box
// there), and one on something draggable (a board card, a pane edge: the grab
// hand) drags it. Text selection copies locally and offers
// an explicit Ask action. Esc or a click outside cancels. A person can turn the box off
// (capturePreference.ts); selecting text then works as before.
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
import { HOST_ONLY, hostOnlyIds, repeatsHostOnly } from "../imessageLogic";
import type { Project } from "../logic";
import { chat, savedThread } from "../chat";
import { openPopover, type Popover } from "./popover";
import { setAskAbout } from "./askAbout";
import { captureNote, dragCaptureOn } from "./capturePreference";
import { attachQuestionImage } from "./questionImage";
import { installTextSelection } from "./textSelection";
import { guestHere, isGuestIn, ownProjects, roleIn } from "../role";
import { contextBlock, intersects, isDrag, mayStartDrag, pick, pressOnText, rectOf, selectionFor, startsAsk, textUnder, type Point, type Rect } from "./selection";

/** Why neither a box nor selected words over something only the host sees can be asked about. */
const HOST_ONLY_REFUSED = "Only you see some of this, so it can't go in a message";

/** Why a drag draws no box with no project open: its picture's Chat, Help and support are a project's. */
const noProject = () => `${state.role === "fresh" ? "Start" : "Open"} a project first. Then drag over any part of Yoke to take a picture of it.`;

/** A paste stays open when the window goes to another project: its words are still the first one's. */
function othersPaste(el: Element | null, project: string | null): boolean {
  const paste = el?.closest<HTMLElement>(".paste-dialog[data-ask-project]");
  return !!paste && paste.dataset.askProject !== project;
}

/** In a mixed window, only panes showing the joined project can supply its context. */
function inAskScope(el: Element | null, project: string | null): boolean {
  if (othersPaste(el, project)) return false;
  return state.role !== "host" || !isGuestIn(project) || (state.mode.kind === "view" &&
    el?.closest<HTMLElement>("[data-ask-project]")?.dataset.askProject === project);
}

/** Whether every chat that can hold a message only the host sees has been read: a joined project's never does.
 *  By its saved copy, since a message sent before the first read is already in `chat.threads`. */
const chatsRead = (): boolean => ownProjects().every((p) => savedThread(p.id));
const NOT_READ = "Yoke hasn't read all your chats yet, so this can't go in a message";

/** Whether `text` repeats a message only the host sees, or could: many views draw a thread's words. */
const hostOnlyWords = (text: string): boolean => !chatsRead() || [...chat.threads.values()].some((events) => repeatsHostOnly(events, text));

/** What a click presses. Rows and cards that take one show the hand instead. */
const CLICKED = "button, a, label, summary, [role='button']";

/** A row of a thread, which `HOST_ONLY` marks when only the host sees it. */
const CHAT_ROW = ".msg[data-msg]";

/** Whether words selected in the window include some only the host sees. A chat row is marked when
 *  it is theirs alone, so words within one row that isn't are what anyone there can read. */
function selectsHostOnly(origin: Element | null, text: string): boolean {
  if (origin?.closest(`[${HOST_ONLY}]`)) return true;
  const selection = window.getSelection();
  if (origin && hostOnlyParts(origin).some((el) => selection?.containsNode(el, true))) return true;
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

/**
 * Visible text under the box, for a box that covers no described element. A text node
 * counts whole when any of its lines meets the box (the prompt is clipped to MAX_TEXT).
 * `scoped`: only what a joined project may be told. The picture shows the rest too.
 */
function visibleText(sel: Rect, max?: number, skip?: string, within: Element = topLayer(), scoped = true): string {
  const runs: { text: string; rects: Rect[] }[] = [];
  const walk = document.createTreeWalker(within, NodeFilter.SHOW_TEXT);
  // Each parent's visible box, or null when it is hidden or nowhere near the selection.
  const clips = new Map<Element, Rect | null>();
  const clipOf = (parent: Element): Rect | null => {
    if (clips.has(parent)) return clips.get(parent)!;
    const hidden = parent.closest(".yk-pop, .yk-copy, .yk-box, .rail, [hidden]") || getComputedStyle(parent).visibility === "hidden";
    const r = hidden ? null : visibleRect(parent);
    const c = r && intersects(r, sel) ? r : null;
    clips.set(parent, c);
    return c;
  };
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const parent = n.parentElement;
    if (!parent || (scoped && !inAskScope(parent, state.selected)) || !n.textContent?.trim() || (skip && parent.closest(skip))) continue;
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

/** What in `root` only the host sees: what is marked so, and each pill that cites a message of theirs. Words
 *  beside such a pill would go with its short label, not the id that keeps the message private. */
function hostOnlyParts(root: ParentNode): Element[] {
  const threads = [...chat.threads.values()].map(hostOnlyIds);
  const cited = [...root.querySelectorAll<HTMLElement>("[data-cites]")].filter((pill) => !chatsRead() || threads.some((ids) => ids.has(pill.dataset.cites!)));
  return [...root.querySelectorAll(`[${HOST_ONLY}]`), ...cited];
}

/** The whole words of each field the box covers, however few of them show. Only for checking a picture: what a person
 *  types is never described, so `visibleText` leaves it out. A password is drawn as dots, and isn't read. */
function fieldWords(sel: Rect): string {
  return [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input:not([type='password']), textarea, select")]
    .filter((field) => {
      const r = visibleRect(field);
      return r.right > r.left && r.bottom > r.top && intersects(r, sel) && getComputedStyle(field).visibility !== "hidden";
    })
    .map((field) => field instanceof HTMLSelectElement ? field.selectedOptions[0]?.text : field.value || field.placeholder)
    .join("\n");
}

/** Whether the box covers something only the host sees: its words or its picture would go in a
 *  message without what says they're private. The picture shows what is behind an open dialog too. */
function coversHostOnly(sel: Rect): boolean {
  const rows = hostOnlyParts(document).map(visibleRect);
  return rows.some((r) => r.right > r.left && r.bottom > r.top && intersects(r, sel)) || hostOnlyWords(visibleText(sel, Infinity, CHAT_ROW, document.body, false));
}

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
  const b = el.getBoundingClientRect();
  const r: Rect = { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
  for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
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
  /** The press that may become a drag. `still` with drag to capture off, when the drag does nothing: the
   *  element pressed, and whether the pointer has moved far enough to be a drag. */
  let start: (Point & { project: string; still?: { pressed: Element; moved: boolean } }) | null = null;
  let box: HTMLElement | null = null;
  let popover: Popover | null = null;
  let capture: Rect | null = null;
  /** Esc or a right-click ended a drag with the button still down: its release mustn't click. */
  let cancelled = false;
  /** The help icon's box while it draws: a press elsewhere or Esc takes it away and asks nothing. */
  let drawing: HTMLElement | null = null;
  /** A press that would start a box if a project were open, with drag to capture on. */
  let unopened: Point | null = null;

  installTextSelection((text, rect, origin) => {
    const project = selectedProject();
    if (!project) return "Open a project to ask about this";
    if (!inAskScope(origin, project.id)) return "Yoke can't tell if this is from the project, so it can't go in a message";
    if (!chatsRead()) return NOT_READ;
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

  setAskAbout((control, what) => {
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
    // What would be sent is checked too: a description can say more than shows. In its place goes the control's
    // name, never its textContent, which isn't only what shows.
    const sends = picked.length > 0 && !hostOnlyWords(picked.flatMap((c) => Object.values(c)).join("\n"));
    const block = contextBlock(sends ? picked : [{ kind: "region", text: what || "A control in the Yoke window" }], where());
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
    document.documentElement.classList.remove("yk-dragging", "yk-still");
    box?.remove();
    box = null;
  }

  function dismiss() {
    void popover?.close();
  }

  async function showSelection(p: Project, sel: Rect, outline: HTMLElement) {
    if (coversHostOnly(sel) || hostOnlyWords(fieldWords(sel))) return captureFailed(outline, HOST_ONLY_REFUSED);
    const items = collect(sel);
    // A description can say more than shows. One that repeats what only the host sees is left out, not refused:
    // the picture has none of it. A chat row is marked when it is theirs alone, as in `selectsHostOnly`.
    const told = items.filter((c) => c.kind === "chat-message" || !hostOnlyWords(Object.values(c).join("\n")));
    const picked = selectionFor(told, told.length ? "" : visibleText(sel));
    const location = where();
    const block = picked.length ? contextBlock(picked, location) : null;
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
    if (rect.right <= rect.left || rect.bottom <= rect.top) return captureFailed(outline, "Drag across an area, not along a line");
    capture = rect;
    try {
      const picture = await call<string>("selection_capture", { rect });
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
      openViewer({ name: "Selection", picture, extra: captureNote }, opener, {
        ...pngViewerActions(name, (shown) => ask(shown, "concierge"), block === null, () => void startSelectionVideo(call, rect, (text) => toast(text))),
        // Help is the Concierge's to answer: with none running, there is no one to ask.
        ...(conciergeUp(p, roleIn(p.id), state.status.get(p.id)) && { help: (shown: string) => ask(shown, "help") }),
        ...(report && { bug: (shown: string) => {
          if (stillHere()) report(p, { context: block ?? contextBlock([{ kind: "region", text: "A part of the window with no text" }], location), picture: shown });
        } }),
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
      unopened = null;
      capture = null;
      drawing?.remove();
      drawing = null;
      if (target?.closest(".image-scrim")) return;
      if (popover && !target?.closest(".yk-pop")) dismiss();
      const on = dragCaptureOn();
      const alt = e.altKey && on;
      const project = selectedProject();
      if (!mayStartDrag(e) || !target) return;
      if (!project) {
        const known = state.role === "fresh" || state.loaded;
        if (on && known && startsAsk(target, e.altKey, pressOnText(target, e.clientX, e.clientY, e.altKey))) unopened = { x: e.clientX, y: e.clientY };
        return;
      }
      if (othersPaste(target, project.id)) return;
      // xterm selects on its own surface, including cells with no DOM text node.
      if (target.closest(".term-host, .yk-copy") || pressOnText(target, e.clientX, e.clientY, alt)) return;
      if (!startsAsk(target, alt)) return;
      start = { x: e.clientX, y: e.clientY, project: project.id, ...(on ? {} : { still: { pressed: target, moved: false } }) };
    },
    true,
  );

  window.addEventListener(
    "pointermove",
    (e) => {
      if (!start) return;
      const at = { x: e.clientX, y: e.clientY };
      if (start.still) {
        start.still.moved ||= isDrag(start, at);
        if (start.still.moved) {
          // WebKit selects after this event, so clearing alone would leave what the last move passed.
          document.documentElement.classList.add("yk-still");
          window.getSelection()?.removeAllRanges();
        }
        return;
      }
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
      if (unopened && isDrag(unopened, { x: e.clientX, y: e.clientY })) toast(noProject());
      unopened = null;
      if (!start) return;
      if (start.still) {
        const { pressed, moved } = start.still;
        endDrag();
        // The browser clicks whatever holds both ends of the drag. From a dialog out of it, that is the
        // backdrop, whose click closes the dialog; on one button or row, it is what the person pressed.
        let both: Element | null = pressed;
        while (both && !(e.target instanceof Node && both.contains(e.target))) both = both.parentElement;
        if (moved && !(both && (both.closest(CLICKED) || getComputedStyle(both).cursor === "pointer"))) swallowClick();
        return;
      }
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
      if (p?.id === project) void (chatsRead() ? showSelection(p, sel, kept) : captureFailed(kept, NOT_READ));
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
  // A pressed image or link would start the browser's own drag instead. With drag to capture off, what
  // the app itself makes draggable, such as a Library item, still is.
  window.addEventListener("dragstart", (e) => {
    if (!start) return;
    if (start.still && e.target instanceof Element && e.target.closest("[draggable='true']")) endDrag();
    else e.preventDefault();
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
      if (start && !start.still) {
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
