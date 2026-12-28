// Reactions on chat messages: who put which emoji on each message, folded from the thread's
// reaction lines. The latest line for an author, message and emoji holds.
import { authorName, HOST, type Author, type ChatEvent, type ReactionAuthor } from "./thread";

/** The emoji Yoke offers, in the order the picker shows them (REACTIONS in chat.rs). */
export const REACTIONS = ["👍", "👎", "✅", "👀", "❤️", "🎉"] as const;

/** One emoji on one message: who put it there, in the order they did, and whether the viewer did. */
export interface ReactionCount {
  emoji: string;
  names: string[];
  mine: boolean;
}

const whoKey = (a: ReactionAuthor) => `${a.role}|${a.role === "host" ? "" : a.id || a.name}`;

const folded = new WeakMap<readonly ChatEvent[], Map<string, Map<string, Map<string, { at: number; author: ReactionAuthor }>>>>();

/** Each message's standing reactions, by its reply source (`replySources.ts`), then emoji, then author. */
function fold(events: readonly ChatEvent[]) {
  let byTarget = folded.get(events);
  if (byTarget) return byTarget;
  byTarget = new Map();
  for (const e of events) {
    if (e.type !== "reaction") continue;
    const author = e.author ?? HOST;
    let byEmoji = byTarget.get(e.target);
    if (!byEmoji) byTarget.set(e.target, (byEmoji = new Map()));
    let who = byEmoji.get(e.emoji);
    if (!who) byEmoji.set(e.emoji, (who = new Map()));
    const key = whoKey(author);
    // Re-adding moves them to the end, so names read in the order people last reacted.
    who.delete(key);
    if (e.on) who.set(key, { at: e.at, author });
  }
  folded.set(events, byTarget);
  return byTarget;
}

/** The reactions standing on the message at reply source `target`, in REACTIONS order. */
export function reactionsOn(events: readonly ChatEvent[], target: string, viewer: Author): ReactionCount[] {
  const byEmoji = fold(events).get(target);
  if (!byEmoji) return [];
  const mineKey = whoKey(viewer);
  const order = (emoji: string) => {
    const i = (REACTIONS as readonly string[]).indexOf(emoji);
    return i < 0 ? REACTIONS.length : i;
  };
  return [...byEmoji.entries()]
    .filter(([, who]) => who.size)
    .sort(([a], [b]) => order(a) - order(b))
    .map(([emoji, who]) => ({
      emoji,
      names: [...who.entries()].map(([key, { author }]) => (key === mineKey ? "You" : author.role === "agent" ? author.name : authorName(author))),
      mine: who.has(mineKey),
    }));
}

/** A reaction's label for a screen reader and its tooltip: "👍 from atlas and You". */
export function reactionLabel(r: ReactionCount): string {
  const names = r.names.length > 1 ? `${r.names.slice(0, -1).join(", ")} and ${r.names[r.names.length - 1]}` : r.names[0] ?? "";
  return `${r.emoji} from ${names}`;
}

/** Whether a message at reply source `source` takes reactions: people's messages, replies and posts. */
export const reactable = (source: string) => /^(message|reply|posted)\|/.test(source);
