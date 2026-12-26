// ⌘← goes back to where the person was: the project, its view, and the task they had open.
import { render, select, setMode, setView, state } from "./app";
import { boardTask, closeBoardTask, landOn, openBead } from "./board";
import { chatTask, clearChatTask, openChatTask } from "./components/chatTaskPanel";
import { NavHistory, type Place } from "./navLogic";

const history = new NavHistory();

/** Where the window is now, or null while there's nothing to come back to (no project yet, renaming). */
function here(): Place | null {
  const mode = state.mode.kind;
  if (state.mode.kind === "people" && state.mode.person !== undefined) return { project: state.selected, mode: "people", view: state.view, task: null, person: state.mode.person, ...(state.mode.inbox && { inbox: true as const }) };
  if (mode === "settings" || mode === "add" || mode === "inbox" || mode === "people") return { project: state.selected, mode, view: state.view, task: null };
  if (mode !== "view" || !state.selected) return null;
  const p = state.selected;
  const task = state.view === "board" ? boardTask(p) : chatTask(p);
  return { project: p, mode, view: state.view, task };
}

/** Record the window's place; the app calls this after every draw and when the Board opens or closes a card. */
export function notePlace() {
  const place = here();
  if (place) history.visit(place, Date.now());
}

/** Go back one place. False when there's nowhere to go, so the key does what it would anyway. */
export function goBack(): boolean {
  const projects = new Set(state.projects.map((p) => p.id));
  const place = history.back((p) => p.project === null || projects.has(p.project), Date.now());
  if (!place) return false;
  if (place.mode !== "view") {
    // A full-window screen opens over the project it was opened from.
    if (place.project && state.selected !== place.project) select(place.project);
    setMode(place.mode === "people" && place.person !== undefined ? { kind: "people", person: place.person, ...(place.inbox && { inbox: true as const }) } : { kind: place.mode });
    return true;
  }
  const project = place.project!;
  const sameProject = state.selected === project && state.mode.kind === "view";
  const onBoard = sameProject && state.view === "board";
  if (!sameProject) select(project);
  if (place.view === "board") {
    // A board already on screen opens or closes the card now; a new one opens it when it lists its tasks.
    if (place.task && onBoard) openBead(place.task);
    else if (place.task) landOn(place.task, false);
    else if (onBoard) closeBoardTask();
    if (state.view !== "board") setView("board");
    return true;
  }
  if (state.view !== place.view) setView(place.view);
  if (place.task) openChatTask(project, place.task, null);
  else if (chatTask(project)) {
    clearChatTask();
    render();
  }
  return true;
}
