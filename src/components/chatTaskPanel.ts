// Project views outside the Board mount its task editor as a separate overlay.
import { inboxShown, render, select, setMode, setView, state } from "../app";
import { filterBoardLabel, forgetLeftCard, openBead } from "../board";
import type { Project } from "../logic";
import { putTaskOverSettings } from "../settingsFront";
import { seenTaskNews } from "../taskNews";
import { taskDetailsView } from "./boardView";
import { leaveInboxFor } from "./inboxArrival";
import { macOverChat } from "./macOverChat";
import { rereadMergeAsks } from "./mergeApprovals";

/** `panel`: the side panel it was opened from, if any; the chat can show the same message.
 *  `over`: the project on screen when it was opened, which another Mac's task stays over. A task
 *  opened from the Inbox has the view "inbox": it shows there alone, whatever project it is in. */
interface Request { project: string; view: typeof state.view | "inbox"; id: string; back: HTMLElement | null; msg: string | undefined; panel: string | undefined; over: string | null }
const msgOf = (el: HTMLElement | null) => el?.closest<HTMLElement>("[data-msg]")?.dataset.msg;
const panelOf = (el: HTMLElement | null) => el?.closest<HTMLElement>("[data-panel]")?.dataset.panel;
let requested: Request | null = null;
let mounted: Request | null = null;
/** The Board element the open task was shown in; a new one has no task open yet. */
let mountedEl: HTMLElement | null = null;

export function openChatTask(project: string, id: string, back: HTMLElement | null) {
  requested = { project, view: state.view, id, back, msg: msgOf(back), panel: panelOf(back), over: state.selected };
  putTaskOverSettings(true);
  render();
}

/** Open a task of any project over the Inbox, which stays the page. */
export function openInboxTask(project: string, id: string, back: HTMLElement | null) {
  requested = { project, view: "inbox", id, back, msg: undefined, panel: undefined, over: null };
  render();
}

/** Marks a control of the Inbox that opens this task, so closing the task finds it again after a redraw. */
export function opensInboxTask<T extends HTMLElement>(el: T, project: string, id: string): T {
  el.dataset.inboxTask = `${project}/${id}`;
  return el;
}

/** Tasks in the current project open where the person is, as do another Mac's over the chat. Other
 *  projects open their own Board. */
export function openProjectTask(project: string, id: string, back: HTMLElement | null) {
  if (state.selected !== project && state.mode.kind === "view" && state.view === "chat" && macOverChat(project)) {
    openChatTask(project, id, back);
    return;
  }
  const isHere = state.selected === project && state.mode.kind === "view";
  if (isHere && state.view !== "board") {
    openChatTask(project, id, back);
    return;
  }
  if (!isHere) {
    // Before any draw: the card its Board was left on would be a step on the way.
    forgetLeftCard(project);
    select(project);
    setView("board");
  }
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

/** The task open over the Inbox, while the Inbox is the page and its project is still in Yoke. */
export const inboxTaskRequest = (): Request | null =>
  requested?.view === "inbox" && inboxShown() && state.projects.some((p) => p.id === requested!.project) ? requested : null;

/** The task open over `project`'s current view. */
export function chatTask(project: string): string | null {
  return requestInView(project)?.id ?? null;
}

/** Leaving the view or its project disposes its open task. */
export function clearChatTask() {
  requested = null;
  mounted = null;
  mountedEl = null;
  putTaskOverSettings(false);
}

function close() {
  const old = requested;
  clearChatTask();
  render();
  // A redraw of the view can replace the pill while its details are open.
  const pills = old ? [...document.querySelectorAll<HTMLElement>(".bead-pill[data-bead-id]")].filter(el => el.dataset.beadId === old.id && !el.closest(".task-panel, [inert]")) : [];
  const copies = pills.filter(el => msgOf(el) === old?.msg);
  const same = copies.find(el => panelOf(el) === old?.panel) ?? copies[0] ?? pills[0];
  const row = old?.view === "inbox" ? document.querySelector<HTMLElement>(`[data-inbox-task="${CSS.escape(`${old.project}/${old.id}`)}"]`) : null;
  const back = old?.back?.isConnected ? old.back : row ?? same?.querySelector<HTMLElement>('button');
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
  openRequested(request, el);
  return el;
}

/** The task open over the Inbox, in the same drawer, with what it needs from the person first. */
export function inboxTaskPanel(): HTMLElement | null {
  const request = inboxTaskRequest();
  const p = request && state.projects.find((x) => x.id === request.project);
  if (!request || !p) return null;
  // A link in the task to somewhere else in its project leaves the Inbox, with the way back shown.
  const leave = () => {
    leaveInboxFor(p.id);
    setMode({ kind: "view" });
    select(p.id);
  };
  const el = taskDetailsView(p, close, (label) => {
    leave();
    filterBoardLabel(label);
    setView("board");
  }, {
    leave,
    needsFirst: true,
    approved: (id) => {
      seenTaskNews([{ project: p.id, id }]);
      rereadMergeAsks(p.id);
      render();
    },
  });
  openRequested(request, el);
  return el;
}

function openRequested(request: Request, el: HTMLElement) {
  // An agent chat log opened over the task stops its Board. Reopen the task when it comes back.
  if (mounted !== request || mountedEl !== el) {
    mounted = request;
    mountedEl = el;
    queueMicrotask(() => {
      if (requested === request) openBead(request.id);
    });
  }
}
