import type { AgentChat } from "./agentChatLogic";
import type { ChatEvent } from "./thread";

/** One line of an agent's recent activity: who the other end was, and which way it went. */
export interface AgentActivity {
  event: AgentChat;
  /** "to": the agent said it to `other`; "from": `other` said it to the agent. */
  way: "to" | "from";
  other: string;
}

/** Roster notes: the agent was added or left, which says nothing it sent or was sent. */
const ROSTER = new Set(["hired", "clocked_out"]);

/** The newest `limit` agent-thread lines `cook` of `project` sent or was sent, newest first. */
export function recentActivity(events: readonly ChatEvent[], project: string, cook: string, limit: number): AgentActivity[] {
  const lines: AgentActivity[] = [];
  for (const e of events) {
    if (e.type !== "agent_chat" || (e.activity && ROSTER.has(e.activity))) continue;
    const by = e.from.name === cook && e.from.project === project && !e.from.person;
    const to = e.to.name === cook && e.to.project === project;
    if (by) lines.push({ event: e, way: "to", other: e.to.name });
    else if (to) lines.push({ event: e, way: "from", other: e.from.name });
  }
  return lines.sort((a, b) => b.event.at - a.event.at).slice(0, limit);
}
