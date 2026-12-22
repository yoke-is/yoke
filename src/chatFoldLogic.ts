import { isUrgent, needsAnswer, stripMarkers, type ReplyPart } from "./thread";

/** One piece of a turn's replies as the main chat draws them: a reply shown as it is, or a run of
 *  routine progress updates folded under one disclosure (`at`: the replies' indexes, in order). */
export type FoldPiece = { kind: "reply"; at: number } | { kind: "fold"; at: number[] };

/** Words that can mean a progress update asks something of a person, waits on someone, or reports
 *  being stuck or failing, or warns of something. When in doubt the update stays in view, so these
 *  are broad: word stems, either apostrophe, and the ways an ask is put without a question mark. */
const ATTENTION = /\b(block\w*|unblock\w*|stuck|approv\w*|need\w*|wait\w* (on|for)|permission\w*|decid\w*|decision\w*|sign[ -]?in|log[ -]?in|password\w*|can[\u0027\u2019]?t|cannot|couldn[\u0027\u2019]?t|won[\u0027\u2019]?t|unable|fail\w*|error\w*|crash\w*|broke\w*|please|confirm\w*|let me know|(could|can|would|will) you|whether|urgent|must|should|warn\w*|careful|risk\w*|authori[sz]\w*|choose|pick|reply|paus\w*|expir\w*|den(y|ies|ied|ying)|do not|don[\u0027\u2019]?t|cost\w*|turn on)\b/i;

/** Whether a reply is a routine progress update, the only kind the main chat folds away: not a
 *  final answer or status line, not edited by a reviewer, and carrying nothing that asks for a
 *  person's attention (a question, an urgent or needs-answer mark, an @-mention, a blocker or an
 *  approval). */
export function routine(r: ReplyPart): boolean {
  if (r.isFinal || r.note || r.review || needsAnswer(r.text) || isUrgent(r.text)) return false;
  // Any other mark is for Yoke to act on, so it isn't routine.
  if (/<!--\s*yoke:/.test(r.text)) return false;
  const text = stripMarkers(r.text);
  if (/\?(\s|$)/.test(text) || /(^|[\s(])@\S/.test(text) || ATTENTION.test(text)) return false;
  return true;
}

/** How to draw a turn's replies: each run of two or more routine updates folds into one piece,
 *  except the turn's last reply, which is its latest status while the work runs and its answer
 *  once it came, and always stays in view. Anything else is drawn as it is and ends a run. */
export function foldReplies(replies: readonly ReplyPart[], min = 2): FoldPiece[] {
  const out: FoldPiece[] = [];
  let run: number[] = [];
  const flush = () => {
    if (run.length >= min) out.push({ kind: "fold", at: run });
    else for (const at of run) out.push({ kind: "reply", at });
    run = [];
  };
  replies.forEach((r, at) => {
    if (at < replies.length - 1 && routine(r)) run.push(at);
    else {
      flush();
      out.push({ kind: "reply", at });
    }
  });
  flush();
  return out;
}

/** The disclosure's words: how many updates, and who sent them, each name once. */
export function foldLabel(names: readonly string[]): string {
  const who = [...new Set(names)];
  return `${names.length} agent update${names.length === 1 ? "" : "s"} · ${who.join(", ")}`;
}
