import { beadIdsIn } from "./boardLogic";
import { GENERAL, type Channel, type ChannelsView } from "./channelsLogic";
import { stripMarkers, type Turn } from "./thread";

export interface FiledPost { id: string; at: number; channel: Channel }

/** Latest readable cross-channel explanation per task; a private update never hides a public one. */
export function filedPosts(ask: Pick<Turn, "id" | "at">, ids: readonly string[], turns: readonly Turn[], view: ChannelsView): FiledPost[] {
  const from = view.placed[ask.id] ?? GENERAL;
  const latest = new Map<string, FiledPost>();
  for (const post of turns) {
    if (!post.posted || post.deleted || post.at <= ask.at) continue;
    const channel = view.channels.find(c => c.id === (view.placed[post.id] ?? GENERAL));
    // An explicitly placed post whose channel is absent is unavailable, never General.
    if (!channel || channel.id === from) continue;
    const text = stripMarkers(post.replies.map(r => r.text).join("\n"));
    for (const id of beadIdsIn(text, ids)) {
      if ((latest.get(id)?.at ?? -Infinity) <= post.at) latest.set(id, { id: post.id, at: post.at, channel });
    }
  }
  return [...new Map([...latest.values()].map(post => [post.id, post])).values()].sort((a, b) => a.at - b.at);
}
