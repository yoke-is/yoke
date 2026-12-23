// The agent-to-agent chat log: every agent line in the project, newest first, in a side panel. It
// reads the thread the chat already polls, so opening it starts no new polling.
import { MessagesSquare } from "lucide";
import { agentChatLog } from "../agentChatLogic";
import { render, select, state } from "../app";
import { agentThreadPost, chat, writableAgents } from "../chat";
import { controlContext, withContext } from "../context";
import { button, focusKeyed, h } from "../dom";
import { drewAllAfterPress, earlierLabel, listWindow, showEarlier, windowStart, type ListWindow } from "../listWindow";
import type { Project } from "../logic";
import { isGuestIn, viewerIn } from "../role";
import { hidePanels, onHide, putSettingsBehind, settingsInFront } from "../settingsFront";
import { waitingAsks } from "../thread";
import { chatTaskRequest } from "./chatTaskPanel";
import { agentLogWorld, agentMessage } from "./chatView";
import { iconButton } from "./icons";
import { rereadPrPills } from "./prPill";
import { sidePanel } from "./sidePanel";

export const AGENT_CHAT_LOG_TITLE = "Agent-to-agent chat log";

/** The project whose log is open in this window, if any. */
let openFor: string | null = null;
/** The task that was open beside Chat when the log opened over it. */
let over: object | null = null;

/** Whether the log has the right-hand column. A task opened after it, from one of its pills say,
 *  takes the column until it closes, and so do a channel's settings. */
export function agentChatLogOpen(project: string): boolean {
  const task = chatTaskRequest(project);
  return openFor === project && !settingsInFront(project) && (task === null || task === over);
}

/** Opens the log for `project`, leaving it open if it already is. */
export function openAgentChatLog(project: string): void {
  if (agentChatLogOpen(project)) return;
  openFor = project;
  putSettingsBehind(project);
  hidePanels(project, "person");
  over = chatTaskRequest(project);
  render();
}

/** The button beside a heading that opens `p`'s log, with how many of its lines are new. */
export function agentChatLogButton(p: Project, label = AGENT_CHAT_LOG_TITLE, unread = 0): HTMLElement {
  const named = unread ? `${label}, ${unread} new` : label;
  const b = iconButton(MessagesSquare, named, () => {
    if (state.selected !== p.id) select(p.id);
    openAgentChatLog(p.id);
  }, "agent-log-button");
  if (unread) b.append(h("span", { class: "unread-badge", "aria-hidden": "true" }, unread > 99 ? "99+" : String(unread)));
  return withContext(focusKeyed(b, `agent-log:${p.id}`), controlContext("Show what the agents in this project said to each other", p));
}

/** Closes the log without drawing, for a panel that takes the column in its place. */
export function hideAgentChatLog(): void {
  openFor = null;
}
onHide("log", (project) => { if (openFor === project) hideAgentChatLog(); });

function closeAgentChatLog(): void {
  const project = openFor;
  openFor = null;
  render();
  const at = (key: string) => document.querySelector<HTMLElement>(`[data-focus-key="${key}:${project}"]`);
  // The panel's X is gone with it: the button that opens the log takes the focus, or, in a view
  // without the agents panel (the log opened from the command palette), the project's sidebar row.
  (at("agent-log") ?? document.querySelector<HTMLElement>("nav.side .proj[aria-current]"))?.focus({ preventScroll: true });
}

/** Rows drawn at first, and added by each "Show earlier" press. A long project's log holds
 *  thousands of lines; drawing them all makes every redraw lay out every row. */
export const LOG_PAGE = 200;

interface Log {
  /** The panel, kept so its focus and any drag of its edge survive redraws. */
  panel: HTMLElement | null;
  list: HTMLElement;
  rows: Map<string, HTMLDetailsElement>;
  /** What `rows` were drawn from; they are drawn again when it changes. */
  world: string;
  win: ListWindow;
  /** The line at the top of the view, and how far below that top it starts. */
  place: { id: string; below: number } | null;
  earlier?: HTMLButtonElement;
  /** The host's box for posting into the thread, kept so a draft survives redraws. */
  composer?: HTMLElement;
}

/** Per project: the panel and its scrolling list, kept across redraws with their rows, scroll
 *  position, focus and any drag of the edge in progress. */
const logs = new Map<string, Log>();

/** Forget the logs of projects that are gone. */
export function dropAgentChatLogs(keep: Set<string>): void {
  for (const id of logs.keys()) if (!keep.has(id)) logs.delete(id);
  if (openFor && !keep.has(openFor)) openFor = null;
}

function log(id: string): Log {
  let l = logs.get(id);
  if (!l) {
    const made: Log = { panel: null, list: h("div", { class: "agent-chat-log" }), rows: new Map(), world: "", win: listWindow(LOG_PAGE), place: null };
    made.list.addEventListener("scroll", () => notePlace(made));
    logs.set(id, (l = made));
  }
  return l;
}

const below = (line: Element, list: Element) => line.getBoundingClientRect().top - list.getBoundingClientRect().top;

/** Note where the reader is while the list is on screen: new lines come in above, and a redraw
 *  resets the list's scroll. */
function notePlace(l: Log): void {
  const { list } = l;
  if (!list.isConnected || !list.clientHeight) return;
  const lines = [...list.querySelectorAll<HTMLElement>(":scope > [data-msg]")];
  const first = lines.find((line) => below(line, list) + line.offsetHeight > 0);
  l.place = first ? { id: first.dataset.msg!, below: below(first, list) } : null;
  // At the newest line the log follows new ones, unless that would move opened text being read.
  l.win.atBottom = list.scrollTop <= 1 && !lines.some((line) => line.hasAttribute("open") && below(line, list) < list.clientHeight);
}

function earlier(l: Log): void {
  showEarlier(l.win);
  render();
}

/** The open log for this project, or null while it doesn't have the right-hand column. */
export function agentChatLogPanel(p: Project): HTMLElement | null {
  if (!agentChatLogOpen(p.id)) return null;
  const l = log(p.id);
  notePlace(l);
  const stored = chat.threads.get(p.id) ?? [];
  const lines = agentChatLog(stored);
  const drawn = lines.slice(windowStart(l.win, lines.map((e) => e.id))).reverse();
  const waiting = new Set(waitingAsks(stored, viewerIn(p.id), writableAgents(p)).filter((e) => e.type === "agent_chat").map((e) => e.id));
  // A row not drawn this time, or drawn in full because it waits on the viewer, is drawn anew later.
  const ids = new Set(drawn.filter((e) => !waiting.has(e.id)).map((e) => e.id));
  for (const [key, row] of l.rows) if (!ids.has(row.dataset.msg!)) l.rows.delete(key);
  const world = agentLogWorld(p);
  const fresh = l.world !== world;
  l.world = world;
  const hidden = lines.length - drawn.length;
  // One button per log, so keyboard focus stays on it across presses and redraws.
  l.earlier ??= button("", () => earlier(l), "link agent-log-earlier");
  l.earlier.textContent = earlierLabel(l.win, hidden);
  // The button that had focus is about to go: the line that takes its place gets the keyboard.
  const above = drewAllAfterPress(l.win, hidden) ? (l.earlier.previousElementSibling as HTMLElement | null)?.dataset.msg : undefined;
  l.list.replaceChildren(...(lines.length
    ? [...drawn.map((e) => agentMessage(p, e, waiting.has(e.id), l.rows, fresh)), ...(hidden > 0 ? [l.earlier] : [])]
    : [h("p", { class: "note" }, "No messages between agents yet.")]));
  rereadPrPills(l.list);
  // Re-inserting the list resets its scroll; put it back once it is on screen again.
  queueMicrotask(() => {
    const find = (id: string) => l.list.querySelector(`:scope > [data-msg="${CSS.escape(id)}"]`);
    const line = l.win.atBottom || !l.place ? null : find(l.place.id);
    l.list.scrollTop = line ? l.list.scrollTop + below(line, l.list) - l.place!.below : 0;
    if (above) (find(above)?.nextElementSibling ?? l.list).querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
  });
  l.composer ??= composer(p.id);
  // Only the host posts here. Invited people never get the agents' thread: rooms leave it out.
  l.composer.hidden = isGuestIn(p.id);
  return (l.panel ??= sidePanel({ name: "agent-chat-log", label: AGENT_CHAT_LOG_TITLE, icon: MessagesSquare, title: AGENT_CHAT_LOG_TITLE, onClose: closeAgentChatLog }, l.list, l.composer));
}

/** The host's box for posting into `project`'s agent thread, to the agents its @mentions name. */
function composer(project: string): HTMLElement {
  const box = h("textarea", { class: "agent-thread-box", rows: "2", placeholder: "@AP @app what should go first?", "aria-label": "Post to the agents' thread" }) as HTMLTextAreaElement;
  const error = h("p", { class: "agent-thread-error", role: "alert" });
  let busy = false;
  const post = async () => {
    const text = box.value.trim();
    if (!text || busy) return;
    busy = true;
    send.disabled = true;
    error.textContent = "";
    const why = await agentThreadPost(project, text);
    busy = false;
    send.disabled = false;
    if (why) error.textContent = why.why;
    // Words typed while it went stay for the next post.
    if ((!why || why.went) && box.value.trim() === text) box.value = "";
  };
  const send = button("Post", () => void post(), "btn primary agent-thread-send");
  box.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void post();
    }
  });
  return h("div", { class: "agent-thread-compose" },
    box,
    h("div", { class: "agent-thread-actions" }, h("span", { class: "agent-thread-hint muted" }, "Goes to each agent you @mention, with the thread so far."), error, send));
}
