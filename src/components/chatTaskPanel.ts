// Project views outside the Board mount its task editor as a separate overlay.
import { render, select, setView, state } from "../app";
import { filterBoardLabel, forgetLeftCard, openBead } from "../board";
import type { Project } from "../logic";
import { taskDetailsView } from "./boardView";
import { macOverChat } from "./macOverChat";

/** `over`: the project on screen when it was opened, which another Mac's task stays over. */
interface Request { project: string; view: typeof state.view; id: string; back: HTMLElement | null; msg: string | undefined; over: string | null }
let requested: Request | null = null;
let mounted: Request | null = null;
/** The Board element the open task was shown in; a new one has no task open yet. */
let mountedEl: HTMLElement | null = null;

export function openChatTask(project: string, id: string, back: HTMLElement | null) {
  requested = { project, view: state.view, id, back, msg: back?.closest<HTMLElement>("[data-msg]")?.dataset.msg, over: state.selected };
  render();
}

/** Tasks in the current project open where the person is, as do another Mac's over the chat. Other
 *  projects open their own Board. */
export function openProjectTask(project: string, id: string, back: HTMLElement | null, beforeOpen?: () => void) {
  // A caller's beforeOpen moves the window on purpose (the Inbox goes to the task's project).
  if (!beforeOpen && state.selected !== project && state.mode.kind === "view" && state.view === "chat" && macOverChat(project)) {
    openChatTask(project, id, back);
    return;
  }
  const wasHere = state.selected === project && state.mode.kind === "view";
  // Its Board opens for this task: the card it was left on would be a step on the way.
  if (!wasHere) forgetLeftCard(project);
  beforeOpen?.();
  const isHere = state.selected === project && state.mode.kind === "view";
  if (wasHere && isHere && state.view !== "board") {
    openChatTask(project, id, back);
    return;
  }
  if (!isHere) select(project);
  if (!wasHere || !isHere) setView("board");
  void openBead(id);
}

function requestInView(project: string): Request | null {
  return requested?.project === project && requested.view === state.view ? requested : null;
}

/** Another Mac's task open over `project`'s chat, the one it was opened over. */
function macRequest(project: string): Request | null {
  return requested && requested.project !== project && requested.over === project && state.selected === project && state.view === "chat" && requested.view === "chat" && macOverChat(requested.project) ? requested : null;
}

/** A new request lets the task take precedence over an older agent chat log. */
export const chatTaskRequest = (project: string): Request | null => requestInView(project) ?? macRequest(project);

/** The task open over `project`'s current view. */
export function chatTask(project: string): string | null {
  return requestInView(project)?.id ?? null;
}

/** Leaving the view or its project disposes its open task. */
export function clearChatTask() {
  requested = null;
  mounted = null;
  mountedEl = null;
}

function close() {
  const old = requested;
  clearChatTask();
  render();
  // A redraw of the view can replace the pill while its details are open.
  const pills = old ? [...document.querySelectorAll<HTMLElement>(".bead-pill[data-bead-id]")].filter(el => el.dataset.beadId === old.id && !el.closest(".task-panel, [inert]")) : [];
  const same = pills.find(el => el.closest<HTMLElement>("[data-msg]")?.dataset.msg === old?.msg) ?? pills[0];
  const back = old?.back?.isConnected ? old.back : same?.querySelector<HTMLElement>('button');
  back?.focus({preventScroll:true});
}

export function chatTaskPanel(p: Project): HTMLElement | null {
  const request = chatTaskRequest(p.id);
  const of = request?.project === p.id ? p : request && macOverChat(request.project);
  if (!request || !of || state.view === "board" || state.selected !== p.id) {
    clearChatTask();
    return null;
  }
  const el = taskDetailsView(of, close, label => {
    // The label filters the Board of the task's own project.
    if (of !== p) select(of.id);
    // Before the draw, so the whole Board is no step on the way.
    filterBoardLabel(label);
    setView("board");
  });
  // An agent chat log opened over the task stops its Board. Reopen the task when it comes back.
  if (mounted !== request || mountedEl !== el) {
    mounted = request;
    mountedEl = el;
    queueMicrotask(() => {
      if (requested === request) openBead(request.id);
    });
  }
  return el;
}
