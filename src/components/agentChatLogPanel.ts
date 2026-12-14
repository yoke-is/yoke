// The agent-to-agent chat log: every agent line in the project, in a side panel. It reads the
// thread the chat already polls, so opening it starts no new polling.
import { agentChatLog } from "../agentChatLogic";
import { render } from "../app";
import { chat } from "../chat";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { waitingAsks } from "../thread";
import { agentMessage } from "./chatView";
import { sidePanel } from "./sidePanel";

export const AGENT_CHAT_LOG_TITLE = "Agent-to-agent chat log";

/** The project whose log is open in this window, if any. */
let openFor: string | null = null;

export const agentChatLogOpen = (project: string) => openFor === project;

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
  atBottom: boolean;
  /** How many of the newest lines are drawn. */
  shown: number;
  /** The oldest drawn line: while scrolled up, the window stays put as new lines arrive. */
  first: string | null;
  /** Distance from the bottom to restore after drawing earlier lines above. */
  fromBottom: number | null;
  earlier?: HTMLButtonElement;
  /** "Show earlier" was just pressed: if that drew everything, focus moves to the first row. */
  pressed: boolean;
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
    const made: Log = { panel: null, list, rows: new Map(), top: 0, atBottom: true, shown: LOG_PAGE, first: null, fromBottom: null, pressed: false };
    list.addEventListener("scroll", () => {
      if (!list.isConnected) return;
      made.top = list.scrollTop;
      made.atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    });
    logs.set(id, (l = made));
  }
  return l;
}

/** The lines to draw: the newest `shown`, or from the oldest drawn one while scrolled up. */
function windowOf<T extends { id: string }>(l: Log, lines: T[]): T[] {
  const kept = l.atBottom || !l.first ? -1 : lines.findIndex((e) => e.id === l.first);
  // Back at the bottom, the window shrinks to one page again.
  if (l.atBottom) l.shown = LOG_PAGE;
  const start = kept >= 0 ? kept : Math.max(0, lines.length - l.shown);
  l.shown = Math.max(LOG_PAGE, lines.length - start);
  l.first = lines[start]?.id ?? null;
  return lines.slice(start);
}

function showEarlier(l: Log): void {
  l.fromBottom = l.list.scrollHeight - l.list.scrollTop;
  l.atBottom = false;
  l.first = null;
  l.shown += LOG_PAGE;
  l.pressed = true;
  render();
}

/** The open log for this project, or null when it is closed. */
export function agentChatLogPanel(p: Project): HTMLElement | null {
  if (openFor !== p.id) return null;
  const l = log(p.id);
  const stored = chat.threads.get(p.id) ?? [];
  const lines = agentChatLog(stored);
  const drawn = windowOf(l, lines);
  const ids = new Set(drawn.map((e) => e.id));
  for (const [key, row] of l.rows) if (!ids.has(row.dataset.msg!)) l.rows.delete(key);
  const waiting = new Set(waitingAsks(stored, chat.viewer).filter((e) => e.type === "agent_chat").map((e) => e.id));
  const hidden = lines.length - drawn.length;
  const pressed = l.pressed;
  l.pressed = false;
  // One button per log, so keyboard focus stays on it across presses and redraws.
  l.earlier ??= button("", () => showEarlier(l), "link agent-log-earlier");
  l.earlier.textContent = `Show ${Math.min(LOG_PAGE, hidden)} earlier (${hidden} more)`;
  const earlier = hidden > 0 ? [l.earlier] : [];
  l.list.replaceChildren(...(lines.length
    ? [...earlier, ...drawn.map((e) => agentMessage(p, e, waiting.has(e.id), l.rows))]
    : [h("p", { class: "note" }, "No messages between agents yet.")]));
  // Re-inserting the list resets its scroll; put it back once it is on screen again.
  queueMicrotask(() => {
    if (l.fromBottom !== null) l.list.scrollTop = l.list.scrollHeight - l.fromBottom;
    else l.list.scrollTop = l.atBottom ? l.list.scrollHeight : l.top;
    l.fromBottom = null;
    // The button that had focus is gone: keep the keyboard in the list.
    if (pressed && !hidden) l.list.querySelector<HTMLElement>("details > summary")?.focus({ preventScroll: true });
  });
  return (l.panel ??= sidePanel({ name: "agent-chat-log", label: AGENT_CHAT_LOG_TITLE, title: AGENT_CHAT_LOG_TITLE, onClose: closeAgentChatLog }, l.list));
}
