// The agent-to-agent chat log: every agent line in the project, in a side panel. It reads the
// thread the chat already polls, so opening it starts no new polling.
import { agentChatLog } from "../agentChatLogic";
import { render } from "../app";
import { chat, writableAgents } from "../chat";
import { button, h } from "../dom";
import { drewAllAfterPress, earlierLabel, listWindow, showEarlier, windowStart, type ListWindow } from "../listWindow";
import type { Project } from "../logic";
import { waitingAsks } from "../thread";
import { agentMessage } from "./chatView";
import { sidePanel } from "./sidePanel";

export const AGENT_CHAT_LOG_TITLE = "Agent-to-agent chat log";

/** The project whose log is open in this window, if any. */
let openFor: string | null = null;

export const agentChatLogOpen = (project: string) => openFor === project;

/** Opens the log for `project`, leaving it open if it already is. */
export function openAgentChatLog(project: string): void {
  if (openFor === project) return;
  openFor = project;
  render();
}

export function toggleAgentChatLog(project: string): void {
  openFor = openFor === project ? null : project;
  render();
}

function closeAgentChatLog(): void {
  openFor = null;
  render();
  // The panel's X is gone with it; the toolbar button that opens it takes the focus.
  document.querySelector<HTMLElement>(".agent-log-toggle")?.focus({ preventScroll: true });
}

/** Rows drawn at first, and added by each "Show earlier" press. A long project's log holds
 *  thousands of lines; drawing them all makes every redraw lay out every row. */
export const LOG_PAGE = 200;

interface Log {
  /** The panel, kept so its focus and any drag of its edge survive redraws. */
  panel: HTMLElement | null;
  list: HTMLElement;
  rows: Map<string, HTMLDetailsElement>;
  top: number;
  win: ListWindow;
  /** Distance from the bottom to restore after drawing earlier lines above. */
  fromBottom: number | null;
  earlier?: HTMLButtonElement;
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
    const list = h("div", { class: "agent-chat-log" });
    const made: Log = { panel: null, list, rows: new Map(), top: 0, win: listWindow(LOG_PAGE), fromBottom: null };
    list.addEventListener("scroll", () => {
      if (!list.isConnected) return;
      made.top = list.scrollTop;
      made.win.atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    });
    logs.set(id, (l = made));
  }
  return l;
}

function earlier(l: Log): void {
  l.fromBottom = l.list.scrollHeight - l.list.scrollTop;
  showEarlier(l.win);
  render();
}

/** The open log for this project, or null when it is closed. */
export function agentChatLogPanel(p: Project): HTMLElement | null {
  if (openFor !== p.id) return null;
  const l = log(p.id);
  const stored = chat.threads.get(p.id) ?? [];
  const lines = agentChatLog(stored);
  const drawn = lines.slice(windowStart(l.win, lines.map((e) => e.id)));
  const ids = new Set(drawn.map((e) => e.id));
  for (const [key, row] of l.rows) if (!ids.has(row.dataset.msg!)) l.rows.delete(key);
  const waiting = new Set(waitingAsks(stored, chat.viewer, writableAgents(p)).filter((e) => e.type === "agent_chat").map((e) => e.id));
  const hidden = lines.length - drawn.length;
  // One button per log, so keyboard focus stays on it across presses and redraws.
  l.earlier ??= button("", () => earlier(l), "link agent-log-earlier");
  l.earlier.textContent = earlierLabel(l.win, hidden);
  const refocus = drewAllAfterPress(l.win, hidden);
  const more = hidden > 0 ? [l.earlier] : [];
  l.list.replaceChildren(...(lines.length
    ? [...more, ...drawn.map((e) => agentMessage(p, e, waiting.has(e.id), l.rows))]
    : [h("p", { class: "note" }, "No messages between agents yet.")]));
  // Re-inserting the list resets its scroll; put it back once it is on screen again.
  queueMicrotask(() => {
    if (l.fromBottom !== null) l.list.scrollTop = l.list.scrollHeight - l.fromBottom;
    else l.list.scrollTop = l.win.atBottom ? l.list.scrollHeight : l.top;
    l.fromBottom = null;
    // The button that had focus is gone: keep the keyboard in the list.
    if (refocus) l.list.querySelector<HTMLElement>("details > summary")?.focus({ preventScroll: true });
  });
  return (l.panel ??= sidePanel({ name: "agent-chat-log", label: AGENT_CHAT_LOG_TITLE, title: AGENT_CHAT_LOG_TITLE, onClose: closeAgentChatLog }, l.list));
}
