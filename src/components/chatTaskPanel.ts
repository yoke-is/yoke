// Project views outside the Board mount its task editor as a separate overlay.
import { render, select, setView, state } from "../app";
import { filterBoardLabel, openBead } from "../board";
import type { Project } from "../logic";
import { taskDetailsView } from "./boardView";

interface Request { project: string; view: typeof state.view; id: string; back: HTMLElement | null; msg: string | undefined }
let requested: Request | null = null;
let mounted: Request | null = null;
/** The Board element the open task was shown in; a new one has no task open yet. */
let mountedEl: HTMLElement | null = null;

export function openChatTask(project: string, id: string, back: HTMLElement | null) {
  requested = { project, view: state.view, id, back, msg: back?.closest<HTMLElement>("[data-msg]")?.dataset.msg };
  render();
}

/** Tasks in the current project open where the person is. Other projects open their own Board. */
export function openProjectTask(project: string, id: string, back: HTMLElement | null, beforeOpen?: () => void) {
  const sameView = state.selected === project && state.mode.kind === "view";
  beforeOpen?.();
  if (!sameView || state.selected !== project || state.mode.kind !== "view") {
    if (state.selected !== project || state.mode.kind !== "view") select(project);
    setView("board");
  } else if (state.view !== "board") {
    openChatTask(project, id, back);
    return;
  }
  void openBead(id);
}

function requestInView(project: string): Request | null {
  return requested?.project === project && requested.view === state.view ? requested : null;
}

/** A new request lets the task take precedence over an older agent chat log. */
export const chatTaskRequest = (project: string): object | null => requestInView(project);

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
  const request = requestInView(p.id);
  if (!request || state.view === "board" || state.selected !== p.id) {
    clearChatTask();
    return null;
  }
  const el = taskDetailsView(p, close, label => {
    setView("board");
    filterBoardLabel(label);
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
