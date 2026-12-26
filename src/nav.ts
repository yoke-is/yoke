// Back and Forward through where the person has been: the project, its view, the channel, thread and
// task they had open there, and how far they had scrolled.
import { render, select, setMode, setView, state } from "./app";
import { boardLabel, boardTask, closeBoardTask, filterBoardLabel, forgetLeftBoard, landOn, openBead } from "./board";
import { channelGone, currentChannel, moveTo } from "./components/channelsPanel";
import { chatTask, clearChatTask, openChatTask } from "./components/chatTaskPanel";
import { drawThreads, readAt, readingPlace, threadsDrawn, type ReadingPlace } from "./components/chatView";
import { NavHistory, type Place } from "./navLogic";
import { bringBack, nameThread, newPlace, spots, type Spots } from "./navScroll";
import { browserGuest } from "./platform";
import { dropThread, listThreads, openThread, setThread, threadsListed } from "./threadOpen";

/** `threads`: what the Threads list showed, which can be more than its first page. */
interface Kept { spots: Spots; chat: ReadingPlace | null; threads: ReadonlySet<string> | null }
const history = new NavHistory<Kept>();
/** The place last noted, whose scroll is kept as it is left. */
let last: Place | null = null;
/** What the Threads list shows there: read now, since another project's list takes its place. */
let listed: ReadonlySet<string> | null = null;
/** Drawing a place gone back to: only what those draws end at is noted. */
let restoring = false;
/** Stops the card gone back to from opening once the Board lists it. */
let dropCard = () => {};

/** Where the window is now, or null while there's nothing to come back to (no project yet, renaming). */
function here(): Place | null {
  const mode = state.mode.kind;
  if (state.mode.kind === "people" && state.mode.person !== undefined) return { project: state.selected, mode: "people", view: state.view, task: null, person: state.mode.person, ...(state.mode.inbox && { inbox: true as const }) };
  if (mode === "settings" || mode === "add" || mode === "inbox" || mode === "people") return { project: state.selected, mode, view: state.view, task: null };
  if (mode !== "view" || !state.selected) return null;
  const p = state.selected;
  // A task's epic opens in the same panel, which then shows another card than the one asked for.
  const beside = state.view === "board" ? null : chatTask(p);
  const task = state.view === "board" ? boardTask(p) : beside && (boardTask(p) ?? beside);
  if (state.view !== "chat") {
    const label = state.view === "board" ? boardLabel(p) : null;
    return { project: p, mode, view: state.view, task, ...(label !== null && { label }) };
  }
  const thread = openThread(p)?.root;
  return { project: p, mode, view: state.view, task, channel: currentChannel(p), ...(thread && { thread }), ...(threadsListed(p) && { threads: true as const }) };
}

nameThread(() => (state.selected && openThread(state.selected)?.root) || "");

const keep = (): Kept => ({ spots: spots(), chat: last?.project && last.channel !== undefined ? readingPlace(last.project, last.channel) : null, threads: listed && new Set(listed) });

/** Record the window's place; the app calls this after every draw and when the Board opens or closes a card or changes its label. */
export function notePlace() {
  const place = restoring ? null : here();
  if (!place) return;
  if (history.visit(place, keep)) {
    dropCard();
    newPlace();
  }
  last = place;
  listed = place.project && place.threads ? threadsDrawn(place.project) : null;
  markButtons();
}

/** Whether project `id` can be shown by selecting it. The web app has one project on the server open at
 *  a time, and opens another only from the sidebar; one still on a Mac it only names. */
const canShow = (id: string) => state.projects.some((x) => x.id === id && (!browserGuest || !!x.on_mac || state.joined.some((v) => v.room === id)));

/** Its project is still in Yoke, and its channel still there. */
const exists = (p: Place) => p.project === null || (canShow(p.project) && (p.channel === undefined || !channelGone(p.project, p.channel)));

export const canGoBack = () => history.can(-1, exists);
export const canGoForward = () => history.can(1, exists);

/** The bar is drawn before the place it belongs to is noted. */
function markButtons() {
  for (const [name, can] of [["nav-back", canGoBack], ["nav-forward", canGoForward]] as const) {
    const b = document.querySelector<HTMLButtonElement>(`.app-bar .${name}`);
    if (b) b.disabled = !can();
  }
}

/** Go back one place. False when there's nowhere to go, so the key does what it would anyway. */
export const goBack = () => go(-1);
export const goForward = () => go(1);

function go(by: 1 | -1): boolean {
  const step = history.go(by, exists, keep);
  if (!step) return false;
  dropCard();
  restoring = true;
  try {
    restore(step.place, step.kept);
  } finally {
    restoring = false;
  }
  notePlace();
  bringBack(step.kept?.spots ?? new Map());
  return true;
}

/** The card gone back to isn't on the Board any more. */
function cardGone() {
  const place = here();
  if (place) history.settle(place);
  markButtons();
}

function restore(place: Place, kept: Kept | undefined) {
  if (place.mode !== "view") {
    // A full-window screen opens over the project it was opened from.
    if (place.project && state.selected !== place.project) select(place.project);
    setMode(place.mode === "people" && place.person !== undefined ? { kind: "people", person: place.person, ...(place.inbox && { inbox: true as const }) } : { kind: place.mode });
    return;
  }
  const project = place.project!;
  const sameProject = state.selected === project && state.mode.kind === "view";
  const onBoard = sameProject && state.view === "board";
  // The place says which card and label its Board had, which may not be those it was last left with.
  if (place.view === "board") forgetLeftBoard(project);
  if (!sameProject) select(project);
  if (place.view === "board") {
    // A board already on screen opens or closes the card now; a new one opens it when it lists its tasks.
    if (place.task && onBoard) openBead(place.task);
    else if (place.task) dropCard = landOn(place.task, false, null, cardGone);
    else if (onBoard) closeBoardTask();
    filterBoardLabel(place.label ?? null);
    if (state.view !== "board") setView("board");
    return;
  }
  if (place.channel !== undefined) {
    moveTo(project, place.channel);
    if (place.threads) listThreads(project);
    if (kept?.threads) drawThreads(project, kept.threads);
    if (place.thread) setThread(project, place.thread);
    else dropThread();
    // The channel behind the list isn't drawn: its place would go to the next one that is.
    if (kept?.chat && !place.threads) readAt(project, kept.chat);
  }
  if (place.task) {
    if (state.view !== place.view) setView(place.view, place.threads);
    openChatTask(project, place.task, null);
    return;
  }
  if (chatTask(project)) clearChatTask();
  if (state.view !== place.view) setView(place.view, place.threads);
  else render();
}
