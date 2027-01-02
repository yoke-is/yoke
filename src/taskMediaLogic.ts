import { pageMedia, type PageMedia, type MediaSource } from "./pageMediaLogic";
import { MESSAGE_ID } from "./messageIdLogic";
import { parseMarkdown, type Block } from "./markdown";
import { authorName, beadMentions, type Turn } from "./thread";

const CITED = new RegExp(`\\b(?:Yoke msg |msg-)(${MESSAGE_ID})\\b`, "g");

export type ChatImage = Extract<Block, { kind: "image" }> & { source?: MediaSource };
export type TaskMedia = ChatImage | PageMedia;

/** Task descriptions/comments can carry pictures or cite a chat; include every reply in a related chat.
 *  `answerer` names who a turn's replies are from when they don't say. */
export function taskMedia(turns: Turn[], id: string, sources: string[], answerer: (t: Turn) => string = (t) => t.label): TaskMedia[] {
  const cited = new Set(sources.flatMap((text) => [...text.matchAll(CITED)].map((m) => m[1])));
  const texts: {text: string; source: MediaSource}[] = sources.map(text => ({text,source:{task:id}}));
  for (const turn of turns) {
    if (cited.has(turn.id) || beadMentions([turn], id).length) {
      texts.push({text:turn.text,source:{task:id,message:turn.id,author:authorName(turn.author)}});
      turn.replies.forEach((reply,index) => { if (!reply.note) texts.push({text:reply.text,source:{task:id,message:`${turn.id}#${index}`,author:reply.from || answerer(turn)}}); });
    }
  }
  const found: TaskMedia[] = [];
  for (const {text,source} of texts) for (const block of parseMarkdown(text)) {
    const item = block.kind === "image" ? block : pageMedia(block);
    if (item) found.push({...item,source});
  }
  return distinctMedia(found);
}

/** Each picture or page once, where it first appears; a copy from a message wins, since it can lead back there. */
export function distinctMedia(items: TaskMedia[]): TaskMedia[] {
  const found: TaskMedia[] = [];
  const seen = new Map<string, number>();
  for (const media of items) {
    const key = media.kind === "image" ? media.src : `${media.id}:${media.revision ?? ""}:${media.src}`;
    const index = seen.get(key);
    if (index !== undefined) {
      if (!found[index].source?.message && media.source?.message) found[index] = media;
      continue;
    }
    seen.set(key,found.length);found.push(media);
  }
  return found;
}
