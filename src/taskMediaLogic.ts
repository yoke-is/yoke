import { parseMarkdown, type Block } from "./markdown";
import { beadMentions, type Turn } from "./thread";

export type ChatImage = Extract<Block, { kind: "image" }>;

/** Task descriptions/comments can carry pictures or cite a chat; include every reply in a related chat. */
export function taskMedia(turns: Turn[], id: string, sources: string[]): ChatImage[] {
  const cited = new Set(sources.flatMap((text) => [...text.matchAll(/\b(?:Yoke msg |msg-)([0-7][0-9A-HJKMNP-TV-Z]{25})\b/g)].map((m) => m[1])));
  const texts = [...sources];
  for (const turn of turns) {
    if (cited.has(turn.id) || beadMentions([turn], id).length) texts.push(turn.text, ...turn.replies.filter((r) => !r.note).map((r) => r.text));
  }
  const seen = new Set<string>();
  return texts.flatMap(parseMarkdown).filter((b): b is ChatImage => {
    if (b.kind !== "image" || seen.has(b.src)) return false;
    seen.add(b.src);
    return true;
  });
}
