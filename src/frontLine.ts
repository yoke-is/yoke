// What the front line is doing with the host's messages, as the Mac last said: how each one's handoff
// stands, and the reply it is writing. A reply being written is only ever here, never in the thread.

import type { HandoffLine } from "./handoffLogic";

/** A piece of a reply (`FrontText` in src-tauri/src/chat/live_line.rs): all of it so far, or null
 *  when what was shown is taken back. */
export interface FrontText {
  thread: string;
  id: string;
  text: string | null;
}

const handoffs = new Map<string, HandoffLine[]>();
const writing = new Map<string, string>();

/** The file name a finished front-line reply has in the thread (`reply_file` in
 *  src-tauri/src/instant/record.rs). */
export const isFrontReply = (r: { file: string }): boolean => r.file.startsWith("front-");

/** Keep what a read of `project`'s thread said of its handoffs. True when that changes what shows. */
export function tookHandoffs(project: string, now: HandoffLine[] | undefined): boolean {
  if (!now || JSON.stringify(now) === JSON.stringify(handoffs.get(project) ?? [])) return false;
  handoffs.set(project, now);
  return true;
}

export const handoffOf = (project: string, id: string): HandoffLine | undefined => handoffs.get(project)?.find((h) => h.id === id);

/** Keep a piece of a reply. True when that changes what shows. */
export function tookFrontText(piece: FrontText): boolean {
  if (piece.text === null) return writing.delete(piece.id);
  if (writing.get(piece.id) === piece.text) return false;
  writing.set(piece.id, piece.text);
  return true;
}

/** The reply being written to `t`, until the thread has it whole or nobody waits for it. */
export function beingWritten(t: { id: string; answered: boolean; cancelled?: boolean; replies: readonly { key: string }[] }): string | undefined {
  const text = writing.get(t.id);
  if (text === undefined) return undefined;
  if (!t.answered && !t.cancelled && !t.replies.some((r) => r.key === `reply|${t.id}|front-${t.id}`)) return text;
  writing.delete(t.id);
  return undefined;
}
