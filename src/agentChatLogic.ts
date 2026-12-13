import { inlineText, needsAnswer, stripMarkers, type ChatEvent } from "./thread";
import { parseMarkdown } from "./markdown";

/** A standalone agent activity record, optionally marked as needing a human answer. */
export interface AgentChat {
  type: "agent_chat";
  id: string;
  at: number;
  from: { name: string; project: string; mac?: string };
  to: { name: string; project: string; mac?: string };
  text: string;
  activity?: "ticket" | "report" | "hired" | "clocked_out";
}

/** Agent conversations are opt-in; ordinary chat remains visible in either view. */
export function visibleChatEvents(events: ChatEvent[], showAgents: boolean): ChatEvent[] {
  return showAgents ? events : events.filter((e) => e.type !== "agent_chat" || needsAnswer(e.text));
}

/** A readable one-line preview, with Markdown and protocol markers removed. */
export function agentPreview(e: AgentChat): string {
  return parseMarkdown(stripMarkers(e.text)).map((b) => b.kind === "image" ? b.alt : b.kind === "code" ? b.text : b.kind === "p" ? inlineText(b.inline) : b.items.map(inlineText).join(" ")).join(" ").replace(/\s+/g, " ").trim();
}

const preferenceKey = (person: string) => `yoke.show-agent-chats.${encodeURIComponent(person)}`;

export function showsAgentChats(person: string): boolean {
  return globalThis.localStorage?.getItem(preferenceKey(person)) === "true";
}

export function saveAgentChats(person: string, on: boolean): void {
  localStorage.setItem(preferenceKey(person), String(on));
}
