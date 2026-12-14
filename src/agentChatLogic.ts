import { HOST, inlineText, stripMarkers, waitingAsks, type Author, type ChatEvent } from "./thread";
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
  observed?: boolean;
}

/** Routine activity is opt-in; questions still waiting on this viewer remain visible. */
export function visibleChatEvents(events: ChatEvent[], showAgents: boolean, viewer: Author = HOST): ChatEvent[] {
  if (showAgents) return events;
  const waiting = new Set(waitingAsks(events, viewer).filter((e) => e.type === "agent_chat").map((e) => e.id));
  return events.filter((e) => e.type !== "agent_chat" || waiting.has(e.id));
}

/** A readable one-line preview, with Markdown and protocol markers removed. */
export function agentPreview(e: AgentChat): string {
  return parseMarkdown(stripMarkers(e.text)).map((b) => b.kind === "image" ? b.alt : b.kind === "code" ? b.text : b.kind === "p" ? inlineText(b.inline) : b.kind === "table" ? [b.header, ...b.rows].flat().map(inlineText).join(" ") : b.items.map(inlineText).join(" ")).join(" ").replace(/\s+/g, " ").trim();
}

const preferenceKey = (person: string) => `yoke.show-agent-chats.${encodeURIComponent(person)}`;

export function showsAgentChats(person: string): boolean {
  return globalThis.localStorage?.getItem(preferenceKey(person)) === "true";
}

export function saveAgentChats(person: string, on: boolean): void {
  localStorage.setItem(preferenceKey(person), String(on));
}

/** Place each timed item before the first row later than it, in one pass. `items` must be in
 *  time order; `rows` keep their own order even where their times are not sorted. */
export function interleaveByTime<R extends { at: number }>(rows: R[], items: R[]): R[] {
  const out: R[] = [];
  let i = 0;
  for (const item of items) {
    while (i < rows.length && rows[i].at <= item.at) out.push(rows[i++]);
    out.push(item);
  }
  while (i < rows.length) out.push(rows[i++]);
  return out;
}
