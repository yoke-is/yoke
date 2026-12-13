import type { ChatEvent } from "./thread";

/** A standalone line between two agents; it never asks the human for an answer. */
export interface AgentChat {
  type: "agent_chat";
  id: string;
  at: number;
  /** Transport aliases; older local records are normalized by the core. */
  ts?: number;
  project?: string;
  from: { name: string; project: string };
  to: { name: string; project: string };
  text: string;
}

/** Agent conversations are opt-in; ordinary chat remains visible in either view. */
export function visibleChatEvents(events: ChatEvent[], showAgents: boolean): ChatEvent[] {
  return showAgents ? events : events.filter((e) => e.type !== "agent_chat");
}

const preferenceKey = (person: string) => `yoke.show-agent-chats.${encodeURIComponent(person)}`;

export function showsAgentChats(person: string): boolean {
  return globalThis.localStorage?.getItem(preferenceKey(person)) === "true";
}

export function saveAgentChats(person: string, on: boolean): void {
  localStorage.setItem(preferenceKey(person), String(on));
}
