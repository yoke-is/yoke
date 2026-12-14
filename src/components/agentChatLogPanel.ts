// The agent-to-agent chat log: every agent line in the project, in a side panel. It reads the
// thread the chat already polls, so opening it starts no new polling.
import { agentChatLog } from "../agentChatLogic";
import { chat } from "../chat";
import { h } from "../dom";
import type { Project } from "../logic";
import { waitingAsks } from "../thread";
import { agentMessage } from "./chatView";
import { registerSidePanel, sidePanel } from "./sidePanel";

export const AGENT_CHAT_LOG = "agent-chat-log";
export const AGENT_CHAT_LOG_TITLE = "Agent-to-agent chat log";

/** Per project: the scrolling list, kept across redraws with its rows and scroll position. */
const logs = new Map<string, { list: HTMLElement; rows: Map<string, HTMLDetailsElement>; top: number; atBottom: boolean }>();

function log(id: string) {
  let l = logs.get(id);
  if (!l) {
    const list = h("div", { class: "agent-chat-log" });
    const made = { list, rows: new Map<string, HTMLDetailsElement>(), top: 0, atBottom: true };
    list.addEventListener("scroll", () => {
      if (!list.isConnected) return;
      made.top = list.scrollTop;
      made.atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    });
    logs.set(id, (l = made));
  }
  return l;
}

export function agentChatLogPanel(p: Project): HTMLElement {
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
  return sidePanel(AGENT_CHAT_LOG_TITLE, l.list);
}

registerSidePanel(AGENT_CHAT_LOG, agentChatLogPanel);
