// A card on a person's name or picture in chat, while the pointer rests there or the keyboard is on
// the name: a larger picture, their name and Message. A press still opens their side panel
// (personPanel.ts).
//
// One listener serves every name, so a message kept across redraws needs nothing of its own.

import { state } from "../app";
import { h } from "../dom";
import { initials } from "../memberAvatarsLogic";
import { overlaps, placeCard, type Box } from "../personCardLogic";
import { memberAvatar, photoAt } from "../photos";
import { pointer } from "../pointerMoved";
import { ownPhoto } from "../profile";
import { ownRing } from "../ownRing";
import { ringFor } from "../ringLogic";
import { factsIn, isViewer, messageButton, named } from "./personPanel";
import { messageTarget, personOf } from "./personPill";

/** How long the pointer rests on a name before its card opens, and how long it may be on the way
 *  from the name to the card. */
export const CARD_OPEN_MS = 350;
export const CARD_LEAVE_MS = 250;

const PILL = ":is(.person-pill, .person-mention)[data-person-role]";
/** The picture beside a name on a message. */
const FACE = ".who > .member-avatar";
/** Where words are written, and the names and emoji offered above it: the card never covers these. */
const WRITING = ".composer-wrap, .dm-compose, .vc, .mentions, .emoji-suggestions, .emoji-picker";
/** The actions on the name's own message, and one of any message's menus while it is open. */
const TOOLS = ".who > :is(.who-tools, .copy, .msg-menu)";
const OPEN_MENU = ":is(.msg-menu, .reaction-add)[open]";
const FIELD = "input, textarea, [contenteditable=''], [contenteditable='true']";

/** Which of a person's names in the page one is: the same message can be in the chat and in the thread
 *  panel, and can name them more than once. */
interface Place { msg: string; thread: boolean; nth: number }

interface Shown {
  pill: HTMLElement;
  /** What the card is beside: the name, or the picture the pointer is on. */
  beside: HTMLElement;
  /** Where the name is, to find its copy when its message is drawn again. */
  place: Place;
  /** Opened by the keyboard, so only the keyboard's leaving closes it. */
  keys: boolean;
  el: HTMLElement;
  /** What it was last filled with, and where the name was then. */
  says: string;
  at: Box;
  /** It covers the message's own actions, with nowhere else free. */
  overTools: boolean;
}

let shown: Shown | null = null;
/** Watches what the card keeps clear of, while one is up: it grows by more than typing. */
let growing: ResizeObserver | null = null;
let opening: { pill: HTMLElement; keys: boolean; timer: ReturnType<typeof setTimeout> } | null = null;
let leaving: ReturnType<typeof setTimeout> | null = null;
/** A name has come under a still pointer: its card waits for the pointer to move. */
let cameUnder = false;
/** The person whose card was just sent away: it stays away until the pointer or focus has been elsewhere. */
let quiet: string | null = null;
/** The name the focus is on, and where. It may be one a redraw has since taken off the page, which the page
 *  no longer says had it. */
let focusedName: Pick<Shown, "pill" | "place"> | null = null;

const keyOf = (pill: HTMLElement) => {
  const of = personOf(pill);
  return of ? `${of.p.id}|${of.who.role}|${of.who.id ?? ""}` : null;
};

/** On another person's name: the one sent away may open again. */
function elsewhere(pill: HTMLElement) {
  if (keyOf(pill) !== quiet) quiet = null;
}

/** The name `target` belongs to, or whose picture it is. */
function nameAt(target: EventTarget | null): { pill: HTMLElement; beside: HTMLElement } | null {
  if (!(target instanceof Element)) return null;
  const pill = target.closest<HTMLElement>(PILL);
  if (pill) return { pill, beside: pill };
  const face = target.closest<HTMLElement>(FACE);
  const next = face?.nextElementSibling;
  return face && next instanceof HTMLElement && next.matches(PILL) ? { pill: next, beside: face } : null;
}

const boxOf = (el: Element): Box => {
  const { left, top, right, bottom } = el.getBoundingClientRect();
  return { left, top, right, bottom };
};
const moved = (a: Box, b: Box) => Math.abs(a.left - b.left) > 2 || Math.abs(a.top - b.top) > 2;

function keepClear(tools: Box[]): Box[] {
  const field = document.activeElement?.matches(FIELD) ? [document.activeElement] : [];
  return [...tools, ...[...document.querySelectorAll(WRITING), ...field].map(boxOf)].filter((b) => b.right > b.left && b.bottom > b.top);
}

/** Whether the pointer or the keyboard is on the card itself. */
const inUse = (s: Shown) => s.el.dataset.over === "true" || s.el.contains(document.activeElement);

function stop(timer: ReturnType<typeof setTimeout> | null) {
  if (timer !== null) clearTimeout(timer);
}

function dontOpen() {
  stop(opening?.timer ?? null);
  opening = null;
}

function dontLeave() {
  stop(leaving);
  leaving = null;
}

function close(hush = false) {
  dontOpen();
  away(hush);
}

/** Take the card away, and leave one that is about to open for another name to do so. */
function away(hush = false) {
  dontLeave();
  if (!shown) return;
  const { pill, el } = shown;
  const focused = el.contains(document.activeElement);
  // Handing focus back to the name must not open its card again.
  if (hush || focused) quiet = keyOf(pill);
  shown = null;
  growing?.disconnect();
  growing = null;
  if (focused && pill.isConnected) pill.focus();
  el.remove();
}

/** Fill the card with what is known of the person now. False once their name stands for no one. */
function fill(s: Shown): boolean {
  const of = personOf(s.pill);
  if (!of) return false;
  // The project as it is now: a kept message holds the one it was drawn with.
  const p = state.projects.find((x) => x.id === of.p.id) ?? of.p;
  const who = named(p, of.who);
  const facts = factsIn(p, who);
  const self = isViewer(p, who);
  const photo = self ? ownPhoto() : photoAt(facts.photo);
  const ring = self ? ownRing() : ringFor(facts);
  const says = JSON.stringify([facts.name, photo, ring, facts.note, messageTarget(p, who, facts.note)]);
  if (says === s.says) return true;
  const focused = s.el.contains(document.activeElement);
  s.says = says;
  s.el.setAttribute("aria-label", `About ${facts.name}`);
  const message = messageButton(p, who, facts);
  // After its own press has opened the conversation.
  message?.addEventListener("click", () => close());
  s.el.replaceChildren(...[
    memberAvatar(initials(facts.name), facts.name, photo, null, ring),
    h("div", { class: "person-card-name" }, facts.name),
    facts.note ? h("div", { class: "muted" }, facts.note) : null,
    message,
  ].filter((x): x is HTMLElement => x !== null));
  if (focused) (message ?? s.pill).focus();
  return true;
}

/** Put the card beside the name, clear of the message's own actions where it can be, or take it away while
 *  a message's menu is open, or when there is no room clear of what is being written. One in use stays
 *  where it is while it can: it mustn't move from under the pointer. */
function place(s: Shown) {
  if (document.querySelector(OPEN_MENU)) return close();
  const at = boxOf(s.beside);
  const tools = [...s.pill.closest(".msg")?.querySelectorAll(TOOLS) ?? []].map(boxOf);
  const clear = keepClear(tools);
  const now = boxOf(s.el);
  const writing = keepClear([]);
  if (inUse(s) && !(s.overTools ? writing : clear).some((k) => overlaps(now, k))) return;
  const spotBy = (by: Box, off = clear) => placeCard(by, { width: now.right - now.left, height: now.bottom - now.top }, { width: window.innerWidth, height: window.innerHeight }, off);
  // In a narrow chat the actions sit just above the name: with the message box close below, the card goes above them.
  const above = tools.find((t) => t.top < at.top && at.top - t.bottom < at.bottom - at.top);
  const free = spotBy(at) ?? (above ? spotBy({ ...at, top: above.top }) : null);
  const spot = free ?? spotBy(at, writing);
  if (!spot) return close();
  s.overTools = !free;
  s.at = at;
  s.el.style.left = `${spot.left}px`;
  s.el.style.top = `${spot.top}px`;
}

function open(pill: HTMLElement, beside: HTMLElement, keys: boolean) {
  close();
  if (!pill.isConnected || !personOf(pill)) return;
  const el = h("div", { class: "person-card", role: "group" });
  const s: Shown = { pill, beside, place: placeOf(pill), keys, el, says: "", at: boxOf(beside), overTools: false };
  shown = s;
  fill(s);
  document.body.append(el);
  place(s);
  if (!shown || typeof ResizeObserver === "undefined") return;
  growing = new ResizeObserver(typed);
  for (const x of document.querySelectorAll(WRITING)) growing.observe(x);
}

function want(pill: HTMLElement, beside: HTMLElement, keys: boolean) {
  if (shown?.pill === pill) {
    dontOpen();
    return dontLeave();
  }
  if (opening?.pill === pill || (quiet !== null && quiet === keyOf(pill))) return;
  dontOpen();
  // A redraw may have moved the keyboard to the name's new copy meanwhile.
  const now = () => (keys ? focusedName?.pill : null);
  opening = { pill, keys, timer: setTimeout(() => { opening = null; open(now() ?? pill, now() ?? beside, keys); }, CARD_OPEN_MS) };
}

function leave() {
  if (!opening?.keys) dontOpen();
  if (!shown || shown.keys || leaving !== null || shown.el.contains(document.activeElement)) return;
  leaving = setTimeout(() => { leaving = null; away(); }, CARD_LEAVE_MS);
}

function pointerOver(e: PointerEvent) {
  cameUnder = false;
  if (e.pointerType === "touch" || e.buttons) return;
  const onCard = !!shown && e.target instanceof Node && shown.el.contains(e.target);
  if (shown) shown.el.dataset.over = String(onCard);
  if (onCard) {
    dontOpen();
    return dontLeave();
  }
  const name = nameAt(e.target);
  if (name) {
    elsewhere(name.pill);
    // Already rested on, it may only have been drawn again.
    cameUnder = !pointer.moved && name.pill !== shown?.pill && (!opening || keyOf(opening.pill) !== keyOf(name.pill));
    if (cameUnder || (shown && name.pill !== shown.pill)) leave();
    if (!cameUnder) want(name.pill, name.beside, false);
  } else {
    leave();
    quiet = null;
  }
}

/** A press anywhere else sends the card away; one on the name is its panel's. */
function press(e: Event) {
  // A click on plain text takes the focus from a name, and nothing says it went. `noteFocus` looks once it is over.
  focusedName = null;
  if (shown && e.target instanceof Node && shown.el.contains(e.target)) return;
  const name = nameAt(e.target);
  close();
  if (name) quiet = keyOf(name.pill);
}

function noteFocus() {
  const pill = document.activeElement?.closest<HTMLElement>(PILL);
  focusedName = pill ? { pill, place: placeOf(pill) } : null;
}

function focusIn(e: FocusEvent) {
  // Given back after a redraw: nobody moved it, and what the pointer is waiting for goes on.
  if (focusedName && e.target === focusedName.pill) return;
  noteFocus();
  if (shown && e.target instanceof Node && shown.el.contains(e.target)) return dontLeave();
  const name = nameAt(e.target);
  // A dialog or menu that opens takes the focus with it.
  if (shown && name?.pill !== shown.pill && (shown.keys || (e.target instanceof Element && e.target.closest("dialog, [role='dialog'], [role='menu']")))) close();
  if (name) elsewhere(name.pill);
  if (name && name.pill === name.beside && name.pill.matches(":focus-visible")) want(name.pill, name.pill, true);
  else if (!name) {
    if (opening) dontOpen();
    quiet = null;
  }
}

function keyDown(e: KeyboardEvent) {
  if (e.isComposing) return;
  if (!shown) {
    // One about to open doesn't, and the key is still the rest of the app's: nothing was up to close.
    if (e.key === "Escape" && opening) {
      quiet = keyOf(opening.pill);
      dontOpen();
    }
    return;
  }
  const { el, pill } = shown;
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopImmediatePropagation();
    const next = opening?.pill;
    close(true);
    if (next) quiet = keyOf(next);
    return;
  }
  // With Option too: that is how a Mac's web view reaches buttons.
  if (e.key !== "Tab" || e.metaKey || e.ctrlKey) return;
  if (document.activeElement === pill && !e.shiftKey) {
    const message = el.querySelector("button");
    if (!message) return;
    e.preventDefault();
    message.focus();
  } else if (el.contains(document.activeElement)) {
    // The card is last in the page. Back on the name before the browser acts on the key, Tab goes on
    // to what follows the name.
    pill.focus();
    if (e.shiftKey) e.preventDefault();
    else close(true);
  }
}

/** The name's place after a scroll or a change of size: the card goes with a name the pointer has left behind. */
function shifted() {
  if (!shown) return;
  if (!shown.keys && !inUse(shown) && moved(boxOf(shown.beside), shown.at)) return close();
  place(shown);
}

/** What is being written may have grown under the card, or a message's menu opened. */
function typed() {
  if (shown) place(shown);
}

export function installPersonCard(): void {
  document.addEventListener("pointerover", pointerOver);
  document.addEventListener("pointermove", (e) => { if (cameUnder) pointerOver(e); });
  document.documentElement.addEventListener("pointerleave", leave);
  document.addEventListener("pointerdown", press, true);
  document.addEventListener("pointerup", noteFocus, true);
  document.addEventListener("focusin", focusIn);
  // First at the window: Escape with a card up is the card's alone.
  window.addEventListener("keydown", keyDown, true);
  document.addEventListener("scroll", shifted, { capture: true, passive: true });
  document.addEventListener("input", typed);
  document.addEventListener("toggle", typed, true);
  window.addEventListener("resize", shifted);
}

const namesIn = (msg: string, thread: boolean, key: string | null) =>
  [...document.querySelectorAll<HTMLElement>(`[data-msg="${CSS.escape(msg)}"] ${PILL}`)].filter((x) => keyOf(x) === key && !!x.closest(".thread-panel") === thread);

function placeOf(pill: HTMLElement): Place {
  const msg = pill.closest<HTMLElement>("[data-msg]")?.dataset.msg ?? "";
  const thread = !!pill.closest(".thread-panel");
  return { msg, thread, nth: namesIn(msg, thread, keyOf(pill)).indexOf(pill) };
}

/** The name's copy in the page now, when its message was drawn again. */
const drawnAgain = ({ pill, place }: Pick<Shown, "pill" | "place">): HTMLElement | undefined => namesIn(place.msg, place.thread, keyOf(pill))[place.nth];

/** Put the focus back on its name's copy, when a redraw took the name away and nothing else has it. */
function giveBack() {
  if (!focusedName || focusedName.pill.isConnected) return;
  const pill = document.activeElement === document.body ? drawnAgain(focusedName) : undefined;
  // Before the focus moves, so that `focusIn` knows it.
  focusedName = pill ? { ...focusedName, pill } : null;
  pill?.focus({ preventScroll: true });
}

/** After each draw: say what is known now, and follow the name or go with it. `scrolled`: the chat has
 *  moved its messages by itself, so a card the pointer opened goes when its name has, as after a scroll. */
export function redrawPersonCard(scrolled = false): void {
  giveBack();
  const s = shown;
  if (!s) return;
  if (!s.pill.isConnected) {
    const next = drawnAgain(s);
    if (!next) return close();
    const face = next.previousElementSibling;
    s.beside = s.beside !== s.pill && face instanceof HTMLElement && face.matches(FACE) ? face : next;
    s.pill = next;
  }
  if (!fill(s)) return close();
  if (scrolled) shifted();
  else place(s);
}
