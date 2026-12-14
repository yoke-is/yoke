// The agent-to-agent chat log: every agent line in the project, in a side panel. It reads the
// thread the chat already polls, so opening it starts no new polling.
import { agentChatLog } from "../agentChatLogic";
import { render } from "../app";
import { chat } from "../chat";
import { h } from "../dom";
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

/** Per project: the panel and its scrolling list, kept across redraws with their rows, scroll
 *  position, focus and any drag of the edge in progress. */
const logs = new Map<string, { panel: HTMLElement | null; list: HTMLElement; rows: Map<string, HTMLDetailsElement>; top: number; atBottom: boolean }>();

/** Forget the logs of projects that are gone. */
export function dropAgentChatLogs(keep: Set<string>): void {
  for (const id of logs.keys()) if (!keep.has(id)) logs.delete(id);
  if (openFor && !keep.has(openFor)) openFor = null;
}

function log(id: string) {
  let l = logs.get(id);
  if (!l) {
    const list = h("div", { class: "agent-chat-log" });
    const made = { panel: null as HTMLElement | null, list, rows: new Map<string, HTMLDetailsElement>(), top: 0, atBottom: true };
    list.addEventListener("scroll", () => {
      if (!list.isConnected) return;
      made.top = list.scrollTop;
      made.atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    });
    logs.set(id, (l = made));
  }
  return l;
}

/** The open log for this project, or null when it is closed. */
export function agentChatLogPanel(p: Project): HTMLElement | null {
  if (openFor !== p.id) return null;
  const l = log(p.id);
  const stored = chat.threads.get(p.id) ?? [];
  const lines = agentChatLog(stored);
  const ids = new Set(lines.map((e) => e.id));
  for (const [key, row] of l.rows) if (!ids.has(row.dataset.msg!)) l.rows.delete(key);
  const waiting = new Set(waitingAsks(stored, chat.viewer).filter((e) => e.type === "agent_chat").map((e) => e.id));
  l.list.replaceChildren(...(lines.length
    ? lines.map((e) => agentMessage(p, e, waiting.has(e.id), l.rows))
    : [h("p", { class: "note" }, "No messages between agents yet.")]));
  // Re-inserting the list resets its scroll; put it back once it is on screen again.
  queueMicrotask(() => { l.list.scrollTop = l.atBottom ? l.list.scrollHeight : l.top; });
  return (l.panel ??= sidePanel({ name: "agent-chat-log", label: AGENT_CHAT_LOG_TITLE, title: AGENT_CHAT_LOG_TITLE, onClose: closeAgentChatLog }, l.list));
}
