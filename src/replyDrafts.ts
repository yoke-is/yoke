import type { ReplyReference } from "./replyLogic";
const drafts = new Map<string, ReplyReference>();
export const hasReplies = (): boolean => drafts.size > 0;
export const replyFor = (project: string): ReplyReference | undefined => drafts.get(project);
/** Each project's chosen reply, for a reload to carry. */
export const allReplies = (): [string, ReplyReference][] => [...drafts];
export function chooseReply(project: string, ref: ReplyReference): void { drafts.set(project, ref); }
/** A later choice belongs to the next message, even while the previous send finishes. */
export function clearReply(project: string, sent?: ReplyReference): void {
  if (!sent || drafts.get(project) === sent) drafts.delete(project);
}
export function dropReplies(keep: Set<string>): void {
  for (const project of drafts.keys()) if (!keep.has(project)) drafts.delete(project);
}
