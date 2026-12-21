// An epic's discussion: the project chat's messages about the epic, with their replies, and the
// tasks filed from each. It is the project's own chat seen through one epic, so people and agents
// reach it the way they reach the chat.
import type { AgentChat } from "./agentChatLogic";
import { beadLabel } from "./boardLogic";
import { afterPrefix } from "./markdown";
import { authorName, beadMentions, leadingMention, namesBead, stripMarkers, type Turn } from "./thread";

export interface DiscussionLine {
  /** The turn's id for the message sent, `turn#n` for its nth reply: what a msg pill opens. */
  key: string;
  /** The turn the line belongs to, whose id a task filed from it cites. */
  turn: string;
  who: string;
  at: number;
  text: string;
  reply: boolean;
  /** An agent's line to another agent, kept in the agent-to-agent chat log rather than the chat. */
  agent?: true;
}

/** What an agent line's key starts with: what its pill opens is the agent-to-agent chat log. */
export const AGENT_LINE = "agent_chat|";

/**
 * Every turn whose message or a reply names `id`, in thread order, each as its message and then
 * its final replies, and every agent line in `agentLines` that names it, placed by time between
 * whole turns. Progress notes and status lines are left out, as the chat folds them away.
 */
export function discussionOf(turns: Turn[], id: string, agentLines: readonly AgentChat[] = []): DiscussionLine[] {
  const about = new Set(beadMentions(turns, id).map((m) => m.key.split("#")[0]));
  const names = [id, beadLabel(id, true)].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const ownRef = new RegExp(`^(?:(@\\S+) )?re: (?:${names})([ \\n])`);
  const agents = agentLines
    .filter((e) => namesBead(stripMarkers(e.text), id))
    .map((e): DiscussionLine => ({ key: `${AGENT_LINE}${e.id}`, turn: e.id, who: e.from.name, at: e.at, text: stripMarkers(e.text), reply: false, agent: true }))
    .sort((a, b) => a.at - b.at);
  let next = 0;
  const out: DiscussionLine[] = [];
  for (const t of turns) {
    if (!about.has(t.id)) continue;
    while (next < agents.length && agents[next].at < t.at) out.push(agents[next++]);
    // Inside the epic, the "re: <epic>" a post carries to the chat says nothing new.
    const text = t.text.replace(ownRef, (_, lead?: string, gap = "") => (lead ? lead + gap : ""));
    if (!t.posted && text.trim()) out.push({ key: t.id, turn: t.id, who: authorName(t.author), at: t.at, text, reply: false });
    t.replies.forEach((r, n) => {
      if (r.note || !r.isFinal) return;
      out.push({ key: `${t.id}#${n}`, turn: t.id, who: r.from || t.label, at: r.at, text: stripMarkers(r.text), reply: true });
    });
  }
  // Turns come oldest first with their replies in order: a late reply stays under its message.
  return out.concat(agents.slice(next));
}

/** What a redraw compares: a line added, or one whose words changed. */
export function discussionSignature(lines: DiscussionLine[]): string {
  return JSON.stringify(lines.map((l) => [l.key, l.text]));
}

/**
 * The chat message a post in epic `id`'s discussion sends: "re: epic-…" ahead of the words, so it
 * is part of the discussion, after a leading @agent so that agent still gets it. `recipient` is
 * the words alone, which choose who it goes to. A bare "@agent" goes as written, for the chat to
 * turn away as it does there.
 */
export function discussionMessage(id: string, words: string, cooks: readonly { name: string }[]): { message: string; recipient: string } {
  const text = words.trim();
  const lead = leadingMention(text);
  const split = lead && cooks.some((c) => c.name.toLowerCase() === lead[1].toLowerCase()) ? lead[0].length : 0;
  const rest = text.slice(split).trim();
  if (split && !rest) return { message: text, recipient: text };
  return { message: afterPrefix([text.slice(0, split).trim(), `re: ${beadLabel(id, true)}`].filter(Boolean).join(" "), rest), recipient: text };
}
