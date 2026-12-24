import type { ReplyReference } from "./replyLogic";
const drafts = new Map<string, ReplyReference>();
export const hasReplies = (): boolean => drafts.size > 0;
export const replyFor = (project: string): ReplyReference | undefined => drafts.get(project);
export function chooseReply(project: string, ref: ReplyReference): void { drafts.set(project, ref); }
/** A later choice belongs to the next message, even while the previous send finishes. */
export function clearReply(project: string, sent?: ReplyReference): void {
  if (!sent || drafts.get(project) === sent) drafts.delete(project);
}
/** For the message box, which has a choice of its own in each channel and thread. */
export const swapReplies = (swap: (map: Map<string, ReplyReference>) => void) => swap(drafts);
export function dropReplies(keep: Set<string>): void {
  for (const project of drafts.keys()) if (!keep.has(project.split("\0")[0])) drafts.delete(project);
}
