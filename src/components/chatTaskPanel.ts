// Chat mounts the Board's own task editor in its right-hand panel.
import { render, setView, state } from "../app";
import { filterBoardLabel, openBead } from "../board";
import type { Project } from "../logic";
import { taskDetailsView } from "./boardView";

interface Request { project: string; id: string; back: HTMLElement | null }
let requested: Request | null = null;
let mounted: Request | null = null;
/** The Board element the open task was shown in; a new one has no task open yet. */
let mountedEl: HTMLElement | null = null;

export function openChatTask(project: string, id: string, back: HTMLElement | null) {
  requested = {project, id, back};
  render();
}

/** The task open beside `project`'s Chat. */
export function chatTask(project: string): string | null {
  return requested?.project === project ? requested.id : null;
}

/** Leaving Chat or its project disposes its open task; Board owns a fresh view. */
export function clearChatTask() {
  requested = null;
  mounted = null;
  mountedEl = null;
}

function close() {
  const old = requested;
  clearChatTask();
  render();
  // A thread refresh can replace the original pill while its details are open.
  const back = old?.back?.isConnected ? old.back : old ? [...document.querySelectorAll<HTMLElement>('.chat .bead-pill')].find(el => el.dataset.beadId === old.id)?.querySelector<HTMLElement>('button') : null;
  back?.focus({preventScroll:true});
}

export function chatTaskPanel(p: Project): HTMLElement | null {
  if (requested?.project !== p.id || state.view !== "chat" || state.selected !== p.id) {
    clearChatTask();
    return null;
  }
  const request = requested;
  const el = taskDetailsView(p, close, label => {
    setView("board");
    filterBoardLabel(label);
  });
  // The agent chat log can take this column, which stops the Board; when the panel comes back
  // its Board is new and must open the task again.
  if (mounted !== request || mountedEl !== el) {
    mounted = request;
    mountedEl = el;
    queueMicrotask(() => {
      if (requested === request) openBead(request.id);
    });
  }
  return el;
}
