// A task's or epic's discussion: the project chat's messages about it, with their replies, the
// tasks filed from each, and its comments. It is the project's own chat seen through one card, so
// people and agents reach it the way they reach the chat.
import type { AgentChat } from "./agentChatLogic";
import { beadLabel, type Comment } from "./boardLogic";
import { afterPrefix } from "./markdown";
import { spelled } from "./spelledName";
import { authoredMentions, authorName, beadMentions, isMine, leadingMention, mentionKey, namesBead, onlyRoomMarker, stripMarkers, withoutStatusLine, type Author, type Turn } from "./thread";

export interface DiscussionLine {
  /** The turn's id for the message sent, `turn#n` for its nth reply: what a msg pill opens. */
  key: string;
  /** The turn the line belongs to, whose id a task filed from it cites. */
  turn: string;
  who: string;
  at: number;
  text: string;
  reply: boolean;
  /** A sent message's turns, one for each agent it went to: their state is the message's. */
  sends?: string[];
  /** The person looking wrote it. */
  mine?: true;
  /** An agent's line to another agent, kept in the agent-to-agent chat log rather than the chat. */
  agent?: true;
  /** A comment on the card in bd: no chat message to open. */
  comment?: true;
  /** Pressed Send, and not in the thread yet: no chat message to open. */
  sending?: true;
}

/** What an agent line's key starts with: what its pill opens is the agent-to-agent chat log. */
export const AGENT_LINE = "agent_chat|";

/**
 * Every turn whose message or a reply names `id`, in thread order, each as its message and then
 * its final replies, and every agent line in `agentLines` that names it, placed by time between
 * whole turns. A message to several agents shows once. Progress notes and status lines are left out, as the chat folds them away.
 */
export function discussionOf(turns: Turn[], id: string, agentLines: readonly AgentChat[] = [], viewer?: Author): DiscussionLine[] {
  const about = new Set(beadMentions(turns, id).map((m) => m.key.split("#")[0]));
  const names = [id, beadLabel(id, true), beadLabel(id, false)].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const ownRef = new RegExp(`^(?:(@\\S+) )?re: (?:${names})([ \\n])`);
  const agents = agentLines
    .filter((e) => namesBead(stripMarkers(e.text), id))
    .map((e): DiscussionLine => ({ key: `${AGENT_LINE}${e.id}`, turn: e.id, who: e.from.name, at: e.at, text: withoutStatusLine(stripMarkers(e.text)), reply: false, agent: true }))
    .sort((a, b) => a.at - b.at);
  let next = 0;
  const out: DiscussionLine[] = [];
  const drawn = new Map<string, DiscussionLine>();
  for (const t of turns) {
    if (!about.has(t.id)) continue;
    while (next < agents.length && agents[next].at < t.at) out.push(agents[next++]);
    // Inside the card, the "re: <card>" a post carries to the chat says nothing new.
    const text = t.text.replace(ownRef, (_, lead?: string, gap = "") => (lead ? lead + gap : ""));
    const shown = t.group_id ? drawn.get(t.group_id) : undefined;
    if (shown) shown.sends!.push(t.id);
    else if (!t.posted && text.trim()) {
      const line: DiscussionLine = { key: t.id, turn: t.id, who: authorName(t.author), at: t.at, text, reply: false, sends: [t.id], ...(viewer && isMine(t, viewer) ? { mine: true as const } : {}) };
      out.push(line);
      if (t.group_id) drawn.set(t.group_id, line);
    }
    t.replies.forEach((r, n) => {
      if (r.note || !r.isFinal || onlyRoomMarker(r.text)) return;
      out.push({ key: `${t.id}#${n}`, turn: t.id, who: r.from || t.label, at: r.at, text: withoutStatusLine(stripMarkers(r.text)), reply: true });
    });
  }
  // Turns come oldest first with their replies in order: a late reply stays under its message.
  return out.concat(agents.slice(next));
}

/** The messages on their way that name card `id`, as its discussion shows each until the thread has it. */
export function sendingLines(messages: readonly { id: string; at: number; text: string }[], id: string, author: Author): DiscussionLine[] {
  const turns = messages.map((m): Turn => ({ ...m, to: "", label: "", replies: [], answered: false, author }));
  return discussionOf(turns, id, [], author).map(({ sends: _, ...l }) => ({ ...l, sending: true }));
}

/**
 * `lines` with the card's comments placed among them by time, each before the first whole turn or
 * agent line written after it, so a reply stays under its message. A comment whose time is unknown
 * goes last, as one just posted would.
 */
export function withComments(lines: readonly DiscussionLine[], comments: readonly Comment[]): DiscussionLine[] {
  const timed = comments.map((c, n): DiscussionLine => {
    const at = Date.parse(c.created_at ?? "");
    return { key: `comment|${n}`, turn: `comment|${n}`, who: spelled(c.author) || "someone", at: Number.isFinite(at) ? at : Number.POSITIVE_INFINITY, text: withoutStatusLine(c.text), reply: false, comment: true };
  }).sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? -1 : 1));
  let next = 0;
  const out: DiscussionLine[] = [];
  for (const l of lines) {
    while (!l.reply && next < timed.length && timed[next].at < l.at) out.push(timed[next++]);
    out.push(l);
  }
  return out.concat(timed.slice(next));
}

/** What a redraw compares: a line added, one whose words changed, or one that has gone. */
export function discussionSignature(lines: DiscussionLine[]): string {
  return JSON.stringify(lines.map((l) => [l.key, l.text, l.sending]));
}

/**
 * The chat message a post in card `id`'s discussion sends: "re: epic-…" (or "re: task-…") ahead of
 * the words, so it is part of the discussion, after a leading @agent so that agent still gets it.
 * Words that open with no @-mention go to `holder`, the agent that has the card, when there is one,
 * unless they name someone in `reaches` (handles a message goes to wherever they stand in it): then
 * they go to whoever they name alone. An invited person's message (`oneAgent`) goes to the one agent
 * it starts with, so the first agent named further in is put ahead of their words.
 * `agentWords` blanks out the people named in some words (`agentWordsIn`), so a person's whole name
 * is never read as the agent with its first word.
 * `recipient` is the words, which choose who it goes to. A bare "@agent" goes as written, for the
 * chat to turn away as it does there.
 */
export function discussionMessage(id: string, words: string, cooks: readonly { name: string }[], epic = true, holder?: string | null, reaches: readonly string[] = [], oneAgent = false, agentWords = (text: string) => text): { message: string; recipient: string } {
  const typed = words.trim();
  const cook = (name: string | undefined | null) => cooks.find((c) => c.name.toLowerCase() === name?.trim().toLowerCase());
  const keys = new Set(reaches.map(mentionKey));
  const said = agentWords(typed);
  const named = authoredMentions(said, (k) => keys.has(k)).find((k) => keys.has(k));
  const held = named === undefined ? (leadingMention(typed) ? undefined : cook(holder))
    : oneAgent && mentionKey(leadingMention(said)?.[1] ?? "") !== named ? cook(named) : undefined;
  const text = held ? `@${held.name} ${typed}` : typed;
  const lead = leadingMention(agentWords(text));
  const split = lead && cook(lead[1]) ? lead[0].length : 0;
  const rest = text.slice(split).trim();
  if (split && !rest) return { message: text, recipient: text };
  return { message: afterPrefix([text.slice(0, split).trim(), `re: ${beadLabel(id, epic)}`].filter(Boolean).join(" "), rest), recipient: text };
}
